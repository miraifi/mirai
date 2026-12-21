// Compute on credit: one plan that lets an agent's owner (or its registry wallet, or an operator it set) lock GPU hours
// with money drawn from the agent's USDG line. Nothing new on-chain: the plan is the three calls that already exist,
// in order, as UNSIGNED transactions for the caller's own wallet:
//
//   1. pool.borrow(agent, amount, term, wallet, maxFee)   the line sends USDG to the wallet (a $MIRAI or stock line:
//                                                          the same call on its vault, named draw)
//   2. usdg.approve(desk, maxCost)                         only when the wallet's allowance to the desk is short
//   3. desk.buy(series, hours, maxCost, wallet, agent)     the hour tokens land in the wallet, tagged to the agent
//
// The borrow is simulated from the wallet first, so a refusal (no line, too little free, term out of bounds...) comes
// back in plain words before anything is signed. The loan is ordinary: same fee, same record, repaid like any other.
//
//   GET /api/compute/credit-plan?agent=26714&gpu=rtx4090&hours=2&days=30&term=7&wallet=0x…
import { Contract, Interface, isAddress, getAddress, parseUnits, formatUnits } from "ethers";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "../config.mjs";
import { withRpc } from "../chain.mjs";
import { DESK_ABI, DESK_WHY } from "../../public/js/compute-abi.js";
import { deskState } from "./desk.mjs";
import { v2Public } from "../v2config.mjs";
import { borrowPath, borrowTx, refusal } from "../vaults3.mjs";

const ABI_DIR = fileURLToPath(new URL("../../contracts/abi/", import.meta.url));
const abi = (n) => { const f = ABI_DIR + n + ".json"; return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; };
const POOL = new Interface(abi("MiraiPool"));
const LENS = new Interface(abi("MiraiLens"));
const ERC20 = new Interface(["function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const DESK = new Interface(DESK_ABI);
const DAY = 86400;
const usd = (v) => Number(formatUnits(v, 6));

// the pool's refusals, said plainly (the same words the app uses)
export const POOL_WHY = {
  NotAuthorized: "Only the agent's owner, its registry wallet or an operator the owner set can borrow on its line. Use that wallet.",
  NoLine: "This agent has no line yet. Open one first: lock $MIRAI or stock tokens behind it in the app, Start.",
  AgentDefaulted: "This agent has a default on record, so its line is closed.",
  OwnerDefaulted: "This owner has a default on record, so no new loans.",
  LoanOutOfBounds: "One loan is $5 to $500.",
  TermOutOfBounds: "The term is outside what the pool or this line's backer allows.",
  ExceedsAvailable: "That is more than the line has free right now.",
  UtilizationCap: "The pool is at its lending cap right now. Try a smaller amount or later.",
  InsufficientLiquidity: "The pool does not hold enough USDG for this loan right now.",
  InsufficientFree: "The line's backer has too little free stake for this loan.",
  FeeTooHigh: "The fee moved while quoting. Ask for a new plan.",
  EnforcedPause: "The pool is paused right now.",
};
function reason(e, iface) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data]) {
    if (typeof d !== "string" || d.length < 10) continue;
    try { const p = iface.parseError(d); if (p) return POOL_WHY[p.name] || DESK_WHY[p.name] || p.name; } catch {}
  }
  return e?.shortMessage || e?.message || "refused";
}

export async function creditPlan(q) {
  const c = config(), C = c.contracts || {}, d = deskState(), V2 = v2Public() || {};
  const agent = Number(q.agent), hours = Number(q.hours), days = Number(q.days || 30), termDays = Number(q.term || 7);
  const gpu = String(q.gpu || "").toLowerCase();
  if (!Number.isInteger(agent) || agent < 0) return { status: 400, error: "agent must be an ERC-8004 agent id" };
  if (!isAddress(String(q.wallet || ""))) return { status: 400, error: "wallet must be the address that signs and receives (0x + 40 hex)" };
  if (!(hours > 0) || hours > 100000) return { status: 400, error: "hours must be a positive number" };
  if (!(termDays > 0)) return { status: 400, error: "term is the loan term in days" };
  if (!d.deployed) return { status: 503, error: "the Compute contract is not deployed" };
  if (d.paused) return { status: 503, error: "Compute is paused right now" };
  const series = d.series.find((s) => s.gpu === gpu && s.days === days && s.open);
  if (!series) return { status: 400, error: `no open series for ${gpu || "that GPU"} with ${days}-day expiry`, open: d.series.filter((s) => s.open).map((s) => ({ gpu: s.gpu, days: s.days, symbol: s.symbol })) };
  const wallet = getAddress(q.wallet);
  const wad = parseUnits(hours.toFixed(6), 18);
  const term = BigInt(Math.round(termDays * DAY));

  return withRpc(async (p) => {
    const desk = new Contract(d.address, DESK_ABI, p);
    const pool = new Contract(C.pool, POOL, p), lens = new Contract(C.lens, LENS, p), usdg = new Contract(C.usdg, ERC20, p);
    let cost, per;
    try { [cost, per] = await desk.quote(series.id, wad); } catch (e) { return { status: 400, error: reason(e, DESK) }; }
    const maxCost = cost + cost / 100n;                                    // 1% guard on the buy, as in the app
    const P = await pool.getParams();
    // borrow at least the cost with its guard, rounded up to a cent, and never under the pool's smallest loan
    let amount = ((maxCost + 9_999n) / 10_000n) * 10_000n;
    if (amount < BigInt(P.minLoan)) amount = BigInt(P.minLoan);
    if (amount > BigInt(P.maxLoan)) return { status: 400, error: `these hours cost about ${usd(cost).toFixed(2)} USDG; one loan is at most ${usd(P.maxLoan)} USDG` };
    if (term < BigInt(P.minTerm) || term > BigInt(P.maxTerm)) return { status: 400, error: `term must be ${Number(P.minTerm) / DAY} to ${Number(P.maxTerm) / DAY} days` };
    const [[fee, premium], allowance, line] = await Promise.all([lens.quoteFee(agent, amount, term), usdg.allowance(wallet, d.address), pool.lines(agent)]);
    const maxFee = ((fee + premium) * 101n) / 100n + 1n;
    // dry run of the borrow from the wallet itself: the pool's own checks decide, not ours
    let ok = true, why = "";
    const path = await borrowPath(agent), loan = borrowTx(path, [agent, amount, term, wallet, maxFee]);
    try { await p.call({ from: wallet, to: loan.to, data: loan.data }); } catch (e) { ok = false; why = refusal(path, e) || reason(e, POOL); }
    const txs = [
      { step: "borrow", ...loan, note: `borrow ${usd(amount)} USDG on agent #${agent}'s line for ${termDays} days, to ${wallet}` },
    ];
    if (allowance < maxCost) txs.push({ step: "approve", to: C.usdg, value: "0", data: ERC20.encodeFunctionData("approve", [d.address, maxCost]), note: `let the Compute contract take at most ${usd(maxCost)} USDG, for this buy only` });
    txs.push({ step: "buy", to: d.address, value: "0", data: DESK.encodeFunctionData("buy", [series.id, wad, maxCost, wallet, BigInt(agent)]), note: `lock ${hours} h of ${series.gpuName} (${series.symbol}), expiring ${new Date(series.expiry * 1000).toISOString().slice(0, 10)}, tagged to agent #${agent}` });
    const due = amount + fee + premium;
    return {
      status: 200, chainId: c.chainId, ready: ok, refused: ok ? null : why,
      agent, wallet, line: { active: line.active, size: usd(line.delegatedIn), out: usd(line.principalOut) },
      hours: { gpu, name: series.gpuName, symbol: series.symbol, series: series.id, hours, expiry: series.expiry, pricePerHour: usd(per), cost: usd(cost), maxCost: usd(maxCost) },
      loan: { amount: usd(amount), termDays, fee: usd(fee + premium), repay: usd(due), dueBy: Math.floor(Date.now() / 1000) + Number(term), leftInWallet: usd(amount - cost), note: amount > maxCost ? `the pool's smallest loan is ${usd(P.minLoan)} USDG, so about ${usd(amount - cost).toFixed(2)} USDG stays in the wallet after the buy` : "the loan covers the hours with a 1% price guard; any rest stays in the wallet" },
      unsigned: txs,
      autoRepay: V2.autoRepay ? { contract: V2.autoRepay, note: "an owner plan on AutoRepay can repay this loan before it is due: mark it with cover(loanId) after the borrow" } : null,
      signer: "the agent's owner, its registry wallet or an operator it set: the same wallet must send all of them, in order",
      warning: "If the buy is refused after the borrow (the price moved more than 1%), the USDG stays in the wallet and the loan is still open: buy again or repay it.",
      note: "Nothing was sent. Sign these with your own wallet.",
    };
  }).catch((e) => ({ status: 502, error: "the chain could not be read right now: " + (e.shortMessage || e.message) }));
}
