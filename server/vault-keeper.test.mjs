// node --test server/vault-keeper.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { marketPost, rescueAmounts, stakeStep } from "./vault-keeper.mjs";

const T = 1_800_000_000, P = 20_000_000_000_000n; // $0.00002 in the market's unit
const hour = (p, from = T - 3600) => Array.from({ length: 61 }, (_, i) => [from + i * 60, p]);

test("the first post waits for three readings and takes the lowest", () => {
  assert.equal(marketPost([[T, P]], { price: 0n, updatedAt: 0 }, T), null);
  assert.equal(marketPost([[T - 120, P], [T - 60, P / 2n], [T, P]], { price: 0n, updatedAt: 0 }, T), P / 2n);
});
test("a steady price is posted every half hour, not sooner", () => {
  assert.equal(marketPost(hour(P), { price: P, updatedAt: T - 1700 }, T), null);
  assert.equal(marketPost(hour(P), { price: P, updatedAt: T - 1800 }, T), P);
});
test("a fall of 3% is posted at once, but never within the contract's five minutes", () => {
  const list = [...hour(P), [T, (P * 96n) / 100n]];
  assert.equal(marketPost(list, { price: P, updatedAt: T - 310 }, T), (P * 96n) / 100n);
  assert.equal(marketPost(list, { price: P, updatedAt: T - 200 }, T), null);
  assert.equal(marketPost([...hour(P), [T, (P * 98n) / 100n]], { price: P, updatedAt: T - 310 }, T), null);
});
test("a spike inside the hour does not lift the post", () => {
  assert.equal(marketPost([...hour(P), [T, P * 5n]], { price: P, updatedAt: T - 1900 }, T), P);
});
test("after a restart a higher price waits for half an hour of readings", () => {
  const fresh = [[T - 120, P * 2n], [T - 60, P * 2n], [T, P * 2n]];
  assert.equal(marketPost(fresh, { price: P, updatedAt: T - 1900 }, T), null);
  assert.equal(marketPost(fresh, { price: P, updatedAt: T - 5400 }, T), (P * 15n) / 10n); // about to go stale
});
test("a post never rises more than the contract allows", () => {
  assert.equal(marketPost(hour(P * 4n), { price: P, updatedAt: T - 1900 }, T), (P * 15n) / 10n);
});
test("no readings, or a zero price, post nothing", () => {
  assert.equal(marketPost([], { price: P, updatedAt: 0 }, T), null);
  assert.equal(marketPost([[T, 0n]], { price: P, updatedAt: 0 }, T), null);
});

test("a rescue sells between 2% and 24% more than the loan, smallest first", () => {
  const due = 25_250_000n, staked = 10n ** 25n;
  const list = rescueAmounts({ staked, due, price: P });
  assert.equal(list.length, 6);
  const usd = (a) => (a * P) / (10n ** 18n * 10n ** 12n);
  assert.ok(list.every((a, i) => !i || a > list[i - 1]));
  assert.ok(usd(list[0]) >= (due * 102n) / 100n - 1n);
  assert.ok(list.every((a) => usd(a) * 4n <= due * 5n)); // the contract's 125% limit
});
test("a small stake is sold whole when it still covers the loan, and not at all when it does not", () => {
  const due = 25_000_000n, unit = 10n ** 18n, at = (usd6) => (usd6 * unit * 10n ** 12n) / P;
  assert.deepEqual(rescueAmounts({ staked: at(25_200_000n), due, price: P }), [at(25_200_000n)]);
  assert.deepEqual(rescueAmounts({ staked: at(24_000_000n), due, price: P }), []);
  assert.deepEqual(rescueAmounts({ staked: 0n, due, price: P }), []);
  assert.deepEqual(rescueAmounts({ staked: unit, due, price: 0n }), []);
});
test("the owner gets the notice first, then the sale; a stake that recovered is cleared", () => {
  const at = (o) => stakeStep({ callDelay: 1800, now: T, ...o });
  assert.equal(at({ thin: true, calledAt: 0 }), "call");
  assert.equal(at({ thin: true, calledAt: T - 1799 }), "");
  assert.equal(at({ thin: true, calledAt: T - 1800 }), "sell");
  assert.equal(at({ thin: false, calledAt: T - 60 }), "clear");
  assert.equal(at({ thin: false, calledAt: 0 }), "");
});
