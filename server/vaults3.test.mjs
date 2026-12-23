import test from "node:test";
import assert from "node:assert/strict";
import { roomForLines } from "./vaults3.mjs";

const U = 1_000_000n, info = (backing, delegatedOut = 0n, feeLocked = 0n) => ({ free: backing - delegatedOut - feeLocked, delegatedOut, feeLocked });
const fee = (line) => (line + 99n) / 100n; // 1% per 30 days, the longest term

test("the biggest line leaves room for its own loan's fee", () => {
  for (const backing of [5n * U, 50_000_851n, 103_867_552n, 1_000_000n * U + 7n]) {
    const line = roomForLines(info(backing));
    assert.ok(line + fee(line) <= backing, `${line} of ${backing}`); assert.ok(line * 1011n / 1000n > backing - U / 100n * 2n, "not much more than needed is held back");
  }
});
test("today's 50 USDG vault gives 49.50, not 50", () => assert.equal(roomForLines(info(50_000_851n)), 49_505_793n));
test("50.50 USDG is exactly enough for a line of 50", () => assert.equal(roomForLines(info(50_500_000n)), 50n * U));
test("lines already given keep the room for their fees, whether they borrowed yet or not", () => {
  const before = roomForLines(info(100n * U, 50n * U)), after = roomForLines(info(100n * U, 50n * U, U / 2n));
  assert.equal(before, after); assert.ok(before + 50n * U + fee(before) + fee(50n * U) <= 100n * U);
});
test("one line after another never uses the room of an earlier one", () => {
  let out = 0n; const backing = 104n * U;
  for (let i = 0; i < 40; i++) { const room = roomForLines(info(backing, out)); if (room < 5n * U) break; out += 5n * U; }
  assert.equal(out, 100n * U); assert.ok(out + fee(out) <= backing);
});
test("an empty or overfull vault gives nothing, never a negative figure", () => { assert.equal(roomForLines(info(0n)), 0n); assert.equal(roomForLines(info(50n * U, 50n * U)), 0n); });
