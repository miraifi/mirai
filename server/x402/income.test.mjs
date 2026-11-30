// The x402 income reader against a local anvil (port 8550, chain id 4663) with the USDG and registry stand-ins:
// only EIP-3009 payments count, money sent back is netted, the agent's own side is left out, a shared wallet splits.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Contract, Signature, ZeroAddress } from "ethers";
import { startAnvil, anvilBin } from "../../packages/x402/testkit/anvil.mjs";
import { newAuthorization, signAuthorization, USDG, USDG_ABI } from "../../packages/x402/index.mjs";
import { createIncomeReader } from "./income.mjs";
import { chainFromUrl } from "./rpc.mjs";
import { scoreAgent } from "../score.mjs";

const HAVE = Boolean(anvilBin());
const skip = !HAVE && "anvil not installed";
let A, dir, relayer, W = {};
const U = (x) => BigInt(Math.round(x * 1e6));

async function pay3009(from, to, usdg) {
  const a = newAuthorization({ from: from.address, to, value: U(usdg), validSeconds: 300 });
  const s = Signature.from(await signAuthorization(from, a));
  const t = new Contract(USDG.address, USDG_ABI, relayer);
  await (await t.transferWithAuthorization(a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, s.v, s.r, s.s)).wait();
}
async function plain(from, to, usdg) {
  const t = new Contract(USDG.address, ["function transfer(address,uint256) returns (bool)"], from);
  await (await t.transfer(to, U(usdg))).wait();
}
async function settle(reader) { for (let i = 0; i < 50; i++) { const r = await reader.tick({ budget: 50 }); if (!r.more) return; } throw new Error("reader did not catch up"); }
const byPayer = (list) => Object.fromEntries((list || []).reduce((m, p) => m.set(p.from, Math.round(((m.get(p.from) || 0) + p.usdg) * 1e6) / 1e6), new Map()));

before(async () => {
  A = await startAnvil();
  if (!A) return;
  dir = await mkdtemp(join(tmpdir(), "x402-income-"));
  relayer = await A.wallet("5");
  for (const k of ["O1", "W1", "O2", "O4", "W4", "P1", "P2", "P3"]) W[k] = await A.wallet("1");
  await A.setAgent(1, W.O1.address, W.W1.address);   // declared payment wallet
  await A.setAgent(2, W.O2.address, ZeroAddress);    // falls back to its owner...
  await A.setAgent(3, W.O2.address, ZeroAddress);    // ...which agent 3 shares
  await A.setAgent(4, W.O4.address, W.W4.address);
  for (const k of ["P1", "P2", "P3", "O1"]) await A.mint(W[k].address, U(10));
});
after(async () => { if (A) await A.stop(); if (dir) await rm(dir, { recursive: true, force: true }); });

test("income: EIP-3009 payments only, netted, own side excluded, shared wallets split", { skip }, async () => {
  await pay3009(W.P1, W.W1.address, 1.0);
  await pay3009(W.P2, W.W1.address, 2.0);
  await plain(W.P3, W.W1.address, 0.5);              // a plain transfer is not an x402 payment
  await plain(W.W1, W.P2.address, 0.4);              // money sent back to P2
  await pay3009(W.O1, W.W1.address, 3.0);            // the owner paying its own agent
  await pay3009(W.P1, W.O2.address, 1.0);            // agents 2 and 3 share this wallet
  await pay3009(W.P3, W.P1.address, 1.0);            // nothing to do with any agent

  const reader = createIncomeReader({ chain: chainFromUrl(A.url, { logsChunk: 4 }), dataDir: dir, agents: async () => [1, 2, 3, 4], fromBlock: 0, confirmations: 0, log: { warn() {} } });
  await settle(reader);
  const inc = reader.incomeFor();
  assert.deepEqual(byPayer(inc[1]), { [W.P1.address]: 1, [W.P2.address]: 1.6 });
  assert.deepEqual(byPayer(inc[2]), { [W.P1.address]: 0.5 });
  assert.deepEqual(byPayer(inc[3]), { [W.P1.address]: 0.5 });
  assert.equal(inc[4], undefined);
  for (const p of inc[1]) { assert.ok(p.at > 1_700_000_000); assert.equal(typeof p.usdg, "number"); }
  assert.equal(reader.status().pending, 0);
  assert.equal(reader.walletsFor()[1], W.W1.address);
  assert.equal(reader.walletsFor()[2], W.O2.address);
  const one = reader.agentIncome(1);
  assert.equal(one.payers, 2);
  assert.equal(one.walletDeclared, true);
  assert.equal(one.usdg, 2.6);

  // the map plugs straight into the MIRAI Score
  const now = Math.floor(Date.now() / 1000);
  const snap = { now, agents: { 1: { owner: W.O1.address, wallet: W.W1.address, line: 0 } }, sponsors: {}, loans: {}, sources: {} };
  const s = scoreAgent(1, snap, { income: inc });
  assert.equal(s.details.payers, 2);
  assert.equal(s.details.incomeUsdg, 2.6);
  assert.ok(s.components.find((c) => c.key === "income").points > 0);
  stash.reader = reader;
});

const stash = {};
test("income is read incrementally and survives a restart without double counting", { skip }, async () => {
  await pay3009(W.P2, W.W1.address, 0.3);
  await settle(stash.reader);
  assert.deepEqual(byPayer(stash.reader.incomeFor()[1]), { [W.P1.address]: 1, [W.P2.address]: 1.9 });
  const before = stash.reader.status().payments;
  await new Promise((r) => setTimeout(r, 300));       // let the debounced save land

  const again = createIncomeReader({ chain: chainFromUrl(A.url, { logsChunk: 4 }), dataDir: dir, agents: async () => [1, 2, 3, 4], fromBlock: 0, confirmations: 0, log: { warn() {} } });
  await settle(again);
  assert.equal(again.status().payments, before);
  assert.deepEqual(byPayer(again.incomeFor()[1]), byPayer(stash.reader.incomeFor()[1]));

  // a refund larger than what the payer paid cancels that payer entirely
  await plain(W.W1, W.P1.address, 1.2);
  await settle(again);
  assert.deepEqual(byPayer(again.incomeFor()[1]), { [W.P2.address]: 1.9 });
  // money the owner sends to a payer counts as sent back too; on a shared wallet the net is what gets split
  await plain(W.O2, W.P1.address, 0.5);
  await settle(again);
  assert.deepEqual(byPayer(again.incomeFor()[2]), { [W.P1.address]: 0.25 });
  assert.deepEqual(byPayer(again.incomeFor()[3]), { [W.P1.address]: 0.25 });
  await plain(W.O2, W.P1.address, 0.5);
  await settle(again);
  assert.equal(again.incomeFor()[2], undefined);
  assert.equal(again.incomeFor()[3], undefined);
});
