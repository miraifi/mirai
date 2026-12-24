// Site languages. English is the source; the other languages are dictionaries in /i18n/<code>.json, built by
// tools/i18n/build.mjs from the strings tools/i18n/extract.mjs finds on the rendered pages.
//
// How a page is translated: the page is walked once it has rendered and again whenever its scripts change it. A "unit" is
// the outermost element holding only text and inline tags (a paragraph, a heading, a button, a link). Its text is the
// key, with each inline child written as a numbered tag: "Lend <0>USDG</0> to agents", and an element that must stay as
// it is (code, an icon, a button, anything with an id, which scripts may update) as "<1/>". The translation reuses those
// same element nodes, so links, ids and listeners survive. Text that sits beside blocks is matched as plain text, and
// placeholder, title, aria-label and alt attributes are matched exactly. Anything without a translation stays English.
//
// The choice: ?lang=<code> (saved), then the saved choice, then the browser's first language on a first visit.
// /js/vt-safe.js runs the same choice before the first paint and hides the page until it is translated (1.5 s at most).
const VER = "b1d85902";
export const LANGS = [
  ["en", "English", "EN"], ["zh", "简体中文", "简"], ["zh-TW", "繁體中文", "繁"], ["ko", "한국어", "KO"], ["ja", "日本語", "JA"],
  ["vi", "Tiếng Việt", "VI"], ["ru", "Русский", "RU"], ["es", "Español", "ES"], ["tr", "Türkçe", "TR"], ["id", "Bahasa Indonesia", "ID"],
];
const CODES = new Set(LANGS.map((l) => l[0]));
const STORE = "mirai.lang";
const COLLECT = new URLSearchParams(location.search).get("i18n") === "collect";

export function fromBrowser(tag) {
  const t = String(tag || "").toLowerCase();
  if (/^zh-(tw|hk|mo)|^zh-hant/.test(t)) return "zh-TW";
  const base = t.split("-")[0];
  if (base === "in") return "id";
  return base !== "zh-TW" && CODES.has(base) ? base : "";
}
export function chosen() {
  if (window.__miraiLang && CODES.has(window.__miraiLang)) return window.__miraiLang;
  const q = new URLSearchParams(location.search).get("lang");
  const qc = q && [...CODES].find((c) => c.toLowerCase() === q.toLowerCase());
  if (qc) { try { localStorage.setItem(STORE, qc); } catch {} return qc; }
  let s = null; try { s = localStorage.getItem(STORE); } catch {}
  if (s && CODES.has(s)) return s;
  for (const l of navigator.languages || [navigator.language]) { const c = fromBrowser(l); if (c) return c; }
  return "en";
}
export function setLang(code) {
  if (!CODES.has(code)) return;
  try { localStorage.setItem(STORE, code); } catch {}
  const u = new URL(location.href);
  if (u.searchParams.has("lang")) { u.searchParams.set("lang", code); location.replace(u.href); } else location.reload();
}

// ---------- walking the page ----------
const INLINE = new Set(["a", "b", "strong", "i", "em", "span", "small", "sup", "sub", "abbr", "mark", "u", "s", "time", "q", "cite", "dfn", "del", "ins", "bdi", "label"]);
const ATOMIC = new Set(["code", "kbd", "samp", "img", "br", "wbr", "svg", "button", "input", "select", "textarea", "canvas", "video", "audio", "picture", "iframe", "object", "meter", "progress", "output"]);
const SKIP = new Set(["script", "style", "noscript", "template", "code", "pre", "kbd", "samp", "textarea", "svg", "canvas", "iframe", "video", "audio", "math", "head"]);
const ATTRS = ["placeholder", "title", "aria-label", "alt"];
const KEEP_CLASS = /(?:^|\s)(?:mono|addr|notranslate|hash|tx|num)(?:\s|$)/;
const LETTERS = /[A-Za-z]{2}/;

const skipEl = (el) => SKIP.has(el.localName) || el.closest?.("[translate=no],[data-i18n=off],.i18n-pick,.code,.app-pre") !== null;   // .code: a code box keeps its line breaks
const keepWhole = (n) => ATOMIC.has(n.localName) || !!n.id || n.getAttribute("translate") === "no" || KEEP_CLASS.test(n.getAttribute("class") || "") || n.isContentEditable;
function allInline(el) {
  for (const c of el.children) {
    if (keepWhole(c)) continue;
    if (!INLINE.has(c.localName) || !allInline(c)) return false;
  }
  return true;
}
function serialize(el, nodes) {
  let out = "";
  for (const n of el.childNodes) {
    if (n.nodeType === 3) out += n.data;
    else if (n.nodeType === 1) {
      const i = nodes.length; nodes.push(n);
      out += keepWhole(n) ? `<${i}/>` : `<${i}>${serialize(n, nodes)}</${i}>`;
    }
  }
  return out;
}
const norm = (s) => s.replace(/\s+/g, " ").trim();
const wordy = (k) => LETTERS.test(k.replace(/<\/?\d+\/?>/g, " "));

// a translation must use every numbered tag of its key exactly once, in a valid nesting
function plan(tr, nodes, key) {
  const want = new Map(); for (const m of key.matchAll(/<(\d+)(\/?)>/g)) want.set(+m[1], m[2] === "/");
  const seen = new Set(), stack = [], ops = [];
  const re = /<(\/?)(\d+)(\/?)>/g; let last = 0, m;
  while ((m = re.exec(tr))) {
    if (m.index > last) ops.push(["t", tr.slice(last, m.index)]);
    const i = +m[2];
    if (!want.has(i) || !nodes[i]) return null;
    if (m[1]) { if (stack.pop() !== i) return null; ops.push(["c"]); }
    else {
      if (seen.has(i) || want.get(i) !== (m[3] === "/")) return null;
      seen.add(i); ops.push([m[3] ? "a" : "o", i]); if (!m[3]) stack.push(i);
    }
    last = re.lastIndex;
  }
  if (stack.length || seen.size !== want.size) return null;
  if (last < tr.length) ops.push(["t", tr.slice(last)]);
  return ops;
}
function build(ops, nodes) {
  const root = document.createDocumentFragment(), stack = [root];
  for (const op of ops) {
    const top = stack[stack.length - 1];
    if (op[0] === "t") top.append(op[1]);
    else if (op[0] === "a") top.append(nodes[op[1]]);
    else if (op[0] === "o") { const n = nodes[op[1]]; n.replaceChildren(); top.append(n); stack.push(n); }
    else stack.pop();
  }
  return root;
}

let dict = null, dictN = null, applying = false;
const seen = COLLECT ? new Map() : null;   // collect mode: every key the page showed, with its kind
const done = new WeakMap();                // element → the text it was last set to
// Values move ("28,454 agents", "5h ago", "Split: 0.01 ETH"): when a key has no translation of its own, it is looked up
// with every number, date and address replaced by a slot, and the page's own values go back into the translation. Tag
// numbers are left alone. A line joined with " · " is looked up part by part.
const NUM = /<\/?\d+\/?>|\b[0-9a-f]{16}\b|0x[0-9a-fA-F]{4,}(?:…[0-9a-fA-F]{4})?|\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?: \d{4})?(?:, \d{1,2}:\d{2} UTC)?|\d+(?:,\d{3})*(?:\.\d+)?/g;
function byNumbers(key) {
  const nums = [], m = key.replace(NUM, (x) => (x[0] === "<" ? x : (nums.push(x), "{}")));
  const tr = nums.length ? dictN?.[hash(m)] : undefined;
  return tr && tr.replace(/\{(\d+)\}/g, (_, i) => nums[i]);
}
// A sentence about a stock token ("Approve 0.1632 TSLA") is translated once, with AAPL; any other ticker borrows it.
function byTicker(key) {
  const t = key.match(/\d ([A-Z]{1,6})(?![\w$])/)?.[1];
  if (!t || t === "USDG" || t === "AAPL" || key.includes("AAPL")) return undefined;
  const k = key.replace(new RegExp(`(\\d )${t}(?!\\w)`, "g"), "$1AAPL"), tr = dict[hash(k)] ?? byNumbers(k);
  return tr && tr.replaceAll("AAPL", t);
}
const one = (key) => dict[hash(key)] ?? byNumbers(key) ?? byTicker(key);
// "Open" is a button on most pages and the state of a paid request on the work board: the state has its own words
const WORK = /^\/work\b/.test(location.pathname);
const stateKey = (key, el) => (key === "Open" && (WORK || !el || el.localName === "dd") ? "Open (state)" : key);
function byParts(key) {
  if (!key.includes(" · ")) return undefined;
  let hit = false;
  const out = key.split(" · ").map((p) => { const tr = one(stateKey(p)) ?? one(p); if (tr === undefined) return p; hit = true; return tr; });
  return hit ? out.join(" · ") : undefined;
}
const look = (kind, key) => { if (seen && !seen.has(key)) seen.set(key, kind); return dict ? one(key) ?? byParts(key) : undefined; };

function attrs(el) {
  for (const a of ATTRS) {
    const v = el.getAttribute(a); if (!v || !LETTERS.test(v)) continue;
    const tr = look("a", norm(v)); if (tr && tr !== v) el.setAttribute(a, tr);
  }
  if (el.localName === "input" && /^(submit|button)$/.test(el.type) && LETTERS.test(el.value)) { const tr = look("a", norm(el.value)); if (tr) el.value = tr; }
}
function unit(el) {
  const nodes = [], key = norm(serialize(el, nodes));
  if (key && wordy(key) && done.get(el) !== key) {
    const tr = look("u", stateKey(key, el)) ?? look("u", key);
    const ops = tr && tr !== key ? plan(tr, nodes, key) : null;
    if (ops) { el.replaceChildren(build(ops, nodes)); done.set(el, norm(serialize(el, []))); }
  }
  // the elements kept whole (a button, an input, a value a script updates) may hold text of their own
  for (const n of nodes) if (keepWhole(n)) walk(n);
}
function text(n) {
  const v = n.data, key = norm(v); if (!key || !LETTERS.test(key)) return;
  const tr = look("t", stateKey(key, n.parentElement || n)) ?? look("t", key); if (!tr || tr === key) return;
  const lead = v.match(/^\s*/)[0], tail = v.match(/\s*$/)[0];
  n.data = lead + tr + tail;
}
function walk(el) {
  if (el.nodeType !== 1 || skipEl(el)) return;
  attrs(el);
  if (allInline(el) && el !== document.body) {
    for (const n of el.childNodes) if (n.nodeType === 3 && n.data.trim()) { unit(el); return; }
    // only inline children and no text of its own: each child may still be a unit
  }
  for (const c of [...el.childNodes]) {
    if (c.nodeType === 3) { if (c.data.trim()) text(c); }
    else if (c.nodeType === 1) walk(c);
  }
}
// a walk from the top of a changed part: its attributes everywhere (units are not entered by walk), then its text
function walkRoot(el) {
  if (el.nodeType !== 1 || skipEl(el)) return;
  for (const d of el.querySelectorAll("[placeholder],[title],[aria-label],[alt],input[type=submit],input[type=button]")) if (!skipEl(d)) attrs(d);
  walk(el);
}
// the element to walk again after a change inside it: the outermost element that is still a unit
function rootOf(n) {
  let el = n.nodeType === 1 ? n : n.parentElement;
  if (!el) return null;
  let best = el;
  while (el.parentElement && el.parentElement !== document.body && allInline(el.parentElement)) { el = el.parentElement; best = el; }
  return best;
}

// FNV-1a, 32 bits, base 36: the dictionary keys (the English text itself would double the file)
export function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}

// ---------- the picker ----------
const GLOBE = '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><circle cx="10" cy="10" r="7.25"/><path d="M2.9 10h14.2M10 2.75c2 2.1 3 4.5 3 7.25s-1 5.15-3 7.25M10 2.75C8 4.85 7 7.25 7 10s1 5.15 3 7.25"/></svg>';
function picker(lang) {
  const cur = LANGS.find((l) => l[0] === lang) || LANGS[0];
  const box = document.createElement("div");
  box.className = "i18n-pick";
  box.innerHTML = `<button type="button" class="i18n-btn" aria-haspopup="listbox" aria-expanded="false" aria-label="Language: ${cur[1]}">${GLOBE}<b>${cur[2]}</b></button>`
    + `<ul class="i18n-list" role="listbox" aria-label="Language">${LANGS.map(([c, n]) => `<li role="option" aria-selected="${c === lang}" data-l="${c}" lang="${c}" tabindex="-1">${n}</li>`).join("")}</ul>`;
  const btn = box.querySelector("button"), list = box.querySelector("ul");
  const open = (v) => { box.classList.toggle("on", v); btn.setAttribute("aria-expanded", String(v)); if (v) list.querySelector('[aria-selected="true"]')?.focus(); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); open(!box.classList.contains("on")); });
  list.addEventListener("click", (e) => { const li = e.target.closest("li[data-l]"); if (li) { open(false); if (li.dataset.l !== lang) setLang(li.dataset.l); } });
  list.addEventListener("keydown", (e) => {
    const items = [...list.children], i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); document.activeElement.click(); }
    else if (e.key === "Escape") { open(false); btn.focus(); }
  });
  document.addEventListener("click", (e) => { if (!box.contains(e.target)) open(false); });
  return box;
}
function placePicker(lang) {
  if (document.querySelector(".i18n-pick")) return true;
  const slot = document.querySelector("[data-i18n-slot]");   // a page with its own bar (/links) marks where the picker goes
  if (slot) { slot.append(picker(lang)); return true; }
  const site = document.querySelector(".hdr-r"), app = document.querySelector("header.top");
  if (site) { site.insertBefore(picker(lang), site.querySelector(".openapp")); return true; }
  if (app) { app.insertBefore(picker(lang), app.querySelector("#chain")); return true; }
  return false;
}
// The picker's stylesheet arrives after the first paint. Until it does, these few rules (zero specificity, so every page's
// own rules still win) keep the list out of the layout and the picker hidden: no unstyled list pushing the page down.
const CRIT = ":where(.i18n-pick){position:relative;flex:none}html:not(.i18n-css) .i18n-pick{visibility:hidden}"
  + ":where(.i18n-list){position:absolute;right:0;top:100%;margin:0;list-style:none;opacity:0;pointer-events:none}"
  + ":where(.i18n-pick.on .i18n-list){opacity:1;pointer-events:auto}";
function css() {
  if (!document.getElementById("i18n-crit")) { const s = document.createElement("style"); s.id = "i18n-crit"; s.textContent = CRIT; document.head.prepend(s); }
  let l = document.querySelector('link[href^="/css/i18n.css"]');
  if (!l) { l = document.createElement("link"); l.rel = "stylesheet"; l.href = `/css/i18n.css?v=${VER}`; document.head.append(l); }
  const ready = () => document.documentElement.classList.add("i18n-css");
  if (l.sheet) ready();
  else { l.addEventListener("load", ready, { once: true }); l.addEventListener("error", ready, { once: true }); setTimeout(ready, 4000); }
}

// ---------- start ----------
const unhide = () => { document.documentElement.style.visibility = ""; };
async function start() {
  const lang = chosen();
  document.documentElement.lang = lang;
  css();
  if (!placePicker(lang)) addEventListener("DOMContentLoaded", () => placePicker(lang), { once: true });
  if (lang !== "en") {
    try {
      const r = await fetch(`/i18n/${lang}.json?v=${VER}`, { cache: "force-cache" });   // VER changes with the dictionaries
      if (r.ok) { const j = await r.json(); dict = j.t || null; dictN = j.n || null; }
    } catch {}
  }
  if (!dict && !COLLECT) { unhide(); return; }
  if (dict) { const ask = window.confirm; window.confirm = (m) => ask.call(window, look("a", norm(String(m ?? ""))) || m); }   // the browser's own yes/no box
  const run = () => {
    applying = true;
    try {
      if (dict && document.title) { const t = look("a", norm(document.title)); if (t) document.title = t; }
      walkRoot(document.body);
    } finally { applying = false; }
    unhide();
    if (dict && lang !== "en") note(lang);
  };
  if (document.readyState === "loading") await new Promise((r) => addEventListener("DOMContentLoaded", r, { once: true }));
  run();
  let queued = new Set(), timer = 0;
  const mo = new MutationObserver((recs) => {
    if (applying) return;
    for (const r of recs) {
      if (r.type === "attributes") { if (r.target.nodeType === 1 && !skipEl(r.target)) queued.add(r.target); continue; }
      if (r.type === "characterData") { const p = r.target.parentElement; if (p) queued.add(p); continue; }
      for (const n of r.addedNodes) queued.add(n.nodeType === 1 ? n : n.parentElement);
    }
    if (!timer) timer = requestAnimationFrame(() => {
      timer = 0; const list = queued; queued = new Set();
      applying = true;
      try {
        const roots = new Set();
        for (const n of list) { if (!n || !n.isConnected) continue; const r = rootOf(n); if (r) roots.add(r); }
        for (const r of roots) { if (!r.isConnected) continue; if (r.parentElement && skipEl(r.parentElement)) continue; walkRoot(r); }
      } finally { mo.takeRecords(); applying = false; }
    });
  });
  mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  if (COLLECT) window.__i18n = { keys: () => [...seen].map(([k, kind]) => ({ k, kind })), walk: () => walkRoot(document.body) };
}
// a quiet line in the footer: a translation helps, the English text is the reference
function note(lang) {
  const f = document.querySelector("footer"); if (!f || f.querySelector(".i18n-note")) return;
  const p = document.createElement("p"); p.className = "i18n-note"; p.setAttribute("data-i18n", "off");
  const name = LANGS.find((l) => l[0] === lang)?.[1] || lang;
  p.innerHTML = `${name} · ${dict?.[hash("A translation for convenience. The English text is the reference.")] || "A translation for convenience. The English text is the reference."} <a href="#" data-l="en">English</a>`;
  p.querySelector("a").addEventListener("click", (e) => { e.preventDefault(); setLang("en"); });
  f.append(p);
}
start().catch(unhide);
