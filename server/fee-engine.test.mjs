// node --test server/fee-engine.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "./fee-engine.mjs";

const at = (o) => nextStep({ waiting: 0n, paused: false, buying: true, buyerPaused: false, maxBuy: 0n, ...o });
test("revenue is split first, from one dollar up", () => {
  assert.equal(at({ waiting: 999_999n }), "");
  assert.equal(at({ waiting: 1_000_000n, maxBuy: 5_000_000n }), "distribute");
  assert.equal(at({ waiting: 1_000_000n, paused: true }), "");
});
test("a buy needs its own switch, a dollar of budget and an unpaused buyer", () => {
  assert.equal(at({ maxBuy: 1_000_000n }), "buy");
  assert.equal(at({ maxBuy: 1_000_000n, buying: false }), "");
  assert.equal(at({ maxBuy: 1_000_000n, buyerPaused: true }), "");
  assert.equal(at({ maxBuy: 0n }), "");
});
test("a paused router does not stop buys already paid for", () => { assert.equal(at({ waiting: 9_000_000n, paused: true, maxBuy: 1_000_000n }), "buy"); });
