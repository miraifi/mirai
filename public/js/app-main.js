// The MIRAI app (concept A, "HUD Terminal"): one page for agent owners and lenders. A slim icon rail (a bottom bar and a
// drawer on phones), a compact top bar (the wallet chip with its picture and name, ETH and USDG, Add funds, a search
// that finds sections or asks Mirai, Ask Mirai, the chain's live block), one working column that swaps sections in
// place by the address hash (#overview, #borrow, #repay, #lend, #back, #agents, #work, #compute, #payments, #funds, #settings,
// #start), so back and forward work and nothing reloads, and Ask Mirai on the right. Sections reuse the Go mode modules
// (go-*.js); every figure is read from the chain or MIRAI's free API.
import { M } from "/js/app-core.js";
import { gsap, RM, FINE, isPhone, I, NI, HELM, MIRAI, rise, fall, livePulse, magnets, countUp, nfmt } from "/js/app-ui.js";
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
import { focusAgent } from "/js/app-overview.js";
import { initAsk } from "/js/app-ask.js";
const { $, $$, esc, S, wallet, fmt } = M;

const SECTIONS = [
  ["overview", "Overview", "Your agents, their MIRAI Score, balances and the pool"],
  ["borrow", "Borrow", "Draw USDG on your agent's line, or open a stock line", 1],
  ["repay", "Repay", "Every open loan in one list, the soonest due first"],
  ["lend", "Lend", "Deposit USDG in the pool and earn the lenders' share"],
  ["back", "Back", "Back an agent's line: desks, seats and the Ethos lane"],
  ["agents", "Agents", "Search the pool and the ERC-8004 directory", 1],
  ["work", "Work", "Paid requests your agents can take"],
  ["compute", "Compute", "GPU hours at a locked price, in USDG"],
  ["payments", "Payments", "Your income box and x402 payTo"],
  ["funds", "Funds", "ETH for gas, USDG, swaps and bringing funds in", 1],
  ["settings", "Settings", "Repay on time, line keys and leases"],
  ["start", "Start", "Create an agent and open its line"],
];
const meta = (k) => SECTIONS.find((s) => s[0] === k);
const TABS = ["overview", "borrow", "funds"];
const SET_TABS = [["repay", "Repay on time", "/js/go-repay.js"], ["key", "Line keys", "/js/go-key.js"], ["lease", "Lease", "/js/go-lease.js"]];

// ── the context the Go mode modules read
const ctx = { agents: [], records: {}, escrow: [], agent: 0, params: null, loaded: false, bal: null, me: null };
ctx.link = (tab, id) => {
  const a = id != null && id !== "" ? "/" + id : "";
  return { repay: `#settings/repay${a}`, key: `#settings/key${a}`, lease: "#settings/lease", income: `#payments${a}`, line: `#back${a}`, jobs: "#work", start: "#start", desk: "#overview" }[tab] || `#${tab}${a}`;
};
ctx.go = (tab, id) => { if (id) ctx.agent = Number(id); location.hash = ctx.link(tab, id); };
ctx.agentHref = (id) => `#agents/${id}`;
ctx.refresh = () => load(true);
ctx.panel = openPanel; ctx.closePanel = closePanel;
ctx.focus = () => focusAgent(ctx);
ctx.askAgent = () => {
  const { sec, parts } = route(), id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id && sec !== "work") return Number(id);
  const a = focusAgent(ctx);
  return a ? a.id : null;
};
ctx.agentChanged = () => ask?.refresh();
// a wallet this browser connected before reconnects by itself (app-core); until it answers, say so instead of
// showing the connect card for a moment
try { ctx.reconnecting = Boolean(localStorage.getItem("mirai.wallet")); } catch {}
if (ctx.reconnecting) setTimeout(() => { ctx.reconnecting = false; if (!wallet.connected) render(true); }, 2600);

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

// ── chrome: rail, bottom bar, drawer
const rail = $("#rail");
rail.insertAdjacentHTML("beforeend", SECTIONS.map(([k, t, , sep]) => `${sep ? '<span class="rail-sep"></span>' : ""}<a class="ri" href="#${k}" data-s="${k}" data-tip="${t}" aria-label="${t}">${NI(k)}</a>`).join("")
  + `<span class="rail-sp"></span><a class="ri" href="/" data-tip="Home page" aria-label="Home page">${NI("home")}</a><a class="ri" href="/devlog" data-tip="Dev log" aria-label="Dev log">${NI("log")}</a>`);
$("#addFunds").innerHTML = I("plus") + "<span>Add funds</span>";
$("#sIc").innerHTML = I("search");
$("#panelClose").innerHTML = I("close");
if (!/Mac|iPhone|iPad/.test(navigator.platform)) $("#sKbd").textContent = "Ctrl";
$("#tabbar").innerHTML = TABS.map((k) => `<a class="tb-a" href="#${k}" data-s="${k}">${NI(k)}<span>${meta(k)[1]}</span></a>`).join("")
  + `<button class="tb-a" type="button" id="tbAi" aria-controls="ai"><span class="ni">${MIRAI("mirai")}</span><span>Ask Mirai</span></button><button class="tb-a" type="button" id="more" aria-controls="drawer" aria-expanded="false">${NI("more")}<span>More</span></button>`;
$("#drGrid").innerHTML = SECTIONS.map(([k, t]) => `<a href="#${k}" data-s="${k}">${NI(k)}<span>${t}</span></a>`).join("");
$("#drFoot").innerHTML = `<a href="/">${I("home")}Home page</a><a href="/devlog">${I("log")}Dev log</a>`;

// rail tooltip that glides between icons
const tip = $("#tip");
let tipOn = false;
$$(".ri", rail).forEach((a) => a.addEventListener("pointerenter", () => {
  if (!FINE || !gsap) return;
  const m = meta(a.dataset.s);
  tip.innerHTML = `${esc(a.dataset.tip)}${m ? `<small>${esc(m[2].split(",")[0].split(":")[0])}</small>` : ""}`;
  const y = a.offsetTop + a.offsetHeight / 2 - 13;
  if (!tipOn || RM) gsap.set(tip, { y, x: RM ? 0 : -6 });
  gsap.to(tip, { y, x: 0, autoAlpha: 1, duration: RM ? 0 : .35, ease: "power3.out" });
  tipOn = true;
}));
rail.addEventListener("pointerleave", () => { tipOn = false; if (gsap) gsap.to(tip, { autoAlpha: 0, x: -4, duration: RM ? 0 : .2 }); });
function moveInd(k, instant) {
  const a = $(`.ri[data-s="${k}"]`, rail), ind = $("#rind");
  if (!a || !a.offsetHeight) return;
  const y = a.offsetTop + (a.offsetHeight - 20) / 2;
  if (!gsap) { ind.style.transform = `translateY(${y}px)`; ind.style.opacity = 1; return; }
  gsap.to(ind, { y, opacity: 1, duration: instant || RM ? 0 : .6, ease: "expo.out" });
}

// phone drawer
function openDrawer() {
  const d = $("#drawer"); if (!d.hidden) return;
  d.hidden = false; $("#more").setAttribute("aria-expanded", "true");
  setTimeout(() => $(".dr-sheet")?.focus({ preventScroll: true }), 30);
  if (RM) return;
  gsap.fromTo("#drScrim", { opacity: 0 }, { opacity: 1, duration: .35 });
  gsap.fromTo(".dr-sheet", { yPercent: 100 }, { yPercent: 0, duration: .6, ease: "expo.out" });
  gsap.from("#drGrid a", { opacity: 0, y: 12, duration: .45, stagger: .022, ease: "power2.out", delay: .1 });
}
function closeDrawer() {
  const d = $("#drawer"); if (d.hidden) return;
  $("#more").setAttribute("aria-expanded", "false");
  if (RM) { d.hidden = true; return; }
  gsap.to("#drScrim", { opacity: 0, duration: .25 });
  gsap.to(".dr-sheet", { yPercent: 100, duration: .35, ease: "power2.in", onComplete: () => (d.hidden = true) });
}
$("#more").addEventListener("click", openDrawer);
$("#drScrim").addEventListener("click", closeDrawer);
$("#drGrid").addEventListener("click", (e) => { if (e.target.closest("a")) setTimeout(closeDrawer, 10); });

// ── Ask Mirai
const ask = initAsk(ctx);
ctx.ask = (q) => ask.ask(q);
$("#tbAi").addEventListener("click", () => { closeDrawer(); ask.open(); });
$("#tabbar").addEventListener("click", (e) => { if (e.target.closest("a") && ask.isOpen && ask.mode() === "sheet") ask.close(); });
document.addEventListener("click", (e) => { const b = e.target.closest("[data-ask]"); if (b) { e.preventDefault(); ask.ask(b.dataset.ask); } });

// ── chain status: the live block from the status feed
function chainPill(s) {
  const dot = $("#chainDot");
  dot.classList.toggle("on", Boolean(s));
  $("#chainName").textContent = S.chainName || "Robinhood Chain";
  $("#chainBlock").textContent = s ? `block ${fmt.num(s.block)}` : s === undefined ? "reading…" : "offline";
  $("#chain").title = s ? `${S.chainName}, chain ${s.chainId}, latest block ${s.block}` : s === undefined ? "Reading the chain…" : "The chain can't be read right now";
  livePulse($("#chain"));
}
chainPill(M.status || undefined);
document.addEventListener("mirai:status", (e) => chainPill(e.detail));

// ── the wallet's public profile (server/names.mjs): a name and a picture (a MIRAI cat or the owner's own image), set
// with one free signature; a wallet with no profile shows the MIRAI cat its address picks
const profiles = new Map();
const autoPic = (a) => `/img/avatars/mira-${String((parseInt(a.toLowerCase().slice(2, 10), 16) % 12) + 1).padStart(2, "0")}.png`;
const small = (u) => (/^\/img\/avatars\/mira-\d\d\.png$/.test(u) ? u.replace(/\.png$/, "-128.png") : u);
const picImg = (u, size, cls = "pic") => `<img class="${cls}" src="${esc(small(u))}" alt="" width="${size}" height="${size}">`;
function profileFor(addr) {
  const a = addr.toLowerCase();
  if (!profiles.has(a)) profiles.set(a, M.api(`/api/names?address=${a}`).catch(() => ({ name: null, picture: autoPic(a), pictureKind: "auto" })));
  return profiles.get(a);
}
ctx.openProfile = () => editProfile();

function walletBox(flash = false) {
  const box = $("#walletBox");
  if (!wallet.connected) {
    ctx.me = null;
    box.innerHTML = `<button class="btn btn-p mag" type="button" id="connect">${I("wallet")}Connect wallet</button>`;
    $("#connect").onclick = () => wallet.connect().catch(() => {});
    magnets(box);
    paintReadout();
    return;
  }
  const addr = wallet.address, sh = fmt.short(addr);
  ctx.me = { name: null, picture: autoPic(addr) };
  box.innerHTML = `<button class="wsel" type="button" id="wchip" aria-haspopup="menu" aria-expanded="false" aria-controls="wmenu" aria-label="Wallet ${esc(sh)}"><span class="flash"></span><span id="wPic">${picImg(autoPic(addr), 24)}</span><span class="wn mono" id="wName">${esc(sh)}</span><span class="wa" id="wAddr" hidden>${esc(sh)}</span>${I("down", "chev")}</button>
    <div class="wmenu" id="wmenu" role="menu" hidden><div class="wm-h"><b id="wmName">${esc(sh)}</b><span class="mono">${esc(sh)}</span><span>${esc(wallet.name || "Wallet")} · ${esc(S.chainName)}</span></div>
    <button type="button" role="menuitem" id="nameBtn">${I("tag")}Name and picture</button><button type="button" role="menuitem" data-copy="${esc(addr)}">${I("copy")}Copy address</button><a hidden></a><button type="button" role="menuitem" id="disc">${I("out")}Disconnect</button></div>`;
  const chip = $("#wchip"), menu = $("#wmenu");
  const setMenu = (open) => { menu.hidden = !open; chip.setAttribute("aria-expanded", String(open)); if (open && !RM) gsap.fromTo(menu, { opacity: 0, y: -4 }, { opacity: 1, y: 0, duration: .25, ease: "power2.out" }); if (open) setTimeout(() => $("#nameBtn")?.focus({ preventScroll: true }), 20); };
  chip.onclick = (e) => { e.stopPropagation(); setMenu(menu.hidden); };
  menu.addEventListener("click", (e) => { if (e.target.closest("button")) setMenu(false); });
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { setMenu(false); chip.focus(); } });
  $("#disc").onclick = () => wallet.disconnect();
  $("#nameBtn").onclick = () => editProfile();
  profileFor(addr).then((p) => {
    if (wallet.address !== addr || !p) return;
    ctx.me = { name: p.name || null, picture: p.picture || autoPic(addr) };
    $("#wPic").innerHTML = picImg(ctx.me.picture, 24);
    if (p.name) {
      $("#wName").textContent = p.name; $("#wName").classList.remove("mono"); $("#wAddr").hidden = false; $("#wmName").textContent = p.name;
      chip.setAttribute("aria-label", `Wallet ${p.name}, ${sh}`);
    }
    $$("#main [data-wname]").forEach((el) => (el.textContent = p.name || (el.tagName === "SMALL" ? "This wallet" : sh)));
    $$("#main [data-waddr]").forEach((el) => (el.textContent = p.name ? sh : "no name yet"));
    $$("#main .wrow .pic, #main .addr .pic").forEach((el) => (el.src = small(ctx.me.picture)));
    $$("#main [data-name-open]").forEach((el) => (el.textContent = p.name ? "Edit profile" : "Name this wallet"));
    if (flash && !RM) gsap.fromTo("#wchip .flash", { opacity: 1, scale: 1 }, { opacity: 0, scale: 1.1, duration: 1.3, ease: "power2.out", delay: .2 });
  });
  paintReadout();
}
document.addEventListener("click", (e) => {
  const m = $("#wmenu"); if (m && !m.hidden && !e.target.closest("#walletBox")) { m.hidden = true; $("#wchip")?.setAttribute("aria-expanded", "false"); }
  if (e.target.closest("[data-name-open]")) { e.preventDefault(); editProfile(); }
  if (e.target.closest("[data-connect]")) wallet.connect().catch(() => {});
});

// ── ETH and USDG in the top bar, from the wallet's real balances
let roShown = false;
function paintReadout() {
  const on = wallet.connected;
  $("#readout").hidden = !on; $("#addFunds").hidden = !on;
  if (!on) { roShown = false; return; }
  const b = ctx.bal;
  const e = $("#roEth"), u = $("#roUsdg");
  if (!b) { e.textContent = "—"; u.textContent = "—"; return; }
  const ev = Number(g.ethers.formatEther(b.eth)), uv = Number(b.usdg) / 1e6;
  e.dataset.count = ev; e.dataset.dec = 6; u.dataset.count = uv; u.dataset.dec = 2;
  if (!roShown) { roShown = true; countUp(e, .1); countUp(u, .2); }
  else { e.textContent = nfmt(ev, 6); u.textContent = nfmt(uv, 2); }
}
async function readBalances() {
  if (!wallet.connected) { ctx.bal = null; return; }
  const addr = wallet.address;
  try {
    const [e, u] = await Promise.all([g.reader().getBalance(addr), (await g.usdgToken()).balanceOf(addr)]);
    if (wallet.address === addr) ctx.bal = { eth: BigInt(e), usdg: BigInt(u), at: Date.now() };
  } catch { if (!ctx.bal || Date.now() - ctx.bal.at > 120000) ctx.bal = null; }
}
ctx.readBalances = async () => { await readBalances(); paintReadout(); };

// ── wallet profile, in concept A's modal: name, the 12 MIRAI cats or your own picture, one free signature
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
const RULE = "3 to 20 letters, numbers, dot, dash or underscore.";
const catUrl = (n) => `/img/avatars/mira-${String(n).padStart(2, "0")}.png`;
const CATS = Array.from({ length: 12 }, (_, i) => i + 1);
const DONE_SVG = `<svg class="ok" viewBox="0 0 80 80" aria-hidden="true"><circle cx="40" cy="40" r="34"/><circle class="c2" cx="40" cy="40" r="34" pathLength="1" stroke-dasharray="1" stroke-dashoffset="1" transform="rotate(-90 40 40)"/><path d="m27 41 9 9 18-20" pathLength="1" stroke-dasharray="1" stroke-dashoffset="1"/></svg>`;
/** The 12 MIRAI cats and the upload tile; st = { kind: "auto"|"default"|"upload", id, blob, url, changed }. */
const gridHTML = (st) => `<div class="pic-grid" id="wPics" role="group" aria-labelledby="wPicsLab">${CATS.map((n) => `<button type="button" data-cat="${n}" aria-pressed="${st.kind === "default" && st.id === n}" title="MIRAI cat ${n}" aria-label="MIRAI cat ${n}">${picImg(catUrl(n), 44, "")}</button>`).join("")}<button type="button" class="pic-up" id="wUp" aria-pressed="${st.kind === "upload"}" title="Upload your own" aria-label="Upload your own picture">${st.kind === "upload" && st.url ? `<img src="${esc(st.url)}" alt="">` : I("upload")}</button></div>
  <input type="file" id="wFile" accept="image/png,image/jpeg,image/webp" hidden>`;
const selWords = (st, auto) => `Selected: <b>${st.kind === "default" ? `MIRAI cat ${st.id}` : st.kind === "upload" ? "your own picture" : esc(auto)}</b>`;
function bindGrid(root, st, after) {
  const press = (el) => root.querySelectorAll("#wPics button").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
  root.querySelectorAll("[data-cat]").forEach((b) => (b.onclick = () => { const n = Number(b.dataset.cat); Object.assign(st, { kind: "default", id: n, blob: null, url: catUrl(n), changed: true }); press(b); after(); }));
  $("#wUp", root).onclick = () => $("#wFile", root).click();
  $("#wFile", root).onchange = async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try {
      const blob = await squarePic(f);
      Object.assign(st, { kind: "upload", id: 0, blob, url: URL.createObjectURL(blob), changed: true });
      const up = $("#wUp", root); up.innerHTML = `<img src="${esc(st.url)}" alt="">`; press(up);
      after(`Your picture, ${Math.round(blob.size / 1024)} KB.`);
    } catch (er) { after(er.message, true); }
  };
}
/** The ring-and-check "Saved" screen over a modal, then the modal goes. */
async function doneScreen(m, title, line) {
  const box = m.querySelector(".modal-box"), d = $("#wDone", m);
  $("#wDoneT", m).textContent = title; $("#wDoneP", m).innerHTML = line;
  d.hidden = false;
  if (!RM) {
    gsap.from(d, { opacity: 0, duration: .3 });
    gsap.fromTo($(".ok .c2", d), { attr: { "stroke-dashoffset": 1 } }, { attr: { "stroke-dashoffset": 0 }, duration: .7, ease: "power2.inOut" });
    gsap.fromTo($(".ok path", d), { attr: { "stroke-dashoffset": 1 } }, { attr: { "stroke-dashoffset": 0 }, duration: .45, ease: "power2.out", delay: .5 });
    gsap.from($$("h3, p", d), { opacity: 0, y: 6, duration: .45, stagger: .07, delay: .35 });
  } else $$(".ok .c2, .ok path", d).forEach((e) => e.setAttribute("stroke-dashoffset", 0));
  await new Promise((r) => setTimeout(r, RM ? 900 : 1500));
  if (!RM && m.isConnected) await new Promise((r) => gsap.to(box, { opacity: 0, scale: .96, y: 8, duration: .3, ease: "power2.in", onComplete: r }));
  m.remove();
}
/** picture = "default:N", "upload:<sha256 of the image bytes>" (with the image as a data URL) or "" (the auto cat). */
async function pictureField(st, curUrl) {
  if (st.kind === "default" && st.id) return { picture: `default:${st.id}` };
  if (st.kind !== "upload") return { picture: "" };
  const blob = st.blob || (await fetch(curUrl).then((r) => (r.ok ? r.blob() : null)));   // keep the current own picture
  if (!blob) throw new Error("Couldn't read the current picture; pick it again.");
  return { picture: `upload:${hex(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))}`, image: await toDataUrl(blob) };
}

async function editProfile() {
  if (!wallet.connected) { wallet.connect().catch(() => {}); return; }
  if ($(".modal .a-modal")) return;
  const addr = wallet.address, cur = (await profileFor(addr)) || {};
  const curName = cur.name || "", curDefault = cur.pictureKind === "default" ? Number(/mira-(\d\d)/.exec(cur.picture || "")?.[1]) : 0;
  const st = { kind: cur.pictureKind || "auto", id: curDefault, blob: null, url: cur.picture || autoPic(addr), changed: false };
  const sh = fmt.short(addr);
  const m = M.modal(`<div class="m-h"><span class="m-badge">${HELM("tag")}</span><h2 id="pfTitle">Your wallet profile</h2><button class="ib" type="button" id="wX" aria-label="Close">${I("close")}</button></div>
    <div class="m-b">
      <p class="m-lead">A public name and picture for ${esc(sh)}, shown in the MIRAI app instead of the address.</p>
      <div class="m-prev"><span class="lab">Preview</span><span class="wsel"><span id="pvPic">${picImg(st.url, 24)}</span><span class="wn" id="pvName">${esc(curName || sh)}</span><span class="wa" id="pvAddr"${curName ? "" : " hidden"}>${esc(sh)}</span></span></div>
      <div class="m-field"><label class="lab" for="wName">Wallet name <span class="muted">(optional)</span></label><input class="m-in" id="wName" maxlength="20" autocomplete="off" spellcheck="false" value="${esc(curName)}" placeholder="e.g. mira.builder" aria-describedby="wHint"></div>
      <p class="m-rules" id="wHint">${I("check")}<span>${RULE}</span></p>
      <div class="m-field"><span class="lab" id="wPicsLab">Picture</span>${gridHTML(st)}</div>
      <p class="m-sel" id="wSel" aria-live="polite">${selWords(st, "the cat your address picks")}</p>
      <p class="m-note" id="wPicHint">Pick a MIRAI cat or upload your own picture (PNG, JPEG or WebP; it is cropped to a square). With none picked, your address picks a cat.</p>
      <p class="m-note">Free: one signature in your wallet, no gas, no funds move. Names that could pass for MIRAI, its team or an address are reserved.</p>
      <p class="m-err" id="wErr" aria-live="polite"></p>
    </div>
    <div class="m-f">${curName || cur.pictureKind === "default" || cur.pictureKind === "upload" ? `<button class="btn ghost" type="button" id="wClear">Remove profile</button><span class="m-sp"></span>` : ""}<button class="btn" type="button" id="wCancel">Cancel</button><button class="btn btn-p mag" type="button" id="wSave" disabled>Sign and save</button></div>
    <div class="m-done" id="wDone" hidden>${DONE_SVG}<h3 id="wDoneT">Saved</h3><p id="wDoneP"></p></div>`);
  const box = m.querySelector(".modal-box");
  box.classList.add("a-modal"); box.setAttribute("aria-labelledby", "pfTitle");
  const root = m, close = () => m.remove();
  const inp = $("#wName", root), hint = $("#wHint", root), save = $("#wSave", root), picHint = $("#wPicHint", root), err = $("#wErr", root);
  let nameOk = true, seq = 0, timer = null, busy = false;
  const say = (text, bad = false) => { $("span", hint).textContent = text; hint.classList.toggle("bad", bad); inp.classList.toggle("bad", bad); };
  const ready = () => { save.disabled = busy || !(nameOk && (st.changed || inp.value.trim() !== curName)); };
  const preview = () => { $("#pvPic", root).innerHTML = picImg(st.url, 24); $("#pvName", root).textContent = inp.value.trim() || sh; $("#pvAddr", root).hidden = !inp.value.trim(); $("#wSel", root).innerHTML = selWords(st, "the cat your address picks"); if (!RM) gsap.fromTo($("#pvName", root), { opacity: .4 }, { opacity: 1, duration: .25 }); };
  inp.oninput = () => {
    const v = inp.value.trim(); clearTimeout(timer); preview(); err.textContent = "";
    if (!v || v === curName) { nameOk = true; say(RULE); return ready(); }
    if (!/^[A-Za-z0-9._-]{3,20}$/.test(v)) { nameOk = false; say(RULE, true); return ready(); }
    nameOk = false; say("Checking the name…"); ready(); const my = ++seq;
    timer = setTimeout(async () => {
      const j = await M.api(`/api/names?name=${encodeURIComponent(v)}`).catch(() => null);
      if (my !== seq) return;
      if (!j) { say("Can't check the name right now.", true); return; }
      nameOk = !!j.ok; say(j.ok ? `${v} is free.` : (j.reason || "That name can't be used.").replace(/^./, (c) => c.toUpperCase()) + ".", !j.ok); ready();
    }, 350);
  };
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && !save.disabled) save.click(); });
  bindGrid(root, st, (msg, bad) => { if (msg) picHint.textContent = msg; if (!bad) { preview(); ready(); } });
  const sign = async (name, clear = false) => {
    busy = true; save.disabled = true; err.textContent = "";
    const was = save.innerHTML; save.innerHTML = `<span class="spin"></span>Waiting for your signature`;
    try {
      const { picture, image } = clear ? { picture: "" } : await pictureField(st, cur.picture);
      const issuedAt = Math.floor(Date.now() / 1000);
      const { message } = await M.api(`/api/names/message?${new URLSearchParams({ address: addr, name, picture, issuedAt: String(issuedAt) })}`);
      const signature = await (await g.connect()).signMessage(message);
      const r = await fetch("/api/names", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: addr, name, picture, ...(image ? { image } : {}), issuedAt, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `It failed (${r.status}).`);
      profiles.set(addr.toLowerCase(), Promise.resolve(j));
      walletBox(true);
      await doneScreen(m, clear ? "Removed" : "Saved", clear ? "This wallet shows its address again." : `This wallet is now <b>${esc(j.name || name || sh)}</b>.`);
      M.toast(clear ? "Profile removed." : "Profile saved.");
    } catch (e) { const w = await g.why(e); err.textContent = w.text; save.innerHTML = was; busy = false; ready(); }
  };
  save.onclick = () => { if (!save.disabled) sign(inp.value.trim()); };
  $("#wClear", root)?.addEventListener("click", () => { if (!busy) sign("", true); });
  $("#wCancel", root).onclick = () => { if (!busy) close(); };
  $("#wX", root).onclick = () => { if (!busy) close(); };
  m.addEventListener("click", (e) => { if (e.target === m && !busy) close(); });
  magnets(box);
  setTimeout(() => { inp.focus(); inp.select(); }, RM ? 0 : 100);
}

// ── an agent's picture (server/names.mjs): its owner picks a MIRAI cat or uploads one, with one free signature
M.picV ||= {};
/** Every image of agent #id on the page shows the new picture (the cache is busted with ?v=). */
function bumpAgentPicture(id) {
  const v = (M.picV[id] = Date.now());
  $$(`img[data-agent-img="${id}"]`).forEach((im) => (im.src = `/api/agent-picture/${id}?v=${v}`));
}
async function editAgentPicture(id) {
  id = Number(id);
  if (!Number.isSafeInteger(id) || id < 0) return;
  if (!wallet.connected) { wallet.connect().catch(() => {}); return; }
  if ($(".modal .a-modal")) return;
  const addr = wallet.address;
  let info = null;
  try { info = await M.api(`/api/agent-picture/${id}/info`); } catch {}
  if (info?.owner && !g.same(info.owner, addr)) { M.toast(`Only agent #${id}'s owner can change its picture.`); return; }
  const a = ctx.agents.find((x) => x.id === id) || {};
  const name = a.name || desk.label({ id, ...a });
  const kind = info?.pictureKind || "auto", curDefault = kind === "default" ? Number(/mira-(\d\d)/.exec(info?.picture || "")?.[1]) : 0;
  const curUrl = `/api/agent-picture/${id}${M.picV[id] ? `?v=${M.picV[id]}` : ""}`;
  const st = { kind, id: curDefault, blob: null, url: kind === "upload" ? curUrl : info?.picture || curUrl, changed: false };
  const m = M.modal(`<div class="m-h"><span class="m-badge">${HELM("agents")}</span><h2 id="apTitle">Agent #${id}'s picture</h2><button class="ib" type="button" id="wX" aria-label="Close">${I("close")}</button></div>
    <div class="m-b">
      <p class="m-lead">The picture the MIRAI app shows for ${esc(name)} on its card, in lists and on its record. Anyone can see it.</p>
      <div class="m-prev"><span class="pv-big"><img id="pvPic" src="${esc(st.url)}" alt="" width="48" height="48"><span><b>${esc(name)}</b><span>#${id}</span></span></span><span class="lab">Preview</span></div>
      <div class="m-field"><span class="lab" id="wPicsLab">Picture</span>${gridHTML(st)}</div>
      <p class="m-sel" id="wSel" aria-live="polite">${selWords(st, "the cat its id picks")}</p>
      <p class="m-note" id="wPicHint">Pick a MIRAI cat or upload your own picture (PNG, JPEG or WebP; it is cropped to a square). With none picked, the agent's id picks a cat.</p>
      <p class="m-note">Free: one signature from the agent's owner, no gas, no funds move.</p>
      <p class="m-err" id="wErr" aria-live="polite"></p>
    </div>
    <div class="m-f">${kind === "default" || kind === "upload" ? `<button class="btn ghost" type="button" id="wClear">Back to its own cat</button><span class="m-sp"></span>` : ""}<button class="btn" type="button" id="wCancel">Cancel</button><button class="btn btn-p mag" type="button" id="wSave" disabled>Sign and save</button></div>
    <div class="m-done" id="wDone" hidden>${DONE_SVG}<h3 id="wDoneT">Saved</h3><p id="wDoneP"></p></div>`);
  const box = m.querySelector(".modal-box");
  box.classList.add("a-modal"); box.setAttribute("aria-labelledby", "apTitle");
  const save = $("#wSave", m), err = $("#wErr", m), picHint = $("#wPicHint", m);
  let busy = false;
  const close = () => m.remove();
  const ready = () => { save.disabled = busy || !st.changed; };
  bindGrid(m, st, (msg, bad) => {
    if (msg) picHint.textContent = msg;
    if (bad) return;
    $("#pvPic", m).src = st.url; $("#wSel", m).innerHTML = selWords(st, "the cat its id picks"); err.textContent = "";
    if (!RM) gsap.fromTo($("#pvPic", m), { scale: .85, opacity: .5 }, { scale: 1, opacity: 1, duration: .4, ease: "back.out(2)" });
    ready();
  });
  const sign = async (clear = false) => {
    busy = true; save.disabled = true; err.textContent = "";
    const was = save.innerHTML; save.innerHTML = `<span class="spin"></span>Waiting for your signature`;
    try {
      const { picture, image } = clear ? { picture: "" } : await pictureField(st, curUrl);
      const issuedAt = Math.floor(Date.now() / 1000);
      const { message } = await M.api(`/api/agent-picture/message?${new URLSearchParams({ agent: String(id), address: addr, picture, issuedAt: String(issuedAt) })}`);
      const signature = await (await g.connect()).signMessage(message);
      const r = await fetch("/api/agent-picture", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: id, address: addr, picture, ...(image ? { image } : {}), issuedAt, signature }) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 403) throw new Error(j.error || `Only agent #${id}'s owner can change its picture.`);
      if (!r.ok) throw new Error(j.error || `It failed (${r.status}).`);
      bumpAgentPicture(id);
      await doneScreen(m, "Saved", clear ? `Agent #${id} shows its own MIRAI cat again.` : `Agent #${id} has its new picture.`);
      M.toast("Picture saved.");
    } catch (e) { const w = await g.why(e); err.textContent = w.text; save.innerHTML = was; busy = false; ready(); }
  };
  save.onclick = () => { if (!save.disabled) sign(); };
  $("#wClear", m)?.addEventListener("click", () => { if (!busy) sign(true); });
  $("#wCancel", m).onclick = () => { if (!busy) close(); };
  $("#wX", m).onclick = () => { if (!busy) close(); };
  m.addEventListener("click", (e) => { if (e.target === m && !busy) close(); });
  magnets(box);
  setTimeout(() => ($(`#wPics [aria-pressed="true"]`, m) || $("#wPics button", m))?.focus(), RM ? 0 : 100);
}
ctx.changePicture = editAgentPicture;
document.addEventListener("click", (e) => { const b = e.target.closest("[data-agent-pic]"); if (b) { e.preventDefault(); editAgentPicture(b.dataset.agentPic); } });

// ── panel (an agent record, a work request…) opens beside the section, not on a new page
function openPanel(title, html) {
  const p = $("#panel"), was = p.hidden;
  $("#panelTitle").textContent = title; $("#panelBody").innerHTML = html; p.hidden = false; document.body.classList.add("panel-open");
  if (was && !RM) gsap.fromTo(p, { xPercent: 100 }, { xPercent: 0, duration: .5, ease: "expo.out" });
  return $("#panelBody");
}
function closePanel() { $("#panel").hidden = true; document.body.classList.remove("panel-open"); }
$("#panelClose").onclick = () => { closePanel(); const r = route(); if (r.sec === "agents" || r.sec === "work") history.pushState(null, "", "#" + r.sec); };

// ── search: sections, or hand the question to Mirai
const sIn = $("#sIn"), sRes = $("#sRes");
let sAct = 0, sItems = [];
function sRender() {
  const raw = sIn.value.trim(), q = raw.toLowerCase();
  const hits = SECTIONS.filter(([k, t, d]) => !q || t.toLowerCase().includes(q) || d.toLowerCase().includes(q)).slice(0, 6);
  sItems = hits.map(([k, t]) => ({ k, html: `${I(k)}<span>${esc(t)}</span><small>Go to</small>` }));
  if (q) sItems.push({ ask: raw, html: `${MIRAI("ic")}<span>Ask Mirai: “${esc(raw)}”</span>` });
  sAct = Math.max(0, Math.min(sAct, sItems.length - 1));
  sRes.innerHTML = sItems.map((it, i) => `<button type="button" role="option" id="sOpt${i}" aria-selected="${i === sAct}" data-i="${i}" class="${i === sAct ? "act" : ""}">${it.html}</button>`).join("");
  sIn.setAttribute("aria-activedescendant", sItems.length ? `sOpt${sAct}` : "");
}
function sOpen() { sRender(); sIn.setAttribute("aria-expanded", "true"); if (gsap) gsap.to(sRes, { autoAlpha: 1, y: 0, duration: RM ? 0 : .25, ease: "power2.out", startAt: { y: -4 } }); else sRes.style.cssText = "opacity:1;visibility:visible"; }
function sClose() { sIn.setAttribute("aria-expanded", "false"); if (gsap) gsap.to(sRes, { autoAlpha: 0, duration: RM ? 0 : .15 }); else sRes.style.cssText = ""; }
function sGo(i) {
  const it = sItems[i]; if (!it) return;
  sIn.value = ""; sClose(); sIn.blur();
  if (it.k) location.hash = it.k; else ask.ask(it.ask);
}
sIn.addEventListener("focus", sOpen);
sIn.addEventListener("input", () => { sAct = 0; sRender(); });
sIn.addEventListener("blur", () => setTimeout(sClose, 120));
sIn.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); sAct = (sAct + 1) % sItems.length; sRender(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); sAct = (sAct - 1 + sItems.length) % sItems.length; sRender(); }
  else if (e.key === "Enter") { e.preventDefault(); sGo(sAct); }
  else if (e.key === "Escape") { sIn.blur(); }
});
sRes.addEventListener("mousedown", (e) => { const b = e.target.closest("[data-i]"); if (b) { e.preventDefault(); sGo(+b.dataset.i); } });

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); if (isPhone()) ask.open(); else sIn.focus(); return; }
  if (e.key !== "Escape" || $(".modal")) return;
  const m = $("#wmenu");
  if (m && !m.hidden) { m.hidden = true; $("#wchip")?.setAttribute("aria-expanded", "false"); return; }
  if (!$("#drawer").hidden) return closeDrawer();
  if (!$("#panel").hidden) return $("#panelClose").click();
  if (ask.isOpen && ask.mode() !== "dock") ask.close();
});

// ── routing
function route() {
  const parts = location.hash.replace(/^#/, "").split("/").filter(Boolean);
  const sec = meta(parts[0]) ? parts[0] : "overview";
  return { sec, parts: parts.slice(1) };
}
let current = "", curSec = "", token = 0, first = true;
async function render(force = false) {
  const { sec, parts } = route();
  const m = meta(sec);
  $$("[data-s]").forEach((a) => { const on = a.dataset.s === sec; a.classList.toggle("on", on); on ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"); });
  moveInd(sec, first);
  document.title = `${m[1]} · MIRAI app`;
  ask.context(sec, m[1]);
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id && !["agents"].includes(sec)) ctx.agent = Number(id);
  if (!["agents", "work"].includes(sec)) closePanel();
  const key = location.hash;
  if (key === current && !force) return;
  current = key;
  const main = $("#main"), view = $("#view");
  const nav = sec !== curSec, wasFirst = first;
  first = false;
  const my = ++token;
  if (nav && curSec) await fall([$("#phead"), ...main.children]);
  if (my !== token) return;
  curSec = sec;
  if (nav) {
    $("#title").textContent = m[1]; $("#subtitle").textContent = m[2];
    $("#pheadR").innerHTML = sec === "overview" ? `<a class="btn" href="#start">${I("start")}New agent</a>` : "";
    if (!wasFirst) { $("#page").scrollTop = 0; scrollTo({ top: 0 }); }
  }
  const anim = nav;
  if (nav && !wasFirst) main.innerHTML = "";
  // on arrival the cards rise in: what the section paints at once, then whatever replaces it once its reads are in
  const risen = new WeakSet();
  const riseNew = (d) => { if (my !== token) return; const els = [...main.children].filter((el) => !risen.has(el)); els.forEach((el) => risen.add(el)); rise(els, d); };
  try {
    let p;
    if (sec === "overview") p = import("/js/app-overview.js").then((x) => x.render(main, ctx, { anim }));
    else if (sec === "repay") p = repay(main);
    else if (sec === "payments") p = payments(main, parts);
    else if (sec === "settings") p = settings(main, parts);
    else if (sec === "borrow" || sec === "lend") p = import("/js/app-money.js").then((x) => x[sec](main, ctx, parts));
    else p = import(`/js/app-${sec}.js`).then((x) => x.render(main, ctx, parts));
    if (anim) {
      rise([$("#phead")], wasFirst ? .15 : .02);
      requestAnimationFrame(() => riseNew(wasFirst ? .2 : .05));
    }
    await p;
    if (anim) riseNew(.02);
    magnets(main);
  } catch (e) { console.warn(e); main.innerHTML = `<div class="empty"><b>This section couldn't load</b>Reload the page and try again.</div>`; }
}
addEventListener("hashchange", () => { closeDrawer(); render(); });
addEventListener("resize", () => moveInd(curSec || route().sec, true));

// ── data
let loading = null;
async function load(force) {
  if (loading) return loading;
  const sig = () => ctx.agents.map((a) => `${a.id}:${a.line}:${a.available}`).join(), was = sig();
  loading = (async () => {
    let money = null;
    if (wallet.connected) {
      money = readBalances().then(() => "in");
      await desk.loadAgents(ctx);
      // balances come through the wallet's own connection, which can be slow: the agents show without waiting for it
      if ((await Promise.race([money, new Promise((r) => setTimeout(r, 400))])) === "in") money = null;
    } else { ctx.agents = []; ctx.loaded = false; ctx.bal = null; }
    paintReadout();
    ask.refresh();
    const free = () => !$(".modal") && !(document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && document.activeElement.closest("#main"));
    if (force || free()) {
      const { sec } = route();
      if (force || ["overview", "repay"].includes(sec) || (sec === "borrow" && sig() !== was)) await render(true); // Borrow has a form: redrawn only when a line changed
    }
    money?.then(() => { paintReadout(); if (route().sec === "overview" && free()) render(true); });
  })().finally(() => { loading = null; });
  return loading;
}
document.addEventListener("mirai:wallet", () => { walletBox(); ctx.loaded = false; ctx.records = {}; ctx.bal = null; roShown = false; load(true); });
setInterval(() => load(false), 20000);

// ── sections built here from the shared modules
const U = desk.U;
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
  main.innerHTML = `<div class="tabs app-subtabs" role="tablist">${SET_TABS.map(([k, t]) => `<a href="#settings/${k}${id && k !== "lease" ? "/" + id : ""}" role="tab" aria-selected="${k === sub}" ${k === sub ? 'aria-current="page"' : ""}>${t}</a>`).join("")}</div><div id="setBox" class="sec"></div>`;
  const m = await import(SET_TABS.find(([k]) => k === sub)[2]);
  await m.render($("#setBox"), ctx);
}

// ── first paint
walletBox();
if (!RM) {
  gsap.from(".ri, .rail-logo, .rail-sep", { opacity: 0, x: -8, duration: .7, stagger: .025, ease: "power3.out", delay: .05 });
  gsap.from(".top > *", { opacity: 0, y: -6, duration: .7, stagger: .03, ease: "power3.out", delay: .05, clearProps: "opacity,transform" });
  gsap.from(".tabbar", { opacity: 0, y: 16, duration: .8, ease: "expo.out", delay: .2, clearProps: "opacity,transform" });
}
render(true);
load(true);
document.fonts?.ready.then(() => moveInd(curSec || route().sec, true));
