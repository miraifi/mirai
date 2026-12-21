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
  assert.deepEqual(r.components.map((c) => c.key), ["held", "matured", "backing", "tenure", "recourse", "income", "secured"]);
});

// ── weights 1.1.0 ──
const V = { seat2: "0x5ea7000000000000000000000000000000000002", stock3: "0x570c000000000000000000000000000000000003", ethos: "0xe705000000000000000000000000000000000004" };
// the vaults as they are live: created a few hours before the loan, so far younger than 30 days
const live = (loans, over = {}) => snap({
  sources: { treasury: 1, seat: 2, stock: 3, seat2: 70, stock3: 71, ethos: 72 },
  sponsors: { 70: { owner: V.seat2, enrolledAt: T0 - 3600, children: [], defaultsBacked: 0 }, 71: { owner: V.stock3, enrolledAt: T0 - 3600, children: [], defaultsBacked: 0 }, 72: { owner: V.ethos, enrolledAt: T0 - 3600, children: [], defaultsBacked: 0 } },
  loans: Object.fromEntries(loans.map((l) => [l.id, l])), ...over,
});
const week = (id, k, o = {}) => loan(id, { sponsor: 71, at: T0 + k * 8 * DAY, repaidAt: T0 + k * 8 * DAY + 7 * DAY, payer: A, ...o });

test("the second $MIRAI vault and the Ethos lane count from day one, for the record and for the backing now", () => {
  for (const sponsor of [70, 72]) {
    const s = live([loan(1, { sponsor })], { agents: { 10: { owner: A, sponsor, line: 10 } } });
    const r = scoreAgent(10, s);
    assert.equal(pts(r, "held"), 7); assert.equal(pts(r, "matured"), 2); assert.equal(pts(r, "backing"), 2);
    assert.equal(r.rung, 1); assert.equal(pts(r, "secured"), 0);
  }
});

test("a stock vault is never someone else's money, however old it is", () => {
  const s = live([], { agents: { 10: { owner: A, sponsor: 71, line: 50 } } });
  s.sponsors[71].enrolledAt = T0 - 400 * DAY; s.loans = { 1: week(1, 0) };
  const r = scoreAgent(10, s);
  assert.equal(pts(r, "held"), 0); assert.equal(pts(r, "matured"), 0); assert.equal(pts(r, "backing"), 0);
});

test("a stock-backed loan held a week and repaid on time earns 5 points and no floor", () => {
  for (const sponsor of [3, 71]) {
    const r = scoreAgent(10, live([week(1, 0, { sponsor })]));
    assert.equal(pts(r, "secured"), 5); assert.equal(r.rung, 0); assert.equal(r.details.backedRepaid, 0); assert.equal(r.details.securedRepaid, 1);
    assert.equal(r.score, Math.round(pts(r, "tenure") + 5));
  }
});

test("held under 7 days, late, still open or paid off by the vault: no secured points", () => {
  assert.equal(pts(scoreAgent(10, live([week(1, 0, { repaidAt: T0 + 7 * DAY - 1 })])), "secured"), 0);
  assert.equal(pts(scoreAgent(10, live([week(1, 0, { late: true })])), "secured"), 0);
  assert.equal(pts(scoreAgent(10, live([week(1, 0, { status: "open", repaidAt: undefined })])), "secured"), 0);
  assert.equal(pts(scoreAgent(10, live([week(1, 0, { payer: V.stock3.toUpperCase().replace("0X", "0x") })])), "secured"), 0);
});

test("a $MIRAI vault that sells the stake to repay earns the agent nothing", () => {
  const r = scoreAgent(10, live([loan(1, { sponsor: 70, payer: V.seat2 })]));
  assert.equal(pts(r, "held"), 0); assert.equal(pts(r, "matured"), 0); assert.equal(r.rung, 0);
});

test("ten loans side by side count once; one after another they stop at 50", () => {
  const same = Array.from({ length: 10 }, (_, i) => week(i + 1, 0));
  assert.equal(pts(scoreAgent(10, live(same)), "secured"), 5);
  const row = Array.from({ length: 12 }, (_, i) => week(i + 1, i));
  const r = scoreAgent(10, live(row, { now: T0 + 120 * DAY }));
  assert.equal(pts(r, "secured"), WEIGHTS.secured.max); assert.equal(r.rung, 0);
});

test("a long loan does not hide the shorter ones that ran one after another beside it", () => {
  const r = scoreAgent(10, live([week(1, 0, { term: 30 * DAY, repaidAt: T0 + 30 * DAY }), week(2, 0), week(3, 1), week(4, 2)]));
  assert.equal(pts(r, "secured"), 15);
});

test("an unknown source id never counts as the protocol", () => {
  const s = live([loan(1, { sponsor: undefined })]); s.sources = {};
  assert.equal(pts(scoreAgent(10, s), "held"), 0);
  const t = live([loan(1, { sponsor: -1 })]); t.sources = { treasury: -1, seat: -1, seat2: -1, stock3: -1, ethos: -1 };
  assert.equal(pts(scoreAgent(10, t), "held"), 0); assert.equal(pts(scoreAgent(10, t), "secured"), 0);
});

test("with everything maxed out the score still stops at 1,000", () => {
  const big = Array.from({ length: 40 }, (_, i) => loan(i + 1, { sponsor: 1, principal: 500, at: T0 + i * 15 * DAY, repaidAt: T0 + i * 15 * DAY + 14 * DAY }));
  const st = Array.from({ length: 12 }, (_, i) => week(100 + i, i));
  const income = { 10: Array.from({ length: 40 }, (_, i) => ({ from: "0x10000000000000000000000000000000000000" + String(10 + i), usdg: 20, at: T0 + 595 * DAY })) };
  const r = scoreAgent(10, live([...big, ...st], { now: T0 + 600 * DAY, agents: { 10: { owner: A, sponsor: 1, line: 1000 } } }), { income });
  assert.ok(r.score <= WEIGHTS.max); assert.equal(pts(r, "secured"), 50);
});
