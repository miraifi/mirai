import test from "node:test";
import assert from "node:assert/strict";
import { bigDrop, nextPrice, due } from "./poster.mjs";

test("watchdog: a fall of half or more within 24 hours is flagged", () => {
  const now = 1_800_000_000, h = 3600;
  assert.equal(bigDrop([[now - 20 * h, 0.58], [now - h, 0.41]], now, 0.41), 0, "-30% is the cost-based kind of move");
  assert.equal(bigDrop([[now - 20 * h, 0.58], [now, 0.28]], now, 0.28), 0.58, "-52% within a day");
  assert.equal(bigDrop([[now - 30 * h, 0.58], [now, 0.28]], now, 0.28), 0, "the high is older than 24 hours");
  assert.equal(bigDrop([], now, 0.3), 0);
});

test("poster walks at most maxMoveBps less a margin and waits an hour", () => {
  assert.equal(nextPrice(1, 0.5, 3000), 0.705);
  assert.equal(nextPrice(1, 1.1, 3000), 1.1);
  assert.equal(nextPrice(0, 1, 3000), null);
  const now = 1_800_000_000;
  assert.equal(due({ price: 1, updatedAt: now - 1800 }, 0.5, now), false);
  assert.equal(due({ price: 1, updatedAt: now - 3700 }, 0.5, now), true);
  assert.equal(due({ price: 1, updatedAt: now - 3700 }, 1.01, now), false);
});
