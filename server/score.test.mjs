// node --test server/score.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { scoreAgent, WEIGHTS } from "./score.mjs";

const DAY = 86400, T0 = 1_760_000_000;
const A = "0xaaaa000000000000000000000000000000000001", B = "0xbbbb000000000000000000000000000000000002", C = "0xcccc000000000000000000000000000000000003";
function snap(over = {}) {
  return {
    now: T0 + 60 * DAY,
    sources: { treasury: 1, seat: 2, stock: 3 },
    agents: { 10: { owner: A, sponsor: 1, line: 5 }, 11: { owner: A, sponsor: -1, line: 0 }, 20: { owner: B, sponsor: 50, line: 25 } },
    sponsors: { 1: { owner: C, enrolledAt: T0 - 90 * DAY, children: [10], defaultsBacked: 0 }, 3: { owner: C, enrolledAt: T0 - 90 * DAY, children: [], defaultsBacked: 0 }, 50: { owner: B, enrolledAt: T0 - 90 * DAY, children: [20], defaultsBacked: 0 } },
    loans: {},
    ...over,
  };
}
const loan = (id, o) => ({ id, agent: 10, sponsor: 1, principal: 5, fee: 0.02, term: 14 * DAY, at: T0, dueAt: T0 + 14 * DAY, status: "repaid", repaidAt: T0 + 14 * DAY, late: false, owner: A, ...o });
const pts = (r, k) => r.components.find((c) => c.key === k).points;

test("treasury-backed loan repaid on time earns held, matured and footing", () => {
  const r = scoreAgent(10, snap({ loans: { 1: loan(1) } }));
  assert.equal(pts(r, "held"), 7);              // 5 USDG x 14 days / 10
  assert.equal(pts(r, "matured"), 2);           // 20 x 5/50
  assert.equal(r.rung, 1); assert.equal(r.floor, "footing");
  assert.equal(r.next.floor, "frame");
});

test("a loan backed by the owner's own root earns nothing", () => {
  const s = snap({ agents: { 20: { owner: B, sponsor: 50, line: 25 } }, loans: { 1: loan(1, { agent: 20, sponsor: 50, owner: B, principal: 25 }) } });
  const r = scoreAgent(20, s);
  assert.equal(pts(r, "held"), 0); assert.equal(pts(r, "backing"), 0); assert.equal(r.rung, 0);
});

test("a backer younger than 30 days does not count yet", () => {
  const s = snap({ sponsors: { 60: { owner: C, enrolledAt: T0 - 5 * DAY, children: [10], defaultsBacked: 0 } }, loans: { 1: loan(1, { sponsor: 60 }) } });
  assert.equal(pts(scoreAgent(10, s), "held"), 0);
});

test("the stock vault is the agent's own tokens, not someone else's risk", () => {
  assert.equal(pts(scoreAgent(10, snap({ loans: { 1: loan(1, { sponsor: 3 }) } })), "held"), 0);
});

test("a late repayment costs points, earns nothing and blocks frame", () => {
  const r = scoreAgent(10, snap({ loans: { 1: loan(1), 2: loan(2, { at: T0 + 20 * DAY, repaidAt: T0 + 40 * DAY, late: true }) } }));
  assert.equal(r.penalties[0].points, -WEIGHTS.penalty.late);
  assert.equal(r.details.late, 1);
  assert.equal(r.next.blocked, "late");
});

test("a default zeroes every agent of the same owner", () => {
  const s = snap({ loans: { 1: loan(1), 2: loan(2, { agent: 11, status: "defaulted", repaidAt: undefined }) } });
  const r = scoreAgent(10, s);
  assert.equal(r.score, 0); assert.equal(r.defaulted, true);
});

test("three backed repayments over 14+ days with none late reach frame", () => {
  const s = snap({ loans: { 1: loan(1), 2: loan(2, { at: T0 + 15 * DAY, repaidAt: T0 + 22 * DAY }), 3: loan(3, { at: T0 + 25 * DAY, repaidAt: T0 + 33 * DAY }) } });
  const r = scoreAgent(10, s);
  assert.equal(r.rung, 2); assert.equal(r.floor, "frame");
  assert.equal(r.next.floor, "tower");
});

test("a backer that pays a backed agent's debt itself earns recourse", () => {
  const s = snap({ agents: { 10: { owner: A, sponsor: 1, line: 5 }, 1: { owner: C, sponsor: -1, line: 0 } }, loans: { 1: loan(1, { payer: C }) } });
  assert.equal(pts(scoreAgent(1, s), "recourse"), WEIGHTS.recourse.points);
});

test("income counts outside payers, capped per payer, and ignores the agent's own wallets", () => {
  const income = { 10: [
    { from: "0x1000000000000000000000000000000000000001", usdg: 50, at: T0 + 50 * DAY },
    { from: "0x1000000000000000000000000000000000000002", usdg: 20, at: T0 + 51 * DAY },
    { from: "0x1000000000000000000000000000000000000003", usdg: 0.5, at: T0 + 52 * DAY },   // under 1 USDG: not a payer
    { from: A, usdg: 100, at: T0 + 53 * DAY },                                             // its own owner: nothing
  ] };
  const r = scoreAgent(10, snap({ loans: { 1: loan(1) } }), { income });
  assert.equal(r.details.payers, 2);
  assert.equal(pts(r, "income"), 20 * 0.5 + 20 * 0.5 + 2 * 5);   // unknown payers at half weight + 5 per payer
});

test("scores never exceed the max and the result explains every component", () => {
  const r = scoreAgent(10, snap({ loans: { 1: loan(1) } }));
  assert.ok(r.score >= 0 && r.score <= WEIGHTS.max);
  assert.deepEqual(r.components.map((c) => c.key), ["held", "matured", "backing", "tenure", "recourse", "income"]);
});
