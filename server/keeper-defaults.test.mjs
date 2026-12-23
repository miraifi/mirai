import test from "node:test";
import assert from "node:assert/strict";
import { mayMark, WAIT_FOR_PRICE } from "./keeper-defaults.mjs";

const SEAT = 10, STOCK = 20;
// a vault in memory: `defaults` counted by the pool, `settled` by the vault; a settle call works unless `stuck`
function world({ open = true, defaults = 0, settled = 0, priced = true, known = [], stuck = false } = {}) {
  const w = { calls: [], settled, reads: 0 };
  w.act = async (label, to, data) => { w.calls.push(label); if (stuck) return false; if (w.settled < defaults) w.settled++; return true; };
  w.chain = { ids: async () => ({ seat: SEAT, stock: STOCK }), position: async () => { w.reads++; return { open, settled: w.settled, token: "0xT" }; }, defaults: async () => defaults, priced: async () => priced, known: () => known, settle: (k, id) => [k, id] };
  return w;
}
const loan = (sponsor) => ({ id: 5, agent: 7, sponsor }), ask = (w, sponsor, more = {}) => mayMark(loan(sponsor), { act: w.act, chain: w.chain, ...more });

test("a loan of any other backer is marked as before, without a read", async () => { const w = world({ priced: false }); assert.equal(await ask(w, 3), true); assert.equal(w.reads, 0); });
test("a clean seat or stock loan is marked", async () => { assert.equal(await ask(world(), SEAT), true); assert.equal(await ask(world(), STOCK), true); });
test("a stock loan waits while its price is too old, a seat loan does not", async () => {
  assert.equal(await ask(world({ priced: false }), STOCK), false); assert.equal(await ask(world({ priced: false }), SEAT), true);
});
test("after a week without a price it is marked anyway", async () => {
  assert.equal(await ask(world({ priced: false }), STOCK, { overdueFor: WAIT_FOR_PRICE - 1 }), false); assert.equal(await ask(world({ priced: false }), STOCK, { overdueFor: WAIT_FOR_PRICE }), true);
});
test("a default the vault missed is settled first, also one marked a moment ago", async () => {
  const w = world({ defaults: 1, known: [3] }); assert.equal(await ask(w, STOCK), true); assert.deepEqual(w.calls, ["settle stock default 3"]);
  const m = world({ defaults: 1 }); assert.equal(await ask(m, SEAT, { marked: [4] }), true); assert.deepEqual(m.calls, ["settle seat default 4"]);
});
test("while it cannot be settled, nothing else of that agent is marked", async () => { assert.equal(await ask(world({ defaults: 1, known: [3], stuck: true }), STOCK), false); });
test("a closed position has nothing left to protect", async () => assert.equal(await ask(world({ open: false, priced: false }), STOCK), true));
