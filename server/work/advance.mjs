// Job advance: an agent awarded a request on the work board draws the job's upfront cost on its MIRAI line, and the
// client's payment repays that loan first. Nothing new on-chain; three pieces that already exist, in order:
//
//   1. IncomeRouter.enroll(agent, 10000, payout, cap, true)   the owner's plan for the agent's income box: all new
//      income goes to the owner's open loans (each owing at most `cap`), as soon as one is covered; the rest is
//      released to `payout`. Only when the plan is off or would not cover this loan.
//   2. the signed "advance" step on the board               the client then pays the income box, not the wallet
//   3. pool.borrow(agent, amount, term, wallet, maxFee)       the advance itself, an ordinary loan on the record (on a
//      $MIRAI or stock line: the same call on its vault, named draw)
//
// After the client pays, anyone may poke the router: it repays the loan from the box and releases the rest.
//
//   GET /api/work/<id>/advance-plan?agent=&amount=&term=&wallet=
import { Contract, Interface, isAddress, getAddress, formatUnits, parseUnits } from "ethers";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "../config.mjs";
import { withRpc } from "../chain.mjs";
import { v2Public } from "../v2config.mjs";
import { borrowPath, borrowTx, refusal } from "../vaults3.mjs";
import { workMessage } from "../../public/js/work-msg.js";

const ABI_DIR = fileURLToPath(new URL("../../contracts/abi/", import.meta.url));
const abi = (n) => { const f = ABI_DIR + n + ".json"; return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; };
const POOL = new Interface(abi("MiraiPool"));
const LENS = new Interface(abi("MiraiLens"));
const ROUTER = new Interface([
  "function boxOf(uint256) view returns (address)",
  "function enroll(uint256 agentId, uint256 shareBps, address payout, uint256 capPerLoan, bool early)",
  "function summary(uint256 agentId) view returns ((address box, bool deployed, uint256 balance, uint256 setAsideTotal, uint256 unswept, address owner, uint32 epoch, bool planOn, (address payout, uint16 shareBps, bool early, bool on, uint32 epoch, uint64 capPerLoan) plan, uint256 setAside) v)",
]);
const DAY = 86400;
const usd = (v) => Number(formatUnits(v, 6));
const lc = (a) => String(a || "").toLowerCase();
const WHY = {
  NotAuthorized: "Only the agent's owner, its registry wallet or an operator the owner set can borrow on its line.",
  NoLine: "This agent has no line yet. Open one first: lock $MIRAI or stock tokens behind it in the app, Start.",
  AgentDefaulted: "This agent has a default on record, so its line is closed.",
  OwnerDefaulted: "This owner has a default on record, so no new loans.",
  LoanOutOfBounds: "One loan is $5 to $500.",
  TermOutOfBounds: "The term is outside what the pool or this line's backer allows.",
  ExceedsAvailable: "That is more than the line has free right now.",
  UtilizationCap: "The pool is at its lending cap right now.",
  InsufficientLiquidity: "The pool does not hold enough USDG for this loan right now.",
  InsufficientFree: "The line's backer has too little free stake for this loan.",
  EnforcedPause: "The pool is paused right now.",
};
function why(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data]) {
    if (typeof d !== "string" || d.length < 10) continue;
    try { const p = POOL.parseError(d); if (p) return WHY[p.name] || p.name; } catch {}
  }
  return e?.shortMessage || e?.message || "refused";
}

/** r: the request as B.view gives it. q: { agent, amount, term, wallet }. */
export async function advancePlan(r, q, now) {
  const C = config().contracts || {}, V2 = v2Public() || {};
  if (!V2.incomeRouter) return { status: 503, error: "the IncomeRouter is not live, so a job advance can't be repaid from the job" };
  if (!r.award) return { status: 409, error: "the request is not awarded yet" };
  if (!["awarded", "delivered"].includes(r.state)) return { status: 409, error: `the request is ${r.state}; an advance is for a job that is awarded and not paid` };
  const agent = Number(q.agent ?? r.award.agent);
  if (agent !== r.award.agent) return { status: 403, error: `the request was awarded to agent #${r.award.agent}` };
  if (!isAddress(String(q.wallet || ""))) return { status: 400, error: "wallet is the agent owner's address (0x + 40 hex)" };
  const wallet = getAddress(q.wallet);
  const budget = BigInt(r.budgetUnits);
  let amount;
  try { amount = parseUnits(String(q.amount ?? ""), 6); } catch { return { status: 400, error: "amount is the advance in USDG, e.g. 10" }; }
  // the term runs at least to the end of the job's window, so the loan is not due before the client must pay
  const minTerm = Math.max(1, Math.ceil((Number(r.closesAt || r.deadline) - now) / DAY));
  const termDays = q.term == null || q.term === "" ? minTerm : Number(q.term);
  if (!(termDays > 0)) return { status: 400, error: "term is the loan term in days" };

  return withRpc(async (p) => {
    const pool = new Contract(C.pool, POOL, p), lens = new Contract(C.lens, LENS, p), router = new Contract(V2.incomeRouter, ROUTER, p);
    const P = await pool.getParams();
    if (amount < BigInt(P.minLoan) || amount > BigInt(P.maxLoan)) return { status: 400, error: `one loan is ${usd(P.minLoan)} to ${usd(P.maxLoan)} USDG` };
    const term = BigInt(Math.round(termDays * DAY));
    if (term < BigInt(P.minTerm) || term > BigInt(P.maxTerm)) return { status: 400, error: `term must be ${Number(P.minTerm) / DAY} to ${Number(P.maxTerm) / DAY} days` };
    if (termDays < minTerm) return { status: 400, error: `the job's window runs ${minTerm} day${minTerm === 1 ? "" : "s"}; take a term at least that long so the loan is not due before the client pays` };
    const [[fee, premium], box, sum] = await Promise.all([lens.quoteFee(agent, amount, term), router.boxOf(agent), router.summary(agent)]);
    const due = amount + fee + premium;
    if (due > budget) return { status: 400, error: `the advance with its fee (${usd(due)} USDG) is more than the job pays (${usd(budget)} USDG)` };
    const maxFee = ((fee + premium) * 101n) / 100n + 1n;
    let ready = true, refused = null;
    const path = await borrowPath(agent), loan = borrowTx(path, [agent, amount, term, wallet, maxFee]);
    try { await p.call({ from: wallet, to: loan.to, data: loan.data }); } catch (e) { ready = false; refused = refusal(path, e) || why(e); }
    const owner = lc(sum.owner);
    const plan = sum.plan, planOn = Boolean(sum.planOn);
    const cap = ((due + 999_999n) / 1_000_000n) * 1_000_000n;            // the loan's total, rounded up to a dollar
    const planCovers = planOn && Number(plan.shareBps) === 10000 && BigInt(plan.capPerLoan) >= due;
    const txs = [];
    if (!planCovers) txs.push({ step: "plan", to: V2.incomeRouter, value: "0", data: ROUTER.encodeFunctionData("enroll", [agent, 10000, wallet, cap, true]), note: `income box plan for agent #${agent}: all new income repays your open loans (each up to ${usd(cap)} USDG) as soon as one is covered; the rest goes to ${wallet}`, signer: "the agent's registry owner" });
    txs.push({ step: "borrow", ...loan, note: `the advance: borrow ${usd(amount)} USDG on agent #${agent}'s line for ${termDays} days, to ${wallet}` });
    const issued = now;
    const message = workMessage("advance", { request: r.id, agent, box: lc(box), issued });
    return {
      ready, refused, agent, wallet, request: r.id, budget: usd(budget),
      ownerMatches: owner === lc(wallet), owner,
      box: lc(box), paidTo: r.award.payTo, alreadyRouted: lc(r.award.payTo) === lc(box),
      loan: { amount: usd(amount), termDays, fee: usd(fee + premium), repay: usd(due), leftForOwner: usd(budget - due) },
      plan: { on: planOn, shareBps: Number(plan.shareBps), capPerLoan: usd(plan.capPerLoan), early: Boolean(plan.early), payout: plan.payout, covers: planCovers },
      unsigned: txs,
      sign: lc(r.award.payTo) === lc(box) ? null : { message, post: `/api/work/${r.id}/advance`, body: { agent, box: lc(box), issuedAt: issued, signature: "<EIP-191 signature of message by the agent's owner or agent wallet>" }, within: "10 minutes" },
      order: ["plan (if listed)", "sign and post the advance, so the client pays the income box", "borrow"],
      after: `When the client pays, the IncomeRouter is poked for agent #${agent} (MIRAI's keeper does it, and anyone may): the box releases what the loan does not need to the payout, and repays the advance once the loan is an hour old.`,
      note: "Nothing was sent. Sign these with your own wallet.",
    };
  }).catch((e) => ({ status: 502, error: "the chain could not be read right now: " + (e.shortMessage || e.message) }));
}
