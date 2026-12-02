// Participate (concept A "One studio"): lend USDG to the pool or back your own agent. The pool figures are read live
// from /api/stats; your position from the chain through your wallet. Every step asks the wallet first: Connect only
// reads your address, Deposit and Withdraw simulate, ask for approval where needed and wait for your signature
// (/js/chain.js). In the studio panel the clearing's camera looks out over the sea, the pool.
import { A } from "/js/studio.js";
import { park } from "/js/studio-park.js";
import { ORBIT } from "/js/studio-orbit.js";
import { wallet } from "/js/site.js";

const { $, $$, S, toast, api } = A;
const fmt = A.M.fmt;
const ch = () => import("/js/chain.js");
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));

park(ORBIT.kite);

async function pool() {
  try {
    const s = await api("/api/stats");
    const t = s.totals || {}, p = s.stats || {};
    A.put($("#pLent"), fmt.usd(t.deposits || 0, 0));
    A.put($("#pOnLoan"), fmt.usd(s.onLoan || 0, 0));
    A.put($("#pOpen"), `${fmt.num(s.openLoans || 0)} open ${s.openLoans === 1 ? "loan" : "loans"}`);
    A.put($("#pLoss"), fmt.usd(t.lenderLoss || 0, 0));
    A.put($("#pDefaults"), s.deployed ? `${fmt.num(t.defaults || 0)} ${t.defaults === 1 ? "default" : "defaults"} so far` : "not live yet");
    A.put($("#inPool"), fmt.usd(Number(p.totalAssets || 0) / 1e6));
    A.put($("#fees"), fmt.usd(t.fees || 0));
    A.put($("#reserve"), fmt.usd(Number(p.reserve || 0) / 1e6));
  } catch {}
}

const kv = (rows) => rows.map(([k, v, off]) => `<dt>${k}</dt><dd${off ? ' class="off"' : ""}>${v}</dd>`).join("");
async function me() {
  const tag = $("#walletTag"), btn = $("#connect");
  if (!wallet.connected) {
    tag.textContent = "not connected"; btn.hidden = false;
    $("#lendKv").innerHTML = kv([["Wallet", "not connected", 1], ["USDG in wallet", "—", 1], ["Your pool shares", "—", 1], ["Worth", "—", 1]]);
    $("#lendHint").textContent = S.deployed ? "Connect a wallet to lend." : "Lending opens when the pool contract is live.";
    return;
  }
  tag.textContent = "connected"; btn.hidden = true;
  $("#lendKv").innerHTML = kv([["Wallet", fmt.short(wallet.address)], ["USDG in wallet", "…"], ["Your pool shares", "…"], ["Worth", "…"]]);
  if (!S.deployed) { $("#lendHint").textContent = "Lending opens when the pool contract is live."; return; }
  try {
    const c = await ch();
    const [b, p] = await Promise.all([c.balances(wallet.address), c.position(wallet.address)]);
    $("#lendKv").innerHTML = kv([["Wallet", fmt.short(wallet.address)], ["USDG in wallet", fmt.usd(c.fromUsd6(b.usdg))], ["Your pool shares", Number(c.ethers.formatUnits(p.shares, 6)).toLocaleString("en-US", { maximumFractionDigits: 4 })], ["Worth", fmt.usd(c.fromUsd6(p.worth))]]);
    $("#lendHint").textContent = "Withdrawals within 7 days of your last deposit cost 0.5%.";
  } catch {}
}
document.addEventListener("mirai:wallet", me);
$("#connect").addEventListener("click", async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try { await wallet.connect(); } catch {} finally { b.disabled = false; me(); }
});

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const act = b.dataset.act;
  if (act === "seatStake" || act === "seatRelease") { if (!S.contracts?.seatVault || !S.ca) return toast(`Opens when $${S.tokenSymbol || "MIRAI"} launches`); }
  if (!S.deployed) return toast("Opens when the pool contract is live");
  const amt = Number($("#lendAmt").value);
  b.disabled = true;
  try {
    const c = await ch();
    if (act === "deposit") { if (!(amt > 0)) return toast("Enter an amount"); await c.deposit(amt); }
    if (act === "withdraw") { if (!(amt > 0)) return toast("Enter an amount"); await c.withdraw(amt); }
    me(); pool();
  } catch {} finally { b.disabled = false; }
});
if (!S.contracts?.seatVault || !S.ca) $("#seatBox").style.opacity = ".7";
else { $("#seatTag").textContent = "open"; }

pool(); me();
setInterval(pool, 30000);
