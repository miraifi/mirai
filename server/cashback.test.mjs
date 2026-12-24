// node --test server/cashback.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { computeCashback, weekStartOf, parseWeek, lastFullWeek, cleanPaid, PROGRAM_START, DAY, WEEK } from "./cashback.mjs";

const W1 = PROGRAM_START;   // Monday 28 Dec 2026, 00:00 UTC
const OWN = (n) => "0x" + String(n).padStart(40, "0");
const A = OWN(0xa), B = OWN(0xb), C = OWN(0xc), D = OWN(0xd), E = OWN(0xe), F = OWN(0xf);
let next = 1;
// a loan repaid on time at `repaidAt`, borrowed two days before, due a day after
const loan = (o = {}) => {
  const repaidAt = o.repaidAt ?? W1 + 3600;
  return { id: next++, agent: 100, owner: A, fee: 0.5, at: repaidAt - 2 * DAY, dueAt: repaidAt + DAY, status: "repaid", repaidAt, late: false, repayTx: "0x" + "ab".repeat(32), ...o };
};
const run = (loans, extra = {}) => computeCashback({ loans, agents: {}, team: [], weekStart: "2026-12-28", ...extra });
const reasons = (r) => Object.fromEntries(r.skipped.map((s) => [s.loanId, s.reason]));

test("weeks start on Monday 00:00 UTC", () => {
  assert.equal(new Date(W1 * 1000).toISOString(), "2026-12-28T00:00:00.000Z");
  assert.equal(new Date(W1 * 1000).getUTCDay(), 1);
  assert.equal(weekStartOf(W1), W1);
  assert.equal(weekStartOf(W1 + WEEK - 1), W1);             // Sunday 23:59:59
  assert.equal(weekStartOf(W1 + WEEK), W1 + WEEK);
  assert.equal(weekStartOf(W1 - 1), W1 - WEEK);
  assert.equal(parseWeek("2026-12-28"), W1);
  assert.equal(parseWeek("2027-01-03"), W1);                // any day snaps to its Monday
  assert.equal(parseWeek(W1 + 5 * DAY), W1);
  assert.throws(() => parseWeek("2026-02-30"));
  assert.throws(() => parseWeek("28-12-2026"));
  assert.equal(lastFullWeek(W1 + WEEK + 60), W1);
  const r = run([]);
  assert.equal(r.weekStart, "2026-12-28"); assert.equal(r.weekEnd, "2027-01-03");
  assert.equal(r.to - r.from, WEEK - 1); assert.equal(r.started, true);
});

test("an on-time loan of a day or more gets its whole fee back", () => {
  const l = loan({ fee: 0.004667 });
  const r = run([l]);
  assert.deepEqual(r.rows, [{ agentId: 100, owner: A, loanId: l.id, fee: 0.004667, cashback: 0.004667, borrowedAt: l.at, repaidAt: l.repaidAt, repayTx: l.repayTx, capped: "" }]);
  assert.equal(r.total, 0.004667);
  assert.deepEqual(r.perOwner, { [A]: 0.004667 });
  assert.deepEqual(r.skipped, []);
});

test("team agents are left out, by the team ids or the team flag", () => {
  const a = loan({ agent: 25754 }), b = loan({ agent: 7 }), c = loan({ agent: 8 });
  const r = computeCashback({ loans: [a, b, c], agents: { 7: { owner: A, team: true } }, team: [25754], weekStart: W1 });
  assert.deepEqual(r.rows.map((x) => x.loanId), [c.id]);
  assert.deepEqual(reasons(r), { [a.id]: "team", [b.id]: "team" });
  // a team agent is never paid, whatever else is true of the loan
  const late = loan({ agent: 25754, late: true });
  assert.equal(reasons(computeCashback({ loans: [late], team: new Set([25754]), weekStart: W1 }))[late.id], "team");
});

test("a late repayment gets nothing", () => {
  const flagged = loan({ late: true });
  const pastDue = loan({ repaidAt: W1 + DAY * 3, dueAt: W1 + DAY * 3 - 1 });
  const onTheDot = loan({ repaidAt: W1 + DAY * 3, dueAt: W1 + DAY * 3 });
  const noDue = loan({ dueAt: undefined });
  const r = run([flagged, pastDue, onTheDot, noDue]);
  assert.deepEqual(r.rows.map((x) => x.loanId), [onTheDot.id]);
  assert.deepEqual(reasons(r), { [flagged.id]: "late", [pastDue.id]: "late", [noDue.id]: "late" });
});

test("a default gets nothing; open loans are not listed", () => {
  const d = { id: next++, agent: 100, owner: A, fee: 1, at: W1 - DAY * 5, dueAt: W1 - DAY * 2, status: "defaulted", defaultedAt: W1 + DAY };
  const open = { id: next++, agent: 100, owner: A, fee: 1, at: W1, dueAt: W1 + DAY * 2, status: "open" };
  const r = run([d, open]);
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.skipped, [{ loanId: d.id, agentId: 100, reason: "default" }]);
});

test("a loan must run at least 1 day", () => {
  const short = loan({ at: W1 + DAY, repaidAt: W1 + 2 * DAY - 1, dueAt: W1 + 3 * DAY });
  const exact = loan({ at: W1 + DAY, repaidAt: W1 + 2 * DAY, dueAt: W1 + 3 * DAY });
  const r = run([short, exact]);
  assert.deepEqual(r.rows.map((x) => x.loanId), [exact.id]);
  assert.deepEqual(reasons(r), { [short.id]: "under-1-day" });
});

test("nothing before Monday 28 Dec 2026 counts", () => {
  const before = loan({ repaidAt: W1 - 1 });   // Sunday 27 Dec 2026, 23:59:59 UTC
  const first = loan({ repaidAt: W1 });
  const r = run([before, first]);
  assert.deepEqual(r.rows.map((x) => x.loanId), [first.id]);
  assert.deepEqual(r.skipped, []);           // the week before is not this week
  const prev = computeCashback({ loans: [before, first], weekStart: "2026-12-21" });
  assert.equal(prev.started, false);
  assert.deepEqual(prev.rows, []);
  assert.deepEqual(reasons(prev), { [before.id]: "before-start" });
});

test("a repayment counts in the week it was made, Sunday 23:59:59 UTC included", () => {
  const sun = loan({ repaidAt: W1 + WEEK - 1 }), mon = loan({ repaidAt: W1 + WEEK });
  assert.deepEqual(run([sun, mon]).rows.map((x) => x.loanId), [sun.id]);
  assert.deepEqual(run([sun, mon], { weekStart: "2027-01-04" }).rows.map((x) => x.loanId), [mon.id]);
});

test("one owner's agents share the 5 USDG cap", () => {
  const a1 = loan({ agent: 1, owner: A, fee: 3, repaidAt: W1 + 100 });
  const a2 = loan({ agent: 2, owner: A.toUpperCase().replace("0X", "0x"), fee: 3, repaidAt: W1 + 200 });   // same wallet, other case
  const a3 = loan({ agent: 2, owner: A, fee: 1, repaidAt: W1 + 300 });
  const b1 = loan({ agent: 3, owner: B, fee: 3, repaidAt: W1 + 400 });
  const r = run([a3, b1, a2, a1]);
  assert.deepEqual(r.rows.map((x) => [x.loanId, x.cashback, x.capped]), [[a1.id, 3, ""], [a2.id, 2, "owner"], [b1.id, 3, ""]]);
  assert.deepEqual(reasons(r), { [a3.id]: "owner-cap" });
  assert.deepEqual(r.perOwner, { [A]: 5, [B]: 3 });
  assert.equal(r.total, 8);
});

test("the owner wallet falls back to the agent's ERC-8004 owner", () => {
  const l = loan({ agent: 9, owner: "" }), none = loan({ agent: 10, owner: "" }), zero = loan({ agent: 11, owner: OWN(0) });
  const r = computeCashback({ loans: [l, none, zero], agents: { 9: { owner: C } }, weekStart: W1 });
  assert.deepEqual(r.rows.map((x) => [x.loanId, x.owner]), [[l.id, C]]);
  assert.deepEqual(reasons(r), { [none.id]: "no-owner", [zero.id]: "no-owner" });
});

test("20 USDG a week in all; the row that reaches it gets the rest", () => {
  const ls = [A, B, C, D, E, F].map((owner, i) => loan({ agent: 10 + i, owner, fee: 4.5, repaidAt: W1 + 1000 + i }));
  const r = run(ls);
  assert.deepEqual(r.rows.map((x) => x.cashback), [4.5, 4.5, 4.5, 4.5, 2]);
  assert.equal(r.rows[4].capped, "week");
  assert.equal(r.rows[4].fee, 4.5);
  assert.equal(r.total, 20);
  assert.deepEqual(reasons(r), { [ls[5].id]: "week-cap" });
  assert.equal(r.perOwner[E], 2);
  assert.equal(r.perOwner[F], undefined);
});

test("first repaid, first paid; the loan id breaks a tie", () => {
  const late = loan({ agent: 1, owner: A, fee: 5, repaidAt: W1 + 9000 });
  const tieHigh = loan({ agent: 2, owner: A, fee: 5, repaidAt: W1 + 5000 });
  const tieLow = { ...loan({ agent: 3, owner: A, fee: 5, repaidAt: W1 + 5000 }), id: tieHigh.id - 1000 };
  const r = run([late, tieHigh, tieLow]);
  assert.deepEqual(r.rows.map((x) => x.loanId), [tieLow.id]);
  assert.deepEqual(r.skipped.map((s) => s.loanId), [tieHigh.id, late.id]);
  assert.deepEqual(r.skipped.map((s) => s.reason), ["owner-cap", "owner-cap"]);
});

test("sums stay exact at 6 decimals", () => {
  const ls = Array.from({ length: 10 }, (_, i) => loan({ agent: 50 + i, owner: OWN(100 + i), fee: 0.1, repaidAt: W1 + i }));
  const r = run(ls);
  assert.equal(r.total, 1);
  const tiny = run([loan({ fee: 0.0000004 })]);   // less than one unit of USDG rounds to nothing
  assert.deepEqual(tiny.rows, []); assert.equal(tiny.skipped[0].reason, "no-fee");
});

test("loans may come as the snapshot's object keyed by id", () => {
  const l = loan();
  assert.equal(computeCashback({ loans: { [l.id]: l }, weekStart: W1 }).rows.length, 1);
  assert.equal(computeCashback({ loans: [l], weekStart: W1, now: W1 + 10 }).final, false);
  assert.equal(computeCashback({ loans: [l], weekStart: W1, now: W1 + WEEK }).final, true);
});

test("the paid list keeps only entries that read as payouts", () => {
  const tx = "0x" + "cd".repeat(32);
  const out = cleanPaid([
    { week: "2026-12-28", owner: A, amount: 1.5, tx, paidAt: "2027-01-04T10:00:00Z" },
    { week: "2027-01-04", owner: B, amount: "2", tx: "0xnope", paidAt: 1799600000 },
    { week: "2026-12-28", owner: "nobody", amount: 1, tx },
    { week: "2026-12-28", owner: A, amount: 0, tx },
    null,
  ]);
  assert.deepEqual(out, [
    { week: "2027-01-04", owner: B, amount: 2, tx: "", paidAt: 1799600000 },
    { week: "2026-12-28", owner: A, amount: 1.5, tx, paidAt: Date.UTC(2027, 0, 4, 10) / 1000 },
  ]);
  assert.deepEqual(cleanPaid(null), []);
  assert.deepEqual(cleanPaid({}), []);
});
