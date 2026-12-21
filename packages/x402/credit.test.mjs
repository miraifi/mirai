// Borrowing the shortfall from a MIRAI line, against a local anvil (port 8550, chain id 4663) with stand-ins at the
// real registry, pool, lens and USDG addresses, so @miraifi/sdk runs unchanged. The payer then pays a paywalled
// endpoint (port 9330) settled by MIRAI's facilitator on the same anvil.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Wallet } from "ethers";
import { startAnvil, anvilBin } from "./testkit/anvil.mjs";
import { createPayer, paywall, borrowShortfall, agentRole } from "./index.mjs";
import { loadSdk } from "./src/credit.mjs";
import { createFacilitator } from "../../server/x402/facilitator.mjs";
import { chainFromUrl } from "../../server/x402/rpc.mjs";

const HAVE = Boolean(anvilBin());
const skip = !HAVE && "anvil not installed";
const PORT = Number(process.env.X402_TEST_PORT || 9330), BASE = `http://127.0.0.1:${PORT}`;
let A, server, seller, sdk;

before(async () => {
  A = await startAnvil();
  if (!A) return;
  sdk = await loadSdk();
  seller = Wallet.createRandom().address;
  const gas = await A.wallet("5");
  const f = createFacilitator({ chain: chainFromUrl(A.url), wallet: gas });
  const fac = {
    verify: (paymentPayload, paymentRequirements) => f.verify({ x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements }),
    settle: async (paymentPayload, paymentRequirements) => (await f.settle({ x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements })).body,
  };
  const gate = paywall({ price: "0.25", payTo: seller, facilitator: fac });
  server = createServer(async (req, res) => { if (await gate.check(req, res)) res.end(JSON.stringify({ ok: true })); });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (A) await A.stop();
});

test("who may borrow for an agent: owner, operator, registry wallet, nobody else", { skip }, async () => {
  const owner = await A.wallet(), op = await A.wallet(), agentWallet = await A.wallet(), stranger = await A.wallet();
  await A.setAgent(11, owner.address, agentWallet.address);
  await A.setOperator(11, op.address, true);
  const client = new sdk.MiraiClient({ provider: A.provider });
  assert.equal(await agentRole(client, 11, owner.address), "owner");
  assert.equal(await agentRole(client, 11, op.address), "operator");
  assert.equal(await agentRole(client, 11, agentWallet.address), "wallet");
  assert.equal(await agentRole(client, 11, stranger.address), null);
});

test("borrowShortfall borrows max(shortfall, pool minimum) inside every cap", { skip }, async () => {
  const owner = await A.wallet();
  await A.setAgent(12, owner.address, "0x0000000000000000000000000000000000000000");
  await A.setLine(12, 3, 4_000_000n);
  await assert.rejects(borrowShortfall({ signer: owner, agentId: 12, shortfall: 200_000n, maxBorrow: 10_000_000n }), { code: "LINE_TOO_SMALL" });
  await A.setLine(12, 3, 50_000_000n);
  await assert.rejects(borrowShortfall({ signer: owner, agentId: 12, shortfall: 200_000n, maxBorrow: 4_000_000n }), { code: "ABOVE_BORROW_CAP" });
  await assert.rejects(borrowShortfall({ signer: owner, agentId: 12, shortfall: 600_000_000n, maxBorrow: 1_000_000_000n }), { code: "ABOVE_POOL_MAX" });
  const stranger = await A.wallet();
  await assert.rejects(borrowShortfall({ signer: stranger, agentId: 12, shortfall: 200_000n, maxBorrow: 10_000_000n }), { code: "NOT_AGENT_OPERATOR" });
  const r = await borrowShortfall({ signer: owner, agentId: 12, shortfall: 200_000n, maxBorrow: 10_000_000n, termDays: 7 });
  assert.equal(r.borrowed, 5_000_000n, "the pool's 5 USDG minimum");
  assert.equal(r.role, "owner");
  assert.ok(r.loanId >= 1);
  assert.ok(r.dueAt > Math.floor(Date.now() / 1000) + 6 * 86400);
  assert.equal(r.fee, 11_666n);  // 1% per 30 days on 5 USDG for 7 days
  assert.equal(await A.balance(owner.address), 5_000_000n);
  const big = await borrowShortfall({ signer: owner, agentId: 12, shortfall: 7_500_000n, maxBorrow: 10_000_000n, termDays: 90 });
  assert.equal(big.borrowed, 7_500_000n, "a shortfall above the minimum is borrowed as is");
  assert.ok(big.dueAt <= Math.floor(Date.now() / 1000) + 30 * 86400 + 60, "the term is clamped to the pool's 30 days");
});

test("a line backed by a vault borrows through the vault, inside its limits", { skip }, async () => {
  const owner = await A.wallet(), vault = "0xec73B5A132f5A17d9cB393777a52ab910299ae5c";
  await A.setAgent(13, owner.address, "0x0000000000000000000000000000000000000000");
  await A.setLine(13, 9001, 50_000_000n);                        // 9001: the $MIRAI vault's backer id
  await A.setOperator(13, vault, true);                          // the owner lets the vault borrow for the agent
  await A.setDrawable("seat", 6_000_000n);
  const client = new sdk.MiraiClient({ signer: owner });
  assert.deepEqual(await client.route(13), { kind: "seat", to: vault, available: 6, why: "", maxTermDays: 10 });
  await assert.rejects(borrowShortfall({ signer: owner, agentId: 13, shortfall: 7_000_000n, maxBorrow: 10_000_000n }), { code: "LINE_TOO_SMALL" });
  const r = await borrowShortfall({ signer: owner, agentId: 13, shortfall: 5_500_000n, maxBorrow: 10_000_000n, termDays: 30 });
  assert.equal(r.borrowed, 5_500_000n);
  assert.ok(r.dueAt <= Math.floor(Date.now() / 1000) + 10 * 86400 + 60, "the term is clamped to the vault's 10 days");
  assert.equal((await A.provider.getTransaction(r.hash)).to, vault);
  await assert.rejects(client.prepareBorrow(13, 5, 11, owner.address), /at most 10 days/);
});

test("a short agent wallet borrows the gap from its line, then pays", { skip }, async () => {
  const agentWallet = await A.wallet();      // the agent's registry wallet runs the agent and pays
  const owner = Wallet.createRandom().address;
  await A.setAgent(21, owner, agentWallet.address);
  await A.setLine(21, 1, 20_000_000n);
  await A.mint(agentWallet.address, 100_000n); // 0.10 USDG, short of 0.25
  const events = [];
  const payer = createPayer({ signer: agentWallet, maxPerCall: "0.30", maxPerDay: "2", credit: { agentId: 21, maxBorrow: "5", termDays: 7 }, onEvent: (e) => events.push(e.type) });
  const r = await payer.pay(BASE + "/data");
  assert.equal(r.response.status, 200);
  assert.equal(r.borrowed, 5);
  assert.ok(r.loan.loanId >= 1);
  assert.equal(r.paid, 0.25);
  assert.equal(await A.balance(agentWallet.address), 100_000n + 5_000_000n - 250_000n);
  assert.equal(await A.balance(seller), 250_000n);
  assert.deepEqual(events, ["borrow", "sign", "paid"]);
  // with money in the wallet, the next call borrows nothing
  const again = await payer.pay(BASE + "/data");
  assert.equal(again.borrowed, 0);
});

test("without credit a short wallet is refused before signing, and the day is not charged", { skip }, async () => {
  const w = await A.wallet();
  await A.mint(w.address, 10_000n);
  const payer = createPayer({ signer: w, maxPerCall: "1" });
  const err = await payer.pay(BASE + "/data").then(() => null, (e) => e);
  assert.equal(err?.code, "INSUFFICIENT_USDG");
  assert.equal(err.shortfall, 240_000n);
  assert.equal((await payer.spent()).entries.length, 0);
  const capped = createPayer({ signer: w, maxPerCall: "1", credit: { agentId: 21, maxBorrow: 0 } });
  await assert.rejects(capped.pay(BASE + "/data"), { code: "INSUFFICIENT_USDG" });
  const notMine = createPayer({ signer: w, maxPerCall: "1", credit: { agentId: 21, maxBorrow: "5" } });
  await assert.rejects(notMine.pay(BASE + "/data"), { code: "NOT_AGENT_OPERATOR" });
  assert.equal((await notMine.spent()).entries.length, 0);
});
