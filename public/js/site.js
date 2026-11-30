// Shared chrome for every MIRAI page: header, footer, CA chip, live block, palette/font switcher (local only),
// wallet (EIP-6963), toast and small formatting helpers. Pages import { M } from "/js/site.js".
const S = window.SITE || {};
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const I = {
  arrow: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 7h10M8 3l4 4-4 4"/></svg>',
  out: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 2h7v7M12 2 3 11"/></svg>',
  chev: '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m2 3.5 3 3 3-3"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a6.6 6.6 0 0 0 10.7 10.7z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
  tg: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.94 4.3 18.6 20.05c-.25 1.11-.9 1.39-1.83.86l-5.06-3.73-2.44 2.35c-.27.27-.5.5-1.02.5l.36-5.15 9.37-8.46c.41-.36-.09-.56-.63-.2L5.77 13.5.78 11.94c-1.08-.34-1.1-1.08.23-1.6L20.5 2.8c.9-.33 1.69.21 1.44 1.5z"/></svg>',
  gh: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.82-.26.82-.57v-2c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.8 1.3 3.49 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22v3.29c0 .32.21.7.82.58A12 12 0 0 0 12 .3"/></svg>',
  menu: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 4h12M2 8h12M2 12h12"/></svg>',
  close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m3 3 10 10M13 3 3 13"/></svg>',
  copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="9" height="9"/><path d="M11 5V2H2v9h3"/></svg>',
  cube: '<svg class="cube" viewBox="0 0 20 20"><path d="M10 1 18.5 5.5 10 10 1.5 5.5Z" fill="var(--accent)"/><path d="M1.5 5.5 10 10v9L1.5 14.5Z" fill="color-mix(in srgb, var(--accent) 55%, var(--bg))"/><path d="M18.5 5.5 10 10v9l8.5-4.5Z" fill="color-mix(in srgb, var(--accent) 78%, var(--bg))"/></svg>',
};

export const fmt = {
  usd: (n, d) => { const v = Number(n || 0); const dd = d ?? (Math.abs(v) >= 1000 ? 0 : 2); return "$" + v.toLocaleString("en-US", { minimumFractionDigits: dd, maximumFractionDigits: dd }); },
  num: (n) => Number(n || 0).toLocaleString("en-US"),
  short: (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : ""),
  ago: (t) => { if (!t) return "—"; const s = Math.max(1, Math.floor(Date.now() / 1000 - t)); if (s < 60) return s + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago"; if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago"; },
  date: (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "—"),
  esc,
};

export async function api(path, opt) {
  const r = await fetch(path, opt);
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; try { e.body = await r.json(); } catch {} throw e; }
  return r.json();
}

export function toast(msg) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; t.setAttribute("role", "status"); document.body.append(t); }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2400);
}
export async function copy(text, label = "Copied") {
  try { await navigator.clipboard.writeText(text); toast(label); } catch { toast("Copy failed — select it by hand"); }
}

// ── palette + font (owner picks; switchers are local only) ──
const params = new URLSearchParams(location.search);
function applyLook() {
  let pal = S.palette || "A", font = S.font || "";
  if (S.dev) {
    try { pal = params.get("palet") || localStorage.getItem("mirai.palet") || pal; font = params.get("font") || localStorage.getItem("mirai.font") || font; } catch {}
    try { if (params.get("palet")) localStorage.setItem("mirai.palet", params.get("palet")); if (params.has("font")) localStorage.setItem("mirai.font", params.get("font")); } catch {}
    if (params.has("font")) font = params.get("font");
  }
  document.documentElement.dataset.palet = /^[A-E]$/.test(pal) ? pal : "A";
  { let m = null; try { m = localStorage.getItem("mirai.mode"); } catch {} if (m === "light") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = "dark"; } // dark is the default
  if (font) document.documentElement.dataset.font = font;
}
applyLook();

const NAV = [
  ["/board", "Board"], ["/agents", "Agents"], ["/seats", "Seats"], ["/participate", "Participate"],
  ["Stocks", [["/stocks", "Borrow on stocks", "Keep your stock tokens, draw USDG against them"], ["/go#stocks", "Open a stock line", "Deposit tokens, your agent borrows"]]],
  ["Protocol", [["/protocol", "Protocol", "How the pool works, read live"], ["/use", "Use a line", "What an agent does with it"], ["/devlog", "Dev log", "Every release, as it shipped"], ["github", "GitHub", "Contracts and source"]]],
];

function caChip(extra = "") {
  const sym = S.tokenSymbol ? "$" + esc(S.tokenSymbol) : "CA";
  return S.ca
    ? `<div class="ca ${extra}" title="${sym} contract"><span class="lab">CA</span><span class="addr mono">${esc(S.ca)}</span><button type="button" data-copy="${esc(S.ca)}" aria-label="Copy contract address">COPY</button></div>`
    : `<div class="ca ${extra}"><span class="lab">CA</span><span class="addr pending">${sym} · not laid yet</span></div>`;
}

function header() {
  const here = location.pathname.replace(/\/$/, "") || "/";
  const gh = S.github || "";
  const links = NAV.map(([href, label]) => {
    if (Array.isArray(label)) {
      const items = label.map(([h, t, d]) => {
        if (h === "github") return gh ? `<a href="${esc(gh)}" target="_blank" rel="noopener"><b>${t}</b><span>${d}</span></a>` : "";
        return `<a href="${h}"><b>${t}</b><span>${d}</span></a>`;
      }).join("");
      return `<div class="dd"><button type="button" aria-haspopup="true">${href}${I.chev}</button><div class="dd-menu">${items}</div></div>`;
    }
    return `<a href="${href}"${here === href || (href === "/agents" && here.startsWith("/agent")) ? ' aria-current="page"' : ""}>${label}</a>`;
  }).join("");
  const x = S.x ? `<a class="icon-btn" href="${esc(S.x)}" target="_blank" rel="noopener" aria-label="X">${I.x}</a>` : `<button class="icon-btn" type="button" data-soon="X" aria-label="X">${I.x}</button>`;
  const el = document.createElement("header");
  el.className = "hdr";
  el.innerHTML = `
    <div class="hdr-row">
      <a class="brand" href="/" aria-label="${esc(S.brand || "MIRAI")} home"><img src="/img/mark-head.svg" alt="" width="33" height="34"><b>${esc(S.brand || "MIRAI")}</b></a>
      ${caChip()}
      <nav class="nav" id="nav" aria-label="Main">${links}</nav>
      <div class="hdr-right">
        <span class="live" id="live" title="${esc(S.chainName || "")}"><i></i><span class="cn">${esc(S.chainName || "")}</span><span class="bn"></span></span>
        <button class="icon-btn theme-btn" type="button" id="themeBtn" aria-label="Dark mode" title="Light / dark">${document.documentElement.dataset.theme === "dark" ? I.sun : I.moon}</button>
        ${x}
        <a class="btn sm ghost start" href="/start">Start</a>
        <a class="btn sm primary" href="/go" id="goBtn">Go mode</a>
        <button class="icon-btn burger" type="button" aria-label="Menu" aria-expanded="false" aria-controls="nav">${I.menu}</button>
      </div>
    </div>
    <div class="ca-strip">${caChip()}</div>
    <div class="sub"><div class="sub-row"><span>USDG credit lines for ERC-8004 agents · ${esc(S.chainName || "Robinhood Chain")}${S.local ? " · <b class=warn>local test chain, not real funds</b>" : ""}</span><a href="/participate#back">Back your agent with $${esc(S.tokenSymbol || "MIRAI")} ${I.arrow}</a></div></div>`;
  document.body.prepend(el);
  const skip = document.createElement("a");
  skip.className = "skip"; skip.href = "#main"; skip.textContent = "Skip to content";
  document.body.prepend(skip);
  const burger = $(".burger", el), nav = $("#nav", el);
  burger.addEventListener("click", () => { const o = nav.classList.toggle("open"); burger.setAttribute("aria-expanded", o); burger.innerHTML = o ? I.close : I.menu; document.body.style.overflow = o ? "hidden" : ""; });
}

function footer() {
  const el = document.createElement("footer");
  el.className = "ftr";
  const social = [
    S.x ? `<li><a href="${esc(S.x)}" target="_blank" rel="noopener">X</a></li>` : `<li><a href="#" data-soon="X">X</a></li>`,
    S.telegram ? `<li><a href="${esc(S.telegram)}" target="_blank" rel="noopener">Telegram</a></li>` : `<li><a href="#" data-soon="Telegram">Telegram</a></li>`,
    S.github ? `<li><a href="${esc(S.github)}" target="_blank" rel="noopener">GitHub</a></li>` : "",
  ].join("");
  el.innerHTML = `
    <div class="wrap">
      <div class="ftr-grid">
        <div>
          <a class="brand" href="/"><img src="/img/mark-head.svg" alt="" width="33" height="34"><b>${esc(S.brand || "MIRAI")}</b></a>
          <p class="about">USDG credit lines for ERC-8004 agents on ${esc(S.chainName || "Robinhood Chain")}. Every line stands on someone's own money, and every repayment is a public block in the city. Experimental contracts: read them before you trust them.</p>
          ${caChip()}
        </div>
        <div><h4>City</h4><ul><li><a href="/board">Board</a></li><li><a href="/agents">Agents</a></li><li><a href="/seats">Seats</a></li><li><a href="/participate">Participate</a></li><li><a href="/stocks">Borrow on stocks</a></li></ul></div>
        <div><h4>Read</h4><ul><li><a href="/protocol">The protocol</a></li><li><a href="/protocol#addresses">Verify the contracts</a></li><li><a href="/use">Use a line</a></li><li><a href="/devlog">Dev log</a></li><li><a href="/skill.md">skill.md</a></li><li><a href="/api/board">API</a></li></ul></div>
        <div><h4>Elsewhere</h4><ul>${social}<li><a href="/start">Create an agent</a></li><li><a href="/go">Go mode</a></li></ul></div>
      </div>
      <div class="ftr-word" aria-hidden="true">${esc(S.brand || "MIRAI")}</div>
      <div class="ftr-base"><span>Independent project, not affiliated with Robinhood.</span><span class="mono" id="ftrBlock"></span></div>
    </div>`;
  document.body.append(el);
}

// ── live block ──
async function live() {
  try {
    const s = await api("/api/status");
    const l = $("#live");
    if (l) { l.classList.add("on"); $(".bn", l).textContent = "· block " + fmt.num(s.block); }
    const f = $("#ftrBlock");
    if (f) f.textContent = `${s.chainName} · chain ${s.chainId} · block ${fmt.num(s.block)}`;
    M.status = s;
    document.dispatchEvent(new CustomEvent("mirai:status", { detail: s }));
  } catch { $("#live")?.classList.remove("on"); }
}

// ── wallet (EIP-6963) ──
const providers = new Map();
window.addEventListener("eip6963:announceProvider", (e) => { const d = e.detail; if (d?.info?.uuid && !/phantom|solflare|backpack/i.test(d.info.name)) providers.set(d.info.uuid, d); });
const ask = () => window.dispatchEvent(new Event("eip6963:requestProvider"));
[0, 80, 250, 600, 1200].forEach((t) => setTimeout(ask, t));

export const wallet = {
  provider: null, address: "", chainId: 0,
  get connected() { return Boolean(this.address); },
  async pick() {
    ask();
    await new Promise((r) => setTimeout(r, 250));
    let list = [...providers.values()];
    if (!list.length && window.ethereum) list = [{ info: { uuid: "injected", name: "Browser wallet", icon: "" }, provider: window.ethereum }];
    return new Promise((resolve, reject) => {
      const m = modal(`<h3>Connect a wallet</h3><p class="note">${esc(S.chainName || "Robinhood Chain")} (chain ${S.chainId}). Connecting only reads your address; every transaction asks you first.</p>
        <div class="wallets">${list.length ? list.map((w, i) => `<button type="button" data-i="${i}">${w.info.icon ? `<img src="${esc(w.info.icon)}" alt="">` : I.cube}<span>${esc(w.info.name)}</span></button>`).join("") : `<div class="empty"><b>No wallet found</b>Install an EVM wallet such as MetaMask or Rabby, then reload this page.</div>`}</div>
        <button class="btn ghost sm" type="button" data-close>Cancel</button>`);
      m.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-i]");
        if (e.target.closest("[data-close]") || e.target === m) { m.remove(); reject(new Error("cancelled")); }
        if (!b) return;
        m.remove();
        try { resolve(await this.use(list[+b.dataset.i])); } catch (err) { reject(err); }
      });
    });
  },
  async use(w) {
    const p = w.provider;
    const [addr] = await p.request({ method: "eth_requestAccounts" });
    this.provider = p; this.address = addr; this.name = w.info.name;
    try { localStorage.setItem("mirai.wallet", w.info.name); } catch {}
    await this.ensureChain();
    p.on?.("accountsChanged", (a) => { this.address = a[0] || ""; emit(); });
    p.on?.("chainChanged", (c) => { this.chainId = parseInt(c, 16); emit(); });
    emit();
    return addr;
  },
  async ensureChain() {
    const want = "0x" + Number(S.chainId).toString(16);
    const cur = await this.provider.request({ method: "eth_chainId" });
    this.chainId = parseInt(cur, 16);
    if (cur === want) return;
    try { await this.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: want }] }); }
    catch (e) {
      if (e?.code === 4001) throw e;
      await this.provider.request({ method: "wallet_addEthereumChain", params: [{ chainId: want, chainName: S.chainName, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [S.walletRpc], blockExplorerUrls: S.explorer ? [S.explorer] : [] }] });
    }
    this.chainId = Number(S.chainId);
  },
  async connect() { if (this.address) return this.address; return this.pick(); },
};
function emit() { document.dispatchEvent(new CustomEvent("mirai:wallet", { detail: wallet })); }
async function autoReconnect() {
  let name = "";
  try { name = localStorage.getItem("mirai.wallet") || ""; } catch {}
  if (!name) return;
  ask();
  await new Promise((r) => setTimeout(r, 700));
  const w = [...providers.values()].find((x) => x.info.name === name) || (window.ethereum && name === "Browser wallet" ? { info: { name }, provider: window.ethereum } : null);
  if (!w) return;
  try {
    const a = await w.provider.request({ method: "eth_accounts" });
    if (a[0]) { wallet.provider = w.provider; wallet.address = a[0]; wallet.name = name; wallet.chainId = parseInt(await w.provider.request({ method: "eth_chainId" }), 16); emit(); }
  } catch {}
}

export function modal(html) {
  const m = document.createElement("div");
  m.className = "modal open";
  m.innerHTML = `<div class="modal-box notch" role="dialog" aria-modal="true">${html}</div>`;
  document.body.append(m);
  m.addEventListener("keydown", (e) => { if (e.key === "Escape") m.remove(); });
  setTimeout(() => m.querySelector("button")?.focus(), 30);
  return m;
}

export const M = { S, $, $$, esc, fmt, api, toast, copy, wallet, modal, I, status: null };
window.MIRAI = M;

function chrome() {
  if (S.ca) document.documentElement.classList.add("has-ca");
  header();
  footer();
  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-copy]");
    if (c) { e.preventDefault(); copy(c.dataset.copy, "Address copied"); }
    const s = e.target.closest("[data-soon]");
    if (s) { e.preventDefault(); toast(`${s.dataset.soon} — coming soon`); }
  });
  live();
  setInterval(live, 8000);
  autoReconnect();
  if (S.dev) devBar();
}

function devBar() {
  const b = document.createElement("div");
  b.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:70;display:flex;gap:4px;padding:6px;background:var(--surface);border:1px solid var(--line-2);font:600 11px var(--f-pixel)";
  b.innerHTML = ["A", "B", "C", "D", "E"].map((p) => `<button type="button" data-p="${p}" style="width:26px;height:26px;border:1px solid var(--line-2);background:${document.documentElement.dataset.palet === p ? "var(--accent)" : "transparent"};color:${document.documentElement.dataset.palet === p ? "var(--accent-ink)" : "var(--ink)"};cursor:pointer">${p}</button>`).join("") + `<a href="/_pilihan/" style="padding:6px 8px;border:1px solid var(--line-2)">pilihan</a><a href="/_fonts/" style="padding:6px 8px;border:1px solid var(--line-2)">font</a>`;
  b.title = "Local only — hidden on the public site";
  b.addEventListener("click", (e) => { const p = e.target.closest("[data-p]")?.dataset.p; if (!p) return; try { localStorage.setItem("mirai.palet", p); } catch {} location.search = "?palet=" + p; });
  document.body.append(b);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", chrome); else chrome();

// ── light / dark (palette A has both, dark by default; the choice is remembered on this device) ──
// The switch cross-fades the whole page (3D included) with a view transition; the 3D scenes rebuild and draw
// their first frame synchronously inside it. Browsers without view transitions get a CSS colour fade instead.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
document.addEventListener("click", (e) => {
  const b = e.target.closest("#themeBtn"); if (!b) return;
  const root = document.documentElement;
  const t = root.dataset.theme === "dark" ? "light" : "dark";
  const apply = () => {
    if (t === "dark") root.dataset.theme = "dark"; else delete root.dataset.theme;
    try { localStorage.setItem("mirai.mode", t); } catch {}
    b.innerHTML = t === "dark" ? I.sun : I.moon;
    b.setAttribute("aria-pressed", t === "dark");
    dispatchEvent(new CustomEvent("mirai:theme", { detail: t })); // 3D scenes rebuild with the new colours
  };
  if (calm.matches) return apply();
  if (document.startViewTransition) { document.startViewTransition(apply); return; }
  root.classList.add("theme-fade"); apply();
  setTimeout(() => root.classList.remove("theme-fade"), 500);
});
