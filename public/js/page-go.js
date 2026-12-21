// Go mode: the app for agent owners. The Desk lists the connected wallet's agents with their lines, loans (soonest
// due first, with the grace end of anything overdue), MIRAI Score and floor, and quick actions. The other tabs load
// their own module when opened: Repay on time, Line keys, Income box, Lease, Get a line, Find a job (go-*.js).
// Every figure is read from the chain or MIRAI's free API; nothing is sample data. Amounts are in USDG.
import { M, fmt, api, copy } from "/js/site.js";
import { stockLogo } from "/js/ui.js";
const { $, $$, esc, S, toast, wallet } = M;
const ch = () => import("/js/chain.js");
const V2 = S.v2 || {};

const TABS = ["desk", "repay", "key", "income", "lease", "line", "jobs", "stocks", "tools"];
const MODS = { repay: "/js/go-repay.js", key: "/js/go-key.js", income: "/js/go-income.js", lease: "/js/go-lease.js", line: "/js/go-line.js", jobs: "/js/go-jobs.js" };
const ctx = { agents: [], records: {}, escrow: [], agent: 0, tab: "desk", params: null, go, refresh: () => load(true) };
let stocks = [];

// ── tabs and the address bar: /go, /go#repay/6, /go#lease, /go#stocks …
function parseHash() {
  const [t, a] = location.hash.replace(/^#/, "").split("/");
  return { tab: TABS.includes(t) ? t : "desk", agent: /^\d{1,9}$/.test(a || "") ? Number(a) : 0 };
}
async function go(tab, agent) {
  if (!TABS.includes(tab)) tab = "desk";
  if (agent != null && agent !== 0) ctx.agent = Number(agent);
  ctx.tab = tab;
  $$("#gtabs [data-t]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.t === tab)));
  $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== tab));
  const h = tab === "desk" ? "" : "#" + tab + (MODS[tab] && ctx.agent && !["jobs", "lease"].includes(tab) ? "/" + ctx.agent : "");
  if (location.hash !== h) history.replaceState(null, "", "/go" + h);
  await paint(tab);
}
async function paint(tab) {
  if (tab === "desk") return renderDesk();
  if (!MODS[tab]) return;
  const pane = $(`[data-pane="${tab}"]`);
  try { const mod = await import(MODS[tab]); await mod.render(pane, ctx); }
  catch (e) { console.warn(e); pane.innerHTML = `<div class="empty"><b>This tab couldn't load</b>Reload the page and try again.</div>`; }
}
$("#gtabs").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (b) go(b.dataset.t); });
addEventListener("hashchange", () => { const h = parseHash(); go(h.tab, h.agent); });

const skillLine = `Read ${location.origin}/skill.md and follow it.`;
$("#skill2").textContent = skillLine;
$("#copySkill2").onclick = () => copy(skillLine, "Skill line copied");
$("#checkEx").textContent = `GET ${location.origin}/api/check?agent=<id>`;
$("#connect").onclick = () => wallet.connect().catch(() => {});

// ── the Desk (go-desk.js, shared with the /app shell)
const U = (n) => `${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDG`;
const desk = () => import("/js/go-desk.js");
ctx.link = (tab, id) => (tab === "start" ? "/start" : `/go#${tab}${id != null && id !== "" ? "/" + id : ""}`);
async function renderDesk() { const d = await desk(); d.renderDesk($("#cards"), ctx); }

let loading = null;
async function load(force) {
  if (!wallet.connected) { renderDesk(); return; }
  if (loading) return loading;
  loading = (async () => {
    $("#who").innerHTML = `<h3>${fmt.short(wallet.address)}</h3><p>Connected with ${esc(wallet.name || "your wallet")} on ${esc(S.chainName)}.</p><a class="btn sm ghost" href="/start">Create another agent</a>`;
    const d = await desk();
    await d.loadAgents(ctx);
    if (!ctx.failed) {
      const set = (k, v) => ($(`[data-d="${k}"]`).textContent = v);
      set("avail", U(ctx.totals.available)); set("lines", U(ctx.totals.lines)); set("owed", U(ctx.totals.owed));
      set("usdg", ctx.usdgBal != null ? U(ctx.usdgBal) : "—");
      $("#stkAgent").value ||= ctx.agents[0]?.id || "";
    }
    const busy = document.activeElement && document.activeElement.closest?.("[data-pane]") && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
    if (ctx.tab === "desk" && !busy) await renderDesk();
    else if (force && MODS[ctx.tab]) await paint(ctx.tab);
  })().finally(() => { loading = null; });
  return loading;
}

// ── stocks (unchanged behaviour)
async function loadStocks() {
  try { const d = await api("/api/stocks"); stocks = d.rows; $("#stkToken").innerHTML = stocks.map((r) => `<option value="${esc(r.token)}" data-sym="${esc(r.symbol)}" data-dec="${r.decimals || 18}" data-ltv="${r.ltv}" data-p="${r.price || 0}" ${r.status !== "open" ? "disabled" : ""}>${esc(r.symbol)} · ${esc(r.name)} · lends ${r.ltv}%${r.status !== "open" ? " · on hold" : ""}</option>`).join(""); upd(); } catch {}
}
function upd() {
  const o = $("#stkToken").selectedOptions[0]; const amt = Number($("#stkAmt").value);
  if (!o) return;
  if ($("#stkLogo").dataset.sym !== o.dataset.sym) { $("#stkLogo").dataset.sym = o.dataset.sym; $("#stkLogo").innerHTML = stockLogo(o.dataset.sym, 26); }
  const v = (Number(o.dataset.p) || 0) * (amt || 0), line = Math.min(500, (v * Number(o.dataset.ltv)) / 100);
  $("#stkLine").textContent = amt ? `≈ ${U(v)} of tokens → a line of about ${U(line)} (at most 500 USDG).` : "Line = value × the token's loan-to-value, at most 500 USDG.";
}
$("#stkToken").addEventListener("change", upd); $("#stkAmt").addEventListener("input", upd);

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b || !b.closest("[data-pane='stocks']")) return;
  if (!S.deployed) return toast("Opens when the MIRAI contracts are live");
  b.disabled = true;
  try {
    const id = Number(b.dataset.agent || $("#stkAgent").value);
    if (b.dataset.act === "stockOpen" || b.dataset.act === "stockClose") {
      const c = await ch();
      if (b.dataset.act === "stockOpen") { if (!$("#notUs").checked) return toast("Confirm the jurisdiction statement first"); if (!S.contracts?.stockVault3 && !S.contracts?.stockVault) return toast("Stock lines open when the stock vault is live"); const o = $("#stkToken").selectedOptions[0]; const amt = Number($("#stkAmt").value); if (!id || !o || !(amt > 0)) return toast("Pick an agent, a token and an amount"); await c.stockOpen(id, o.value, amt, Number(o.dataset.dec)); }
      else { if (!id) return toast("Pick an agent"); await c.stockClose(id); }
      setTimeout(load, 2500);
    }
  } catch {} finally { b.disabled = false; }
});
document.addEventListener("mirai:wallet", () => load(true));
loadStocks();
{ const h = parseHash(); if (location.hash === "#stocks" || location.hash === "#tools") h.tab = location.hash.slice(1); go(h.tab, h.agent); }
load();
setInterval(() => load(false), 20000);
