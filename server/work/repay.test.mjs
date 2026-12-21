import test from "node:test";
import assert from "node:assert/strict";
import { pokeFor, paidAdvances } from "./repay.mjs";
const T = 1_800_000_000, loan = { startAt: T, dueAt: T + 10 * 86400, due: 5_016_667n };
const sum = (o = {}) => ({ planOn: true, unswept: 0n, setAside: 0n, ...o });

test("new income is split at once, so the owner's part does not wait", () => {
  assert.equal(pokeFor({ now: T + 60, sum: sum({ unswept: 8_000_000n }), loans: [loan] }), "split");
});
test("the loan is repaid when it is an hour old, not before", () => {
  const s = sum({ setAside: 5_016_667n });
  assert.equal(pokeFor({ now: T + 3599, sum: s, loans: [loan] }), "");
  assert.equal(pokeFor({ now: T + 3600, sum: s, loans: [loan] }), "repay");
});
test("a plan that waits for the due date waits", () => {
  const s = sum({ setAside: 5_016_667n });
  assert.equal(pokeFor({ now: T + 86400, sum: s, loans: [loan], early: false }), "");
  assert.equal(pokeFor({ now: loan.dueAt - 21_600, sum: s, loans: [loan], early: false }), "repay");
});
test("too little for the loan that is due first: nothing is sent", () => {
  assert.equal(pokeFor({ now: T + 7200, sum: sum({ setAside: 4_000_000n }), loans: [loan] }), "");
});
test("no plan, an empty box, a leftover", () => {
  assert.equal(pokeFor({ now: T, sum: sum({ planOn: false, unswept: 9n }), loans: [] }), "");
  assert.equal(pokeFor({ now: T, sum: sum(), loans: [loan] }), "");
  assert.equal(pokeFor({ now: T, sum: sum({ setAside: 1n }), loans: [] }), "release");
});
test("only paid jobs that took an advance", () => {
  const adv = { box: "0x1" };
  assert.deepEqual(paidAdvances({ a: { stage: "paid", award: { agent: 7, advance: adv } }, b: { stage: "paid", award: { agent: 8 } }, c: { stage: "awarded", award: { agent: 9, advance: adv } }, d: { stage: "paid", award: { agent: 7, advance: adv } }, e: { stage: "open" } }), [7]);
});
