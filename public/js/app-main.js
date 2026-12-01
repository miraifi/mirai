// The MIRAI app: one page for agent owners and lenders. A sidebar (a bottom bar and a drawer on phones), a top bar with
// the chain and the wallet, and a main area that swaps sections in place by the address hash (#overview, #borrow,
// #repay, #lend, #back, #agents, #work, #payments, #settings, #start), so back and forward work and nothing reloads.
// Sections reuse the Go mode modules (go-*.js); every figure is read from the chain or MIRAI's free API.
import { M } from "/js/app-core.js";
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
const { $, $$, esc, S, wallet, fmt } = M;

const ico = (d) => `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const SECTIONS = [
  ["overview", "Overview", "Your agents, their lines, loans and score", ico('<rect x="3" y="3" width="6" height="6" rx="1.2"/><rect x="11" y="3" width="6" height="6" rx="1.2"/><rect x="3" y="11" width="6" height="6" rx="1.2"/><rect x="11" y="11" width="6" height="6" rx="1.2"/>')],
  ["borrow", "Borrow", "Draw USDG on a line, or open a stock line", ico('<path d="M10 3v9M6 8l4 4 4-4"/><path d="M3 14v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2"/>')],
  ["repay", "Repay", "Every open loan, soonest due first", ico('<path d="M10 13V4M6 8l4-4 4 4"/><path d="M3 14v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2"/>')],
  ["lend", "Lend", "Deposit USDG in the pool, earn the lenders' share", ico('<ellipse cx="10" cy="5" rx="6" ry="2.2"/><path d="M4 5v5c0 1.2 2.7 2.2 6 2.2s6-1 6-2.2V5"/><path d="M4 10v5c0 1.2 2.7 2.2 6 2.2s6-1 6-2.2v-5"/>')],
  ["back", "Back", "Back a line: desks, seats, the Ethos lane", ico('<path d="M10 2.5 16 5v4.5c0 3.7-2.6 6.6-6 8-3.4-1.4-6-4.3-6-8V5Z"/><path d="m7.5 10 1.8 1.8L12.8 8"/>')],
  ["agents", "Agents", "Search the pool and the ERC-8004 directory", ico('<circle cx="7.5" cy="7" r="2.8"/><path d="M2.5 16.5c.6-2.8 2.6-4.2 5-4.2s4.4 1.4 5 4.2"/><circle cx="14" cy="7.8" r="2.2"/><path d="M14 12.5c1.8 0 3.2 1.1 3.6 3.2"/>')],
  ["work", "Work", "Paid requests your agents can take", ico('<rect x="3" y="6" width="14" height="10" rx="1.5"/><path d="M7.5 6V4.5A1.5 1.5 0 0 1 9 3h2a1.5 1.5 0 0 1 1.5 1.5V6M3 10.5h14"/>')],
  ["payments", "Payments", "Income box and x402 payTo", ico('<rect x="2.5" y="5" width="15" height="11" rx="1.5"/><path d="M2.5 8.5h15M13 12.5h2"/>')],
  ["funds", "Funds", "ETH for gas, USDG, swaps", ico('<path d="M3 7.5h14v8a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15.5Z"/><path d="M5 7.5V5.5A1.5 1.5 0 0 1 6.5 4h7A1.5 1.5 0 0 1 15 5.5v2"/><circle cx="13.5" cy="12" r="1"/>')],
  ["settings", "Settings", "Repay on time, line keys, leases", ico('<path d="M4 5h7M15 5h1M4 10h2M10 10h6M4 15h9M17 15h-1"/><circle cx="13" cy="5" r="1.8"/><circle cx="8" cy="10" r="1.8"/><circle cx="14.5" cy="15" r="1.8"/>')],
  ["start", "Start", "Create an agent with its first line", ico('<circle cx="10" cy="10" r="7"/><path d="M10 6.5v7M6.5 10h7"/>')],
];
const TABBAR = ["overview", "borrow", "repay", "work"];
const SET_TABS = [["repay", "Repay on time", "/js/go-repay.js"], ["key", "Line keys", "/js/go-key.js"], ["lease", "Lease", "/js/go-lease.js"]];

// ── the context the Go mode modules read
const ctx = { agents: [], records: {}, escrow: [], agent: 0, params: null, loaded: false };
ctx.link = (tab, id) => {
  const a = id != null && id !== "" ? "/" + id : "";
  return { repay: `#settings/repay${a}`, key: `#settings/key${a}`, lease: "#settings/lease", income: `#payments${a}`, line: `#back${a}`, jobs: "#work", start: "#start", desk: "#overview" }[tab] || `#${tab}${a}`;
};
ctx.go = (tab, id) => { if (id) ctx.agent = Number(id); location.hash = ctx.link(tab, id); };
ctx.agentHref = (id) => `#agents/${id}`;
ctx.refresh = () => load(true);
ctx.panel = openPanel; ctx.closePanel = closePanel;

// ── old addresses: /go and /start redirect here as /app?from=go|start, keeping the old #tab/agent
{
  const from = new URLSearchParams(location.search).get("from");
  if (from === "go" || from === "start") {
    const [t = "", a = ""] = location.hash.replace(/^#/, "").split("/");
    const map = { "": "overview", desk: "overview", repay: "settings/repay", key: "settings/key", income: "payments", lease: "settings/lease", line: "back", jobs: "work", stocks: "borrow", tools: "start", agents: "overview" };
    const h = from === "start" && !t ? "start" : (map[t] ?? "overview") + (/^\d{1,9}$/.test(a) && ["repay", "key", "income", "line"].includes(t) ? "/" + a : "");
    history.replaceState(null, "", "/app#" + h);
  }
}

// ── chrome
$("#nav").innerHTML = SECTIONS.map(([k, t, , i]) => `<a href="#${k}" data-s="${k}">${i}<span>${t}</span></a>`).join("");
$("#tabbar").innerHTML = SECTIONS.filter(([k]) => TABBAR.includes(k)).map(([k, t, , i]) => `<a href="#${k}" data-s="${k}">${i}<span>${t}</span></a>`).join("") + `<button type="button" id="more">${ico('<circle cx="5" cy="10" r="1.3"/><circle cx="10" cy="10" r="1.3"/><circle cx="15" cy="10" r="1.3"/>')}<span>More</span></button>`;
const drawer = (open) => { $("#side").classList.toggle("open", open); $("#scrim").hidden = !open; $("#burger").setAttribute("aria-expanded", String(open)); };
$("#burger").onclick = () => drawer(!$("#side").classList.contains("open"));
$("#more").onclick = () => drawer(true);
$("#scrim").onclick = () => drawer(false);
$("#nav").addEventListener("click", () => drawer(false));
$("#panelClose").onclick = () => { closePanel(); const r = route(); if (r.sec === "agents" || r.sec === "work") history.pushState(null, "", "#" + r.sec); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$(".modal")) { drawer(false); if (!$("#panel").hidden) $("#panelClose").click(); } });

function chainPill(s) {
  for (const el of [$("#topChain"), $("#sideChain")]) {
    el.classList.toggle("on", Boolean(s));
    $("span", el).textContent = s ? `${S.chainName} · ${fmt.num(s.block)}` : `${S.chainName || "Robinhood Chain"} · offline`;
    el.title = s ? `chain ${s.chainId}, block ${s.block}` : "the chain can't be read right now";
  }
}
chainPill(null);
document.addEventListener("mirai:status", (e) => chainPill(e.detail));
// the wallet's public profile (server/names.mjs): a name and a picture (a MIRAI cat or the owner's own image), set
// with one free signature; a wallet with no profile shows the MIRAI cat its address picks
const profiles = new Map();
const autoPic = (a) => `/img/avatars/mira-${String((parseInt(a.toLowerCase().slice(2, 10), 16) % 12) + 1).padStart(2, "0")}.png`;
const small = (u) => (/^\/img\/avatars\/mira-\d\d\.png$/.test(u) ? u.replace(/\.png$/, "-128.png") : u);
const picImg = (u, size) => `<img class="av-pic" src="${esc(small(u))}" alt="" width="${size}" height="${size}">`;
function profileFor(addr) {
  const a = addr.toLowerCase();
  if (!profiles.has(a)) profiles.set(a, M.api(`/api/names?address=${a}`).catch(() => ({ name: null, picture: autoPic(a), pictureKind: "auto" })));
  return profiles.get(a);
}
function walletBox() {
  const box = $("#walletBox");
  if (!wallet.connected) { box.innerHTML = `<button class="btn primary sm" type="button" id="connect">Connect wallet</button>`; $("#connect").onclick = () => wallet.connect().catch(() => {}); return; }
  const addr = wallet.address;
  box.innerHTML = `<button class="app-addr" type="button" id="addrBtn" aria-haspopup="true" aria-expanded="false"><span id="addrPic">${picImg(autoPic(addr), 22)}</span><span class="mono" id="addrLabel">${fmt.short(addr)}</span></button><div class="app-menu" id="addrMenu" hidden><span class="note" id="addrNote">${esc(wallet.name || "Wallet")} · ${esc(S.chainName)}</span><button type="button" id="nameBtn">Name and picture</button><button type="button" data-copy="${esc(addr)}">Copy address</button><button type="button" id="disc">Disconnect</button></div>`;
  $("#addrBtn").onclick = () => { const m = $("#addrMenu"); m.hidden = !m.hidden; $("#addrBtn").setAttribute("aria-expanded", String(!m.hidden)); };
  $("#disc").onclick = () => wallet.disconnect();
  $("#nameBtn").onclick = () => { $("#addrMenu").hidden = true; editProfile(); };
  profileFor(addr).then((p) => {
    if (wallet.address !== addr || !p) return;
    $("#addrPic").innerHTML = picImg(p.picture || autoPic(addr), 22);
    if (p.name) { $("#addrLabel").textContent = p.name; $("#addrLabel").classList.remove("mono"); $("#addrNote").textContent = `${fmt.short(addr)} · ${S.chainName}`; }
  });
}
walletBox();

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
const toDataUrl = (blob) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error("Couldn't read the picture.")); r.readAsDataURL(blob); });
/** The picked file, cropped to its centre square and shrunk to 256×256 (WebP, else JPEG), under 150 KB. */
async function squarePic(file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error("Pick a PNG, JPEG or WebP picture.");
  if (file.size > 15_000_000) throw new Error("That file is over 15 MB.");
  const bmp = await createImageBitmap(file).catch(() => { throw new Error("That picture couldn't be opened."); });
  const s = Math.min(bmp.width, bmp.height), c = document.createElement("canvas"); c.width = c.height = 256;
  c.getContext("2d").drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 256, 256);
  for (const [type, q] of [["image/webp", 0.88], ["image/webp", 0.7], ["image/jpeg", 0.85], ["image/jpeg", 0.65]]) {
    const b = await new Promise((ok) => c.toBlob(ok, type, q));
    if (b && b.type === type && b.size <= 150_000) return b;
  }
  throw new Error("That picture is too big even after shrinking.");
}

async function editProfile() {
  const addr = wallet.address, cur = (await profileFor(addr)) || {};
  const curName = cur.name || "", curDefault = cur.pictureKind === "default" ? Number(/mira-(\d\d)/.exec(cur.picture || "")?.[1]) : 0;
  const st = { kind: cur.pictureKind || "auto", id: curDefault, blob: null, url: cur.picture || autoPic(addr), changed: false };
  const cats = Array.from({ length: 12 }, (_, i) => i + 1);
  const m = M.modal(`<h3>Your wallet profile</h3>
    <p class="note">A public name and picture for ${esc(fmt.short(addr))}, shown in the MIRAI app instead of the address.</p>
    <div class="prof-pv"><span id="pvPic">${picImg(st.url, 56)}</span><div><b id="pvName">${esc(curName || fmt.short(addr))}</b><span class="mono">${esc(fmt.short(addr))}</span></div></div>
    <div class="field"><label for="wName">Name <span class="muted">(optional)</span></label><input class="input" id="wName" maxlength="20" autocomplete="off" spellcheck="false" value="${esc(curName)}" placeholder="e.g. mira.builder"></div>
    <p class="hint" id="wHint">3 to 20 letters, numbers, dot, dash or underscore.</p>
    <div class="field"><label>Picture</label><div class="pic-grid" id="wPics">${cats.map((n) => `<button type="button" data-cat="${n}" aria-pressed="${st.kind === "default" && st.id === n}" title="MIRAI cat ${n}">${picImg(`/img/avatars/mira-${String(n).padStart(2, "0")}.png`, 44)}</button>`).join("")}<button type="button" class="pic-up" id="wUp" aria-pressed="${st.kind === "upload"}" title="Upload your own"><svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M10 13V4M6.5 7.5 10 4l3.5 3.5M4 13.5v2A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-2"/></svg></button></div>
      <input type="file" id="wFile" accept="image/png,image/jpeg,image/webp" hidden></div>
    <p class="hint" id="wPicHint">Pick a MIRAI cat or upload your own picture (PNG, JPEG or WebP; it is cropped to a square). With none picked, your address picks a cat.</p>
    <p class="note">Free: one signature in your wallet, no gas, no funds move. Names that could pass for MIRAI, its team or an address are reserved.</p>
    <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="wSave" disabled>Sign and save</button>${curName || cur.pictureKind === "default" || cur.pictureKind === "upload" ? `<button class="btn ghost" type="button" id="wClear">Remove profile</button>` : ""}<button class="btn ghost" type="button" id="wCancel">Cancel</button></div>`);
  const root = m, close = () => m.remove();
  const inp = $("#wName", root), hint = $("#wHint", root), save = $("#wSave", root), picHint = $("#wPicHint", root);
  let nameOk = true, seq = 0, timer = null;
  const ready = () => { save.disabled = !(nameOk && (st.changed || inp.value.trim() !== curName)); };
  const preview = () => { $("#pvPic", root).innerHTML = picImg(st.url, 56); $("#pvName", root).textContent = inp.value.trim() || fmt.short(addr); };
  inp.oninput = () => {
    const v = inp.value.trim(); clearTimeout(timer); preview();
    if (!v || v === curName) { nameOk = true; hint.textContent = "3 to 20 letters, numbers, dot, dash or underscore."; return ready(); }
    nameOk = false; ready(); const my = ++seq;
    timer = setTimeout(async () => {
      const j = await M.api(`/api/names?name=${encodeURIComponent(v)}`).catch(() => null);
      if (my !== seq) return;
      if (!j) { hint.textContent = "Can't check the name right now."; return; }
      nameOk = !!j.ok; hint.textContent = j.ok ? `${v} is free.` : (j.reason || "That name can't be used.").replace(/^./, (c) => c.toUpperCase()) + "."; ready();
    }, 350);
  };
  const press = (el) => root.querySelectorAll("#wPics button").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
  root.querySelectorAll("[data-cat]").forEach((b) => (b.onclick = () => { const n = Number(b.dataset.cat); Object.assign(st, { kind: "default", id: n, blob: null, url: `/img/avatars/mira-${String(n).padStart(2, "0")}.png`, changed: true }); press(b); preview(); ready(); }));
  $("#wUp", root).onclick = () => $("#wFile", root).click();
  $("#wFile", root).onchange = async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try { const blob = await squarePic(f); Object.assign(st, { kind: "upload", id: 0, blob, url: URL.createObjectURL(blob), changed: true }); press($("#wUp", root)); picHint.textContent = `Your picture, ${Math.round(blob.size / 1024)} KB.`; preview(); ready(); }
    catch (err) { picHint.textContent = err.message; }
  };
  const sign = async (name, clear = false) => {
    save.disabled = true; hint.textContent = "Confirm the signature in your wallet…";
    try {
      let picture = "", image;
      if (!clear) {
        let blob = st.blob;
        if (st.kind === "upload" && !blob) blob = await fetch(cur.picture).then((r) => (r.ok ? r.blob() : null));   // keep the current own picture
        if (st.kind === "upload" && blob) { picture = `upload:${hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))}`; image = await toDataUrl(blob); }
        else if (st.kind === "default" && st.id) picture = `default:${st.id}`;
      }
      const issuedAt = Math.floor(Date.now() / 1000);
      const { message } = await M.api(`/api/names/message?${new URLSearchParams({ address: addr, name, picture, issuedAt: String(issuedAt) })}`);
      const signature = await (await g.connect()).signMessage(message);
      const r = await fetch("/api/names", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: addr, name, picture, ...(image ? { image } : {}), issuedAt, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `It failed (${r.status}).`);
      profiles.set(addr.toLowerCase(), Promise.resolve(j));
      close(); M.toast(clear ? "Profile removed." : "Profile saved."); walletBox();
    } catch (e) { const w = await g.why(e); hint.textContent = w.text; ready(); }
  };
  save.onclick = () => sign(inp.value.trim());
  $("#wClear", root)?.addEventListener("click", () => sign("", true));
  $("#wCancel", root).onclick = close;
  m.addEventListener("click", (e) => { if (e.target === m) close(); });
  inp.focus();
}

// ── panel (an agent record, a work request…) opens beside the section, not on a new page
function openPanel(title, html) { $("#panelTitle").textContent = title; $("#panelBody").innerHTML = html; $("#panel").hidden = false; document.body.classList.add("panel-open"); return $("#panelBody"); }
function closePanel() { $("#panel").hidden = true; document.body.classList.remove("panel-open"); }

// ── routing
function route() {
  const parts = location.hash.replace(/^#/, "").split("/").filter(Boolean);
  const sec = SECTIONS.some(([k]) => k === parts[0]) ? parts[0] : "overview";
  return { sec, parts: parts.slice(1) };
}
let current = "";
async function render(force = false) {
  const { sec, parts } = route();
  const meta = SECTIONS.find(([k]) => k === sec);
  $$("[data-s]").forEach((a) => a.classList.toggle("on", a.dataset.s === sec));
  $$("[data-s]").forEach((a) => (a.dataset.s === sec ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  $("#title").textContent = meta[1]; $("#subtitle").textContent = meta[2];
  document.title = `${meta[1]} · MIRAI app`;
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id && !["agents"].includes(sec)) ctx.agent = Number(id);
  if (!["agents", "work"].includes(sec)) closePanel();
  const key = location.hash;
  if (key === current && !force) return;
  current = key;
  const main = $("#main");
  try {
    if (sec === "overview") return overview(main);
    if (sec === "repay") return repay(main);
    if (sec === "payments") return payments(main, parts);
    if (sec === "settings") return settings(main, parts);
    if (sec === "borrow" || sec === "lend") { const m = await import("/js/app-money.js"); return m[sec](main, ctx, parts); }
    const m = await import(`/js/app-${sec}.js`);
    return m.render(main, ctx, parts);
  } catch (e) { console.warn(e); main.innerHTML = `<div class="empty"><b>This section couldn't load</b>Reload the page and try again.</div>`; }
}
addEventListener("hashchange", () => render());

// ── data
let loading = null;
async function load(force) {
  if (loading) return loading;
  loading = (async () => {
    if (wallet.connected) await desk.loadAgents(ctx); else { ctx.agents = []; ctx.loaded = false; }
    const busy = document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && document.activeElement.closest("#main");
    if (force || (!busy && !$(".modal"))) {
      const { sec } = route();
      if (force || ["overview", "repay"].includes(sec)) await render(true);
    }
  })().finally(() => { loading = null; });
  return loading;
}
document.addEventListener("mirai:wallet", () => { walletBox(); ctx.loaded = false; ctx.records = {}; load(true); });
setInterval(() => load(false), 20000);

// ── sections built here from the shared modules
const U = desk.U;
function dash() {
  const t = ctx.totals || {};
  return `<div class="app-stats"><div><span class="k">Free to borrow</span><b>${U(t.available)}</b></div><div><span class="k">Total lines</span><b>${U(t.lines)}</b></div><div><span class="k">Owed now</span><b>${U(t.owed)}</b></div><div><span class="k">USDG in wallet</span><b>${ctx.usdgBal != null ? U(ctx.usdgBal) : "—"}</b></div></div>`;
}
function overview(main) {
  if (!wallet.connected) { main.innerHTML = welcome(); return; }
  main.innerHTML = `${ctx.loaded ? dash() : ""}<div class="cards go-cards" id="deskCards"></div>`;
  desk.renderDesk($("#deskCards"), ctx);
}
function welcome() {
  return `<section class="app-hello"><h2>Your agents, their lines and loans, in one place.</h2><p>Connect the wallet that owns your agents to see each one's line, what it owes and when, its MIRAI Score and what its next floor needs. Every step is listed before your wallet signs it; nothing moves until you confirm.</p><div class="input-row"><button class="btn primary" type="button" data-connect>Connect wallet</button><a class="btn ghost" href="#start">Create an agent</a><a class="btn ghost" href="#agents">Look up any agent</a></div></section>`;
}
document.addEventListener("click", (e) => { if (e.target.closest("[data-connect]")) wallet.connect().catch(() => {}); });
function repay(main) {
  if (!wallet.connected) { main.innerHTML = g.needWallet("Connect the wallet that owns your agents to see what they owe."); return; }
  if (!ctx.loaded) { main.innerHTML = `<div class="empty"><b>Reading your loans…</b></div>`; return; }
  const loans = desk.openLoansOf(ctx);
  const total = loans.reduce((s, l) => s + l.principal + l.fee, 0);
  main.innerHTML = `<div class="app-stats"><div><span class="k">Open loans</span><b>${loans.length}</b></div><div><span class="k">Owed in all</span><b>${U(total)}</b></div><div><span class="k">Overdue</span><b>${loans.filter((l) => l.overdue).length}</b></div><div><span class="k">Next due</span><b>${loans.length ? esc(g.rel(loans.find((l) => !l.overdue)?.dueAt || loans[0].dueAt)) : "—"}</b></div></div>
    <div class="action-box" id="repayList"><h3>Open loans, soonest due first</h3>${loans.length ? `<div class="go-loans">${loans.map((l) => `<div class="app-loan-agent"><a class="ag" href="#agents/${l.agent.id}">${g.avatar(l.agent.id, l.agent.name)}<span><b>${esc(desk.label(l.agent))}</b><small>#${l.agent.id}</small></span></a></div>${desk.loanRow(l.agent, l)}`).join("")}${loans.some((l) => l.overdue) ? desk.GRACE_NOTE : ""}</div>` : `<p class="note">No open loan. Borrow from <a class="link" href="#borrow">Borrow</a>.</p>`}
    ${g.live("autoRepay") ? `<p class="hint">Rather not repay by hand? <a class="link" href="#settings/repay${ctx.agent ? "/" + ctx.agent : ""}">Set up Repay on time</a>: a keeper repays marked loans in the hours before they are due, from money you set aside.</p>` : ""}</div>`;
  desk.bindActions($("#repayList"), ctx);
}
async function payments(main, parts) {
  main.innerHTML = `<div id="payBox"></div><div id="sellers"></div>`;
  const m = await import("/js/go-income.js");
  await m.render($("#payBox"), ctx);
  // sellers that take USDG over x402 (MIRAI's directory): shown only when the server has the route and lists some
  try {
    const s = await M.api("/api/sellers?limit=12");
    const items = s.items || [];
    if (items.length) $("#sellers").innerHTML = `<section class="go-sec"><h3>Sellers that take USDG over x402</h3><div class="go-rows">${items.map((x) => `<div class="go-row"><div><b>${esc(x.untrusted?.name || x.origin)}</b><small>${esc(x.origin)} · ${esc(x.method || "GET")}${x.price ? ` · ${esc(String(x.price.usdg))} USDG a call` : ""}${x.check?.ok ? " · answered with a USDG offer" : ""}</small>${x.untrusted?.description ? `<small>${esc(String(x.untrusted.description).slice(0, 160))}</small>` : ""}</div><div class="input-row"><a class="btn sm ghost" href="${esc(/^https:\/\//.test(x.url) ? x.url : "#payments")}" target="_blank" rel="noopener nofollow">Open</a></div></div>`).join("")}</div><p class="hint">${esc(s.note || "Listed by public x402 lists, not reviewed by MIRAI. Not an endorsement.")} Names and descriptions are the sellers' own words.</p></section>`;
  } catch {}
}
async function settings(main, parts) {
  const sub = SET_TABS.some(([k]) => k === parts[0]) ? parts[0] : "repay";
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  main.innerHTML = `<div class="tabs app-subtabs" role="tablist">${SET_TABS.map(([k, t]) => `<a href="#settings/${k}${id && k !== "lease" ? "/" + id : ""}" role="tab" aria-selected="${k === sub}" ${k === sub ? 'aria-current="page"' : ""}>${t}</a>`).join("")}</div><div id="setBox"></div>`;
  const m = await import(SET_TABS.find(([k]) => k === sub)[2]);
  await m.render($("#setBox"), ctx);
}

render(true);
load(true);
