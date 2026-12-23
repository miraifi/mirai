import test from "node:test";
import assert from "node:assert/strict";
import { mayRepay, mustSettle, leasesOver, agentRound, ROUND_MAX } from "./keeper-agents.mjs";

const T = 1_800_000_000, H = 3600, AUTO = "0x00000000000000000000000000000000000000A1", LEASE = "0x00000000000000000000000000000000000000B2", ME = "0x00000000000000000000000000000000000000C3";
const loan = (id, dueIn, owner = ME, agent = 7) => ({ id, agent, owner, dueAt: T + dueIn });
const chain = (o = {}) => ({ now: async () => T, addresses: () => ({ autoRepay: AUTO, agentLease: LEASE }), checks: async (_, ids) => ids.map((id) => o.status?.[id] ?? 6), leases: async () => o.leases || [], ...o.over });
const actor = (answer = () => true) => { const calls = []; return { calls, act: async (label, to, data) => { calls.push({ label, to, sig: data.slice(0, 10) }); return answer(label); } }; };

test("only loans due within a day are asked about, the soonest first, late ones included", () => {
  assert.deepEqual(mayRepay([loan(1, 30 * H), loan(2, 20 * H), loan(3, 5 * H), loan(4, -H)], T).map((l) => l.id), [4, 3, 2]);
});
test("a renter's loan is settled in its last two hours, never someone else's", () => {
  const L = LEASE.toLowerCase();
  assert.deepEqual(mustSettle([loan(1, H, L), loan(2, 3 * H, L), loan(3, H), loan(4, -H, L)], LEASE, T).map((l) => l.id), [4, 1]);
  assert.deepEqual(mustSettle([loan(1, H, "")], "", T), []);
});
test("a lease ends at its date, not before, and an agent without a lease is left alone", () => {
  assert.deepEqual(leasesOver([{ agentId: 1, lease: { end: T } }, { agentId: 2, lease: { end: T + 1 } }, { agentId: 3, lease: null }], T), [1]);
});
test("a round pays what is ready and sends each call to its own contract", async () => {
  const a = actor(), n = await agentRound({ loans: [loan(1, H), loan(2, 2 * H), loan(3, H, LEASE, 9)], act: a.act, chain: chain({ status: { 1: 0, 2: 7 }, leases: [{ agentId: 5, lease: { end: T - 1 } }] }) });
  assert.equal(n, 3); assert.deepEqual(a.calls.map((c) => c.label), ["repay on time, loan 1", "renter loan 3 from the deposit", "lease of agent 5 ended"]);
  assert.deepEqual(a.calls.map((c) => c.to), [AUTO, LEASE, LEASE]); assert.equal(new Set(a.calls.map((c) => c.sig)).size, 3);
});
test("one part that fails does not stop the others", async () => {
  const a = actor(), w = console.warn; console.warn = () => {};
  try { assert.equal(await agentRound({ loans: [loan(1, H, LEASE)], act: a.act, chain: chain({ over: { checks: async () => { throw new Error("no node"); } } }) }), 1); } finally { console.warn = w; }
});
test("a round has a ceiling, and a refused call does not count", async () => {
  const many = Array.from({ length: 30 }, (_, i) => loan(i + 1, H)), status = Object.fromEntries(many.map((l) => [l.id, 0]));
  assert.equal(await agentRound({ loans: many, act: actor().act, chain: chain({ status }) }), ROUND_MAX);
  assert.equal(await agentRound({ loans: many, act: actor(() => false).act, chain: chain({ status }) }), 0);
});
test("nothing is read while the contracts are not there", async () => {
  assert.equal(await agentRound({ loans: [loan(1, H)], act: null, chain: chain({ over: { addresses: () => ({ autoRepay: "", agentLease: "" }), now: async () => { throw new Error("read"); } } }) }), 0);
});
