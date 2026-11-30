import { test } from "node:test";
import assert from "node:assert/strict";
import { MaxUint256 } from "ethers";
import { usd, capStep, exactApproval, addr, uint, Refusal, rel, text } from "./guards.mjs";

test("test-dollar amounts parse to 6 decimals and refuse bad input in words", () => {
  assert.equal(usd("2.5"), 2_500_000n);
  assert.equal(usd(5), 5_000_000n);
  assert.throws(() => usd("1.1234567"), /at most 6 decimals/);
  assert.throws(() => usd("abc"), /amount of test dollars/);
  assert.throws(() => usd("0"), /more than zero/);
});

test("the 5-per-step rule refuses above 5 with a sentence", () => {
  assert.equal(capStep(5_000_000n), 5_000_000n);
  assert.throws(() => capStep(5_000_001n, "This loan"), (e) => e instanceof Refusal && /This loan would move 5\.000001 tUSDG/.test(e.message) && /at most 5 tUSDG a step/.test(e.message));
});

test("approvals are exact, never unlimited", () => {
  assert.equal(exactApproval(3n), 3n);
  assert.throws(() => exactApproval(MaxUint256), /without a limit/);
  assert.throws(() => exactApproval(0n), /zero/);
});

test("addresses and numbers are checked", () => {
  assert.equal(addr("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"), "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  assert.throws(() => addr("0x123", "line"), /line must be an address/);
  assert.throws(() => addr("0x0000000000000000000000000000000000000000", "to"), /zero address/);
  assert.equal(uint("42", "id"), 42n);
  assert.throws(() => uint("-1", "id"), /whole number/);
  assert.throws(() => uint("9", "id", { max: 5n }), /at most 5/);
  assert.throws(() => text("<b>", "name"), /letters, digits/);
});

test("times are relative, without time zones", () => {
  assert.equal(rel(1060, 1000), "in 60 s");
  assert.equal(rel(1000 - 7200, 1000), "2 h ago");
  assert.equal(rel(1000 + 3 * 86400, 1000), "in 3 days");
});
