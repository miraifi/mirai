import { M, fmt, api, copy } from "/js/site.js";
import { avatar, label, sourceName, stockLogo } from "/js/ui.js";
const { $, $$, esc, S, toast, wallet } = M;
const ch = () => import("/js/chain.js");
let mine = [], stocks = [];

$("#gtabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-t]"); if (!b) return;
  $$("#gtabs [data-t]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.t));
  history.replaceState(null, "", "/go" + (b.dataset.t === "agents" ? "" : "#" + b.dataset.t));
});
if (location.hash === "#stocks" || location.hash === "#tools") $(`#gtabs [data-t="${location.hash.slice(1)}"]`)?.click();
const line = `Read ${location.origin}/skill.md and follow it.`;
$("#skill2").textContent = line;
$("#copySkill2").onclick = () => copy(line, "Skill line copied");
$("#checkEx").textContent = `GET ${location.origin}/api/check?agent=<id>`;
$("#connect").onclick = () => wallet.connect().catch(() => {});

function card(a) {
  const loans = (a.open || []).map((l) => `<div class="input-row" style="justify-content:space-between;align-items:center;border-top:1px solid var(--line);padding-top:10px"><span class="mono">#${l.id} · ${fmt.usd(l.principal)} + ${fmt.usd(l.fee)} · due ${fmt.date(l.dueAt)}</span><button class="btn sm primary" type="button" data-act="repay" data-loan="${l.id}" data-agent="${a.id}">Repay</button></div>`).join("");
  return `<article class="acard notch">
    <header><a class="ag" href="/agent/${a.id}">${avatar(a.id, a.name)}<span><b>${esc(label(a))}</b><small>#${a.id} · score ${fmt.num(a.score || 0)}</small></span></a><span class="pill ${a.defaulted ? "down" : a.out > 0 ? "acc" : ""}">${a.defaulted ? "defaulted" : a.out > 0 ? "borrowing" : a.line ? "ready" : "no line"}</span></header>
    <dl class="kv"><dt>Line</dt><dd>${a.line ? fmt.usd(a.line) : "—"}</dd><dt>Free to borrow</dt><dd>${fmt.usd(a.available || 0)}</dd><dt>Backed by</dt><dd>${esc(sourceName[a.source] || "—")}</dd><dt>Loans repaid</dt><dd>${fmt.num(a.repaidN || 0)}</dd></dl>
    ${a.line && !a.defaulted ? `<div class="input-row"><input class="input mono" data-amt="${a.id}" inputmode="decimal" placeholder="amount" style="height:38px"><select class="input" data-term="${a.id}" style="height:38px;width:auto"><option value="7">7 days</option><option value="14" selected>14 days</option><option value="30">30 days</option></select><button class="btn sm" type="button" data-act="borrow" data-agent="${a.id}">Borrow</button></div>` : !a.defaulted ? `<a class="btn sm primary" href="/seats">Get it a first line</a>` : ""}
    ${loans}
    ${a.line && !(a.open || []).length ? `<button class="btn ghost sm" type="button" data-act="leave" data-agent="${a.id}">Close the line</button>` : ""}
  </article>`;
}
async function load() {
  if (!wallet.connected) return;
  $("#who").innerHTML = `<h3>${fmt.short(wallet.address)}</h3><p>Connected with ${esc(wallet.name || "your wallet")} on ${esc(S.chainName)}.</p><a class="btn sm ghost" href="/start">Create another agent</a>`;
  try {
    const r = await api("/api/owned?addr=" + wallet.address);
    mine = r.items;
    const sum = (k) => mine.reduce((x, a) => x + (a[k] || 0), 0);
    const set = (k, v) => ($(`[data-d="${k}"]`).textContent = v);
    set("avail", fmt.usd(sum("available"))); set("lines", fmt.usd(sum("line"))); set("owed", fmt.usd(sum("out")));
    if (S.deployed) { try { const c = await ch(); const b = await c.balances(wallet.address); set("usdg", fmt.usd(c.fromUsd6(b.usdg))); } catch {} } else set("usdg", "—");
    $("#cards").innerHTML = mine.length ? mine.map(card).join("") : `<div class="empty"><b>No agent in this wallet yet</b>Create one on <a class="link" href="/start">Start</a> — it takes about a minute.</div>`;
    $("#stkAgent").value ||= mine[0]?.id || "";
  } catch { $("#cards").innerHTML = `<div class="empty"><b>Couldn't load your agents</b>Trying again shortly.</div>`; }
}
async function loadStocks() {
  try { const d = await api("/api/stocks"); stocks = d.rows; $("#stkToken").innerHTML = stocks.map((r) => `<option value="${esc(r.token)}" data-sym="${esc(r.symbol)}" data-dec="${r.decimals || 18}" data-ltv="${r.ltv}" data-p="${r.price || 0}" ${r.status !== "open" ? "disabled" : ""}>${esc(r.symbol)} · ${esc(r.name)} · lends ${r.ltv}%${r.status !== "open" ? " · on hold" : ""}</option>`).join(""); upd(); } catch {}
}
function upd() {
  const o = $("#stkToken").selectedOptions[0]; const amt = Number($("#stkAmt").value);
  if (!o) return;
  if ($("#stkLogo").dataset.sym !== o.dataset.sym) { $("#stkLogo").dataset.sym = o.dataset.sym; $("#stkLogo").innerHTML = stockLogo(o.dataset.sym, 26); }
  const v = (Number(o.dataset.p) || 0) * (amt || 0), line = Math.min(500, (v * Number(o.dataset.ltv)) / 100);
  $("#stkLine").textContent = amt ? `≈ ${fmt.usd(v)} of tokens → a line of about ${fmt.usd(line)} (at most $500).` : "Line = value × the token's loan-to-value, at most $500.";
}
$("#stkToken").addEventListener("change", upd); $("#stkAmt").addEventListener("input", upd);

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  if (!S.deployed) return toast("Opens when the MIRAI contracts are live");
  b.disabled = true;
  try {
    const c = await ch();
    const id = Number(b.dataset.agent || $("#stkAgent").value);
    if (b.dataset.act === "borrow") { const amt = Number($(`[data-amt="${id}"]`).value), days = Number($(`[data-term="${id}"]`).value); if (!(amt >= 5)) return toast("The smallest loan is $5"); await c.borrow(id, amt, days); }
    if (b.dataset.act === "repay") await c.repay(Number(b.dataset.loan), id);
    if (b.dataset.act === "leave") await c.leave(id);
    if (b.dataset.act === "stockOpen") { if (!$("#notUs").checked) return toast("Confirm the jurisdiction statement first"); if (!S.contracts?.stockVault) return toast("Stock lines open when the stock vault is live"); const o = $("#stkToken").selectedOptions[0]; const amt = Number($("#stkAmt").value); if (!id || !o || !(amt > 0)) return toast("Pick an agent, a token and an amount"); await c.stockOpen(id, o.value, amt, Number(o.dataset.dec)); }
    if (b.dataset.act === "stockClose") { if (!id) return toast("Pick an agent"); await c.stockClose(id); }
    setTimeout(load, 2500);
  } catch {} finally { b.disabled = false; }
});
document.addEventListener("mirai:wallet", load);
loadStocks(); load();
setInterval(load, 20000);
