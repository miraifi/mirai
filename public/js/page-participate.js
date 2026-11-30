import { M, fmt, api } from "/js/site.js";
const { $, $$, S, toast, wallet } = M;
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));
const ch = () => import("/js/chain.js");

async function pool() {
  try {
    const s = await api("/api/stats");
    const t = s.totals || {};
    $("#poolKv").innerHTML = `<dt>Lent in</dt><dd>${fmt.usd(t.deposits || 0, 0)}</dd><dt>On loan now</dt><dd>${fmt.usd(s.onLoan || 0, 0)}</dd><dt>Lender losses</dt><dd>${fmt.usd(t.lenderLoss || 0, 0)}</dd>${s.deployed ? "" : `<dt>Status</dt><dd>not live yet</dd>`}`;
  } catch {}
}
async function me() {
  if (!wallet.connected || !S.deployed) { $("#lendHint").textContent = S.deployed ? "Connect a wallet to lend." : "Lending opens when the pool contract is live."; return; }
  try {
    const c = await ch();
    const [b, p] = await Promise.all([c.balances(wallet.address), c.position(wallet.address)]);
    $("#lendKv").innerHTML = `<dt>Wallet</dt><dd>${fmt.short(wallet.address)}</dd><dt>USDG in wallet</dt><dd>${fmt.usd(c.fromUsd6(b.usdg))}</dd><dt>Your pool shares</dt><dd>${Number(c.ethers.formatUnits(p.shares, 6)).toLocaleString("en-US", { maximumFractionDigits: 4 })}</dd><dt>Worth</dt><dd>${fmt.usd(c.fromUsd6(p.worth))}</dd>`;
    $("#lendHint").textContent = "Withdrawals within 7 days of your last deposit cost 0.5%.";
  } catch {}
}
document.addEventListener("mirai:wallet", me);
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const act = b.dataset.act;
  if (act === "seatStake" || act === "seatRelease") { if (!S.contracts?.seatVault || !S.ca) return toast(`Opens when $${S.tokenSymbol} launches`); }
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
pool(); me();
