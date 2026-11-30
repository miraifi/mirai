// The drip without a chain: off without a key, signature and freshness checks refuse in words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { initDrip, dripStatus, drip, dripMessage, dripEnabled } from "./drip.mjs";
import { Refusal } from "./guards.mjs";
import { resetLabConfig } from "./config.mjs";

const dir = mkdtempSync(join(tmpdir(), "labdrip-"));

test("off without LAB_DRIP_KEY_FILE", async () => {
  await initDrip(dir, { LAB_LOCAL: "1" });
  assert.equal(dripStatus().enabled, false);
  await assert.rejects(drip({ address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", issuedAt: 1, signature: "0x" }), (e) => e instanceof Refusal && e.extra.status === 503);
});

test("the message names the chain, the address in lower case and the time", () => {
  assert.equal(dripMessage("0xAbC", 123, 46630), "MIRAI Lab drip\nchain: 46630\naddress: 0xabc\nissued: 123");
});

test("a key that is not a key keeps it off", async () => {
  const f = join(dir, "bad.key");
  writeFileSync(f, "not a key");
  await initDrip(dir, { LAB_DRIP_KEY_FILE: f });
  assert.equal(dripEnabled(), false);
});

test("with a key: stale or foreign signatures are refused before anything is sent", async () => {
  const f = join(dir, "good.key");
  writeFileSync(f, Wallet.createRandom().privateKey);
  process.env.LAB_LOCAL = "1";
  resetLabConfig();
  await initDrip(dir, { LAB_DRIP_KEY_FILE: f });
  if (!dripEnabled()) return; // no local deployment file: nothing more to check offline
  const w = Wallet.createRandom();
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(drip({ address: w.address, issuedAt: now - 3600, signature: "0x" }), /too old/);
  const other = Wallet.createRandom();
  const sig = await other.signMessage(dripMessage(w.address, now, 31337));
  await assert.rejects(drip({ address: w.address, issuedAt: now, signature: sig }), /does not match/);
});
