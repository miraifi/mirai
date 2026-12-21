// Job advances repay themselves. When a client has paid an agent's income box for a job that took an advance, the
// keeper pokes the IncomeRouter for that agent: once right away (the part the loan does not need goes to the owner),
// and once more when the loan is an hour old (the contract repays no loan younger than that). Anyone may poke; this only
// saves the owner two clicks. Every poke is simulated first, a box is touched only while something in it can move, and
// a day has a ceiling. Only jobs of the work board count, never other income.
import { Interface } from "ethers";
import { readFileSync } from "node:fs";
import { config } from "../config.mjs";
import { withRpc } from "../chain.mjs";
import { v2Public } from "../v2config.mjs";
import { act, keeperStatus } from "../keeper.mjs";
import { keeperView } from "../pool.mjs";
import { workState } from "./index.mjs";

const ROUTER = new Interface([
  "function poke(uint256 agentId, uint256[] openLoans) returns (uint256 arrived, uint256 put, uint256 forwarded, uint256 released)",
  "function summary(uint256 agentId) view returns ((address box, bool deployed, uint256 balance, uint256 setAsideTotal, uint256 unswept, address owner, uint32 epoch, bool planOn, (address payout, uint16 shareBps, bool early, bool on, uint32 epoch, uint64 capPerLoan) plan, uint256 setAside) v)",
]);
const POOL = new Interface(JSON.parse(readFileSync(new URL("../../contracts/abi/MiraiPool.json", import.meta.url), "utf8")));
const read = async (iface, to, fn, args) => iface.decodeFunctionResult(fn, await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) })))[0];
export const MIN_AGE = 3600, DAY_MAX = 40, AGAIN = 1800;

/** What a poke would do now: "split" new income, "repay" a loan that may be repaid, "release" a leftover, or "" for
 *  nothing. sum: { planOn, unswept, setAside } in units; loans: this agent's open loans { startAt, dueAt, due }. */
export function pokeFor({ now, sum, loans, early = true, window = 21_600 }) {
  if (!sum.planOn) return "";
  if (sum.unswept > 0n) return "split";
  if (sum.setAside === 0n) return "";
  if (!loans.length) return "release";
  const open = loans.filter((l) => now >= (early ? l.startAt + MIN_AGE : Math.max(l.startAt + MIN_AGE, l.dueAt - window))).sort((a, b) => a.dueAt - b.dueAt);
  return open.length && sum.setAside >= open[0].due ? "repay" : "";
}

/** The agents of the board's paid jobs whose payment went to an income box. */
export const paidAdvances = (requests) => [...new Set(Object.values(requests).filter((r) => r.stage === "paid" && r.award?.advance).map((r) => r.award.agent))];

const last = new Map(); let busy = false, day = 0, spent = 0;
export async function repayTick(now = Math.floor(Date.now() / 1000)) {
  const router = v2Public()?.incomeRouter;
  if (busy || !router || !keeperStatus.enabled) return;
  busy = true;
  try {
    if (Math.floor(now / 86400) !== day) { day = Math.floor(now / 86400); spent = 0; }
    for (const agent of paidAdvances(workState().requests)) {
      if (spent >= DAY_MAX) break;
      const v = await read(ROUTER, router, "summary", [agent]);
      if (v.balance === 0n) continue;
      const at = Number((await withRpc((p) => p.getBlock("latest"))).timestamp); // a poke is judged by the chain's own clock
      const ids = keeperView().loans.filter((l) => l.agent === agent).map((l) => l.id).sort((a, b) => a - b), loans = [];
      for (const id of ids) { const l = await read(POOL, config().contracts.pool, "loans", [id]); loans.push({ startAt: Number(l.startAt), dueAt: Number(l.dueAt), due: l.principal + l.fee + l.premium }); }
      const why = pokeFor({ now: at, sum: v, early: v.plan.early, loans });
      if (!why) continue;
      const key = agent + why, wait = config().local ? 5 : AGAIN;
      if (now - (last.get(key) || 0) < wait) continue;
      // refused in the simulation (the index can be a few blocks behind a new loan): asked again at the next look
      if (await act(`job income of agent ${agent}: ${why}`, router, ROUTER.encodeFunctionData("poke", [agent, ids]))) { spent++; last.set(key, now); }
    }
  } catch (e) { console.warn("[work] repay:", e.shortMessage || e.message); }
  finally { busy = false; }
}

export function initRepay() { setInterval(repayTick, config().local ? 5_000 : 120_000).unref(); }
