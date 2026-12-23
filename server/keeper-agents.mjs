// The keeper's round for the agent tools, before it looks for loans to mark as defaulted:
//   1. "Repay on time"  a loan its owner or wallet set money aside for → AutoRepay.run(loanId), once its window is open
//   2. a renter's loan  the last two hours before it is due            → AgentLease.settleLoan, paid from the deposit
//   3. a lease past its date                                           → AgentLease.endLease: rent to the owner, rest back
// All three may be called by anyone and pay the caller nothing. Only money their owners approved or left there for this
// moves. A loan that is short of money is asked again every round until it is paid or its time is over.
import { readFileSync } from "node:fs";
import { Interface } from "ethers";
import { withRpc, multicall } from "./chain.mjs";
import { v2Config, leasesNow } from "./v2config.mjs";

const abi = (n) => new Interface(JSON.parse(readFileSync(new URL(`../contracts/abi/v2/${n}.json`, import.meta.url), "utf8")));
const AUTO = abi("AutoRepay"), LEASE = abi("AgentLease");
export const READY = 0;              // AutoRepay.Status.Ready
export const LOOK_AHEAD = 86_400;    // no AutoRepay window opens earlier than a day before the due time
export const SETTLE_BEFORE = 7_200;  // the lease allows six hours; the last two leave the renter time to repay by hand
export const ROUND_MAX = 20;

const same = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
const soonest = (loans, now, within) => loans.filter((l) => l.dueAt - now <= within).sort((a, b) => a.dueAt - b.dueAt);
/** Open loans whose "Repay on time" window may be open now, the soonest due first. */
export const mayRepay = (loans, now) => soonest(loans, now, LOOK_AHEAD);
/** Open loans a renter took through the lease contract that are nearly due (the lease is their borrower on record). */
export const mustSettle = (loans, lease, now) => soonest(loans.filter((l) => same(l.owner, lease)), now, SETTLE_BEFORE);
/** Agents whose lease has reached its date. */
export const leasesOver = (items, now) => items.filter((x) => x.lease && now >= x.lease.end).map((x) => x.agentId);

const real = {
  now: async () => Number((await withRpc((p) => p.getBlock("latest"))).timestamp), // the contracts judge by the chain's clock
  addresses: () => v2Config().addresses,
  checks: async (auto, ids) => (await multicall(ids.map((id) => ({ target: auto, iface: AUTO, fn: "check", args: [id] })))).map((r) => (r.ok ? Number(r.value[0].status) : -1)),
  leases: leasesNow,
};

/** One round. `loans` are the open loans, `act` simulates a call and sends it only when it would go through. */
export async function agentRound({ loans, act, chain = real }) {
  const { autoRepay, agentLease } = chain.addresses();
  if (!autoRepay && !agentLease) return 0;
  const now = await chain.now();
  let sent = 0;
  const go = async (label, to, data) => { if (sent < ROUND_MAX && (await act(label, to, data))) sent++; };
  // one part failing (a node that does not answer) must not stop the others
  const part = async (what, fn) => { try { await fn(); } catch (e) { console.warn(`[keeper] ${what}:`, e.shortMessage || e.message); } };

  if (autoRepay) await part("repay on time", async () => {
    const near = mayRepay(loans, now); if (!near.length) return;
    const status = await chain.checks(autoRepay, near.map((l) => l.id));
    for (const [i, l] of near.entries()) if (status[i] === READY) await go(`repay on time, loan ${l.id}`, autoRepay, AUTO.encodeFunctionData("run", [l.id]));
  });
  if (agentLease) await part("renter loans", async () => {
    for (const l of mustSettle(loans, agentLease, now)) await go(`renter loan ${l.id} from the deposit`, agentLease, LEASE.encodeFunctionData("settleLoan", [l.agent, l.id]));
  });
  if (agentLease) await part("leases", async () => {
    for (const id of leasesOver(await chain.leases(), now)) await go(`lease of agent ${id} ended`, agentLease, LEASE.encodeFunctionData("endLease", [id]));
  });
  return sent;
}
