import { M, fmt, api, I } from "/js/site.js";
const { $, $$, esc, S } = M;
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));
$$("[data-chain]").forEach((e) => (e.textContent = S.chainName));

const DEFAULTS = [
  ["minLoan", "$5", "smallest loan"], ["maxLoan", "$500", "largest loan"], ["minTerm / maxTerm", "1 d / 30 d", "loan duration bounds"],
  ["grace", "3 d", "after the due date, before anyone may mark a default"], ["feeBps", "1% / 30 d", "base fee, pro rata to the term"],
  ["sponsorFeeBps / protocolFeeBps", "25% / 25%", "of each base fee to the backer and to the reserve; the rest to lenders"],
  ["earlyExit", "0", "withdrawals cost no fee"], ["maxUtilization", "100%", "most of the pool that can be out on loan"],
  ["keeperBounty", "$0.00", "paid from the reserve to whoever marks a default"], ["minScoreTerm", "7 d", "shorter loans repay fine but don't count as week-long"],
];
const usd = (v) => "$" + (Number(v) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const days = (v) => (Number(v) / 86400).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " d";
const pct = (v) => Number(v) / 100 + "%";
function liveRows(p) {
  const g = (k) => p[k];
  return [
    ["minLoan", usd(g("minLoan")), "smallest loan"], ["maxLoan", usd(g("maxLoan")), "largest loan"],
    ["minTerm / maxTerm", `${days(g("minTerm"))} / ${days(g("maxTerm"))}`, "loan duration bounds"], ["grace", days(g("grace")), "after the due date, before anyone may mark a default"],
    ["feeBps", pct(g("feeBps")) + " / 30 d", "base fee, pro rata to the term"], ["sponsorFeeBps / protocolFeeBps", `${pct(g("sponsorFeeBps"))} / ${pct(g("protocolFeeBps"))}`, "of each base fee to the backer and the reserve"],
    ["earlyExitBps / earlyExitWindow", `${pct(g("earlyExitBps") || 0)} / ${days(g("earlyExitWindow"))}`, Number(g("earlyExitBps") || 0) > 0 ? "fee on stake withdrawn inside the window, kept by the lenders who stay" : "the fee is 0, so withdrawals cost nothing; the window only matters if a fee is ever set"], ["minStake", usd(g("minStake")), "to enrol as a backer"],
    ["maxUtilization", pct(g("maxUtilizationBps")), "most of the pool that can be out on loan"], ["keeperBounty", usd(g("keeperBounty")), "paid from the reserve to whoever marks a default"],
    ["minScoreTerm", days(g("minScoreTerm")), "shorter loans don't count as week-long"],
    ["reserveFloor", usd(g("reserveFloor")), "taking money out of the reserve never takes it below this"],
  ].filter((r) => !r[1].includes("NaN"));
}
async function load() {
  const s = await api("/api/stats").catch(() => ({}));
  const tb = $("#paramsTbl tbody");
  if (s.deployed && s.params) {
    tb.innerHTML = liveRows(s.params).map(([k, v, m]) => `<tr><td class="mono">${k}</td><td class="num">${v}</td><td class="muted">${m}</td></tr>`).join("");
  } else {
    $("#paramsNote").innerHTML = `The pool contract is not deployed yet, so these are the values it ships with. Once it is live this table reads <span class="mono">getParams()</span> straight from the chain.`;
    tb.innerHTML = DEFAULTS.map(([k, v, m]) => `<tr><td class="mono">${k}</td><td class="num">${v}</td><td class="muted">${m}</td></tr>`).join("");
  }
  const c = { ...(S.contracts || {}), ethosLane: S.v2?.ethosLane || "", revenueRouter: S.v2?.revenueRouter || "", buyAndBack: S.v2?.buyAndBack || "", dailySplit: S.v2?.dailySplit || "" };
  const names = [["pool", "MiraiPool"], ["lens", "MiraiLens"], ["treasury", "TreasurySponsor"], ["inviteBond", "InviteBond"], ["stockVault", "StockVault v2 (35 stock tokens listed)"], ["stockVaultV1", "StockVault v1 (never set up, left untouched)"], ["seatVault", "SeatVault"], ["seatOracle", "MiraiPushOracle ($MIRAI price)"], ["feeSplitter", "MiraiFeeSplitter ($MIRAI creator fee)"], ["seatFunder", "MiraiSeatFunder (creator fee to seat vault)"], ["stockFunder", "Stock funder (MiraiSeatFunder code; team share to stock vault)"], ["poolPrice", "MiraiPoolPrice ($MIRAI pool price)"], ["computeDesk", "ComputeDesk (GPU hours)"], ["guard", "MiraiGuard (owner of the contracts above)"], ["timelock", "TimelockController (48-hour delay)"], ["safe", "Safe 2-of-3 (the timelock's proposer from 22 Dec 2026, 23:07 UTC)"], ["registry", "ERC-8004 identity registry"], ["usdg", "USDG"]];
  // once the vaults that check every loan are live they lead the list, and the first ones are named as retired
  if (c.seatVault2 || c.stockVault3) {
    const old = { seatVault: "SeatVault (first version, retired)", seatOracle: "MiraiPushOracle (price of the first seat vault, retired)", stockVault: "StockVault v2 (retired)", stockFunder: "Stock funder of StockVault v2 (retired)" };
    names.forEach((n) => { if (old[n[0]]) n[1] = old[n[0]]; });
    names.splice(4, 0, ["seatVault2", "SeatVault2Fix ($MIRAI lines, price checked at every loan)"], ["seatMarket", "SeatMarket ($MIRAI price for the seat vault)"], ["seatSeller", "SeatSeller (sells stake to repay a loan)"], ["stockVault3", "StockVault3Fix (stock lines, price checked at every loan)"], ["stockFunder3", "Stock funder (team share to the stock lines)"]);
  }
  if (c.ethosLane) names.splice(names.findIndex((n) => n[0] === "stockFunder3") + 1 || 4, 0, ["ethosLane", "EthosLane (a first line with nothing to lock)"]);
  if (c.revenueRouter && c.buyAndBack) names.splice(names.findIndex((n) => n[0] === "poolPrice") + 1, 0, ["revenueRouter", "RevenueRouter (splits the pool's own revenue)"], ["buyAndBack", "BuyAndBack (buys $MIRAI with its part and burns it)"]);
  if (c.dailySplit) names.splice(names.findIndex((n) => n[0] === "feeSplitter") + 1, 0, ["dailySplit", "MiraiDailySplit (the team's daily 30%: stock vault, buy and burn, GPUs)"]);
  // MIRAI's own contracts are source-verified on Sourcify (exact match) on Robinhood Chain
  const own = new Set(["pool", "lens", "treasury", "inviteBond", "stockVault", "stockVaultV1", "seatVault", "seatOracle", "seatVault2", "seatMarket", "seatSeller", "stockVault3", "stockFunder3", "ethosLane", "revenueRouter", "buyAndBack", "dailySplit", "feeSplitter", "seatFunder", "stockFunder", "poolPrice", "computeDesk", "guard", "timelock", "safe"]);
  const verified = S.deployed && Number(S.chainId) === 4663;
  const src = (k) => verified && own.has(k) && c[k] ? ` <a class="link" href="https://repo.sourcify.dev/4663/${esc(c[k])}" target="_blank" rel="noopener">verified source ${I.out}</a>` : "";
  $("#addrList").innerHTML = names.map(([k, n]) => `<li><span>${n}</span><span>${c[k] ? `<span class="mono">${esc(c[k])}</span> <button class="btn sm ghost" type="button" data-copy="${esc(c[k])}" aria-label="Copy">${I.copy}</button>${S.explorer ? ` <a class="link" href="${esc(S.explorer)}/address/${esc(c[k])}" target="_blank" rel="noopener">explorer ${I.out}</a>` : ""}${src(k)}` : `<span class="muted">not deployed yet</span>`}</span></li>`).join("");
  if (verified) $("#addrNote").innerHTML = `Every MIRAI contract's source is verified on <a class="link" href="https://sourcify.dev" target="_blank" rel="noopener">Sourcify</a> as an exact match: the code you can read is byte for byte the code that runs. The treasury and both vaults can only ever pay idle capital out to one fixed wallet, set once at deploy.`;
  $("#tokCa").innerHTML = S.ca ? `<div class="ca" style="width:fit-content;max-width:100%;height:44px"><span class="lab">$${esc(S.tokenSymbol)}</span><span class="addr mono">${esc(S.ca)}</span><button type="button" data-copy="${esc(S.ca)}">COPY</button></div><p class="hint">The only official address.</p>` : `<div class="ca" style="width:fit-content;height:44px"><span class="lab">$${esc(S.tokenSymbol)}</span><span class="addr pending">Contract address · announced at launch</span></div>`;
}
load();
// toc highlight
const secs = $$(".sec"), links = $$(".toc a");
const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) links.forEach((l) => l.classList.toggle("on", l.getAttribute("href") === "#" + e.target.id)); }), { rootMargin: "-40% 0px -55% 0px" });
secs.forEach((s) => io.observe(s));
