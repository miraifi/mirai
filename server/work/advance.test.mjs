// node --test server/work/advance.test.mjs
// Job advance on the work board: the awarded agent moves the payment to its income box before the client pays.
import test from "node:test";
import assert from "node:assert/strict";
import { call, startBoard, mockChain, wallet, postBody, stepBody, receiptOf, txHash, clock } from "./testkit.test.mjs";

const lc = (a) => a.toLowerCase();
const BOX = "0x00000000000000000000000000000000000b0012";

async function setup() {
  const chain = mockChain();
  const client = wallet(), ownerA = wallet(), walletA = wallet(), ownerB = wallet();
  chain.agents[12] = { owner: lc(ownerA.address), wallet: lc(walletA.address) };
  chain.agents[13] = { owner: lc(ownerB.address), wallet: "" };
  chain.balances[lc(client.address)] = 42_500_000n;
  chain.incomeBox = async (a) => (a === 12 ? BOX : "0x00000000000000000000000000000000000b0013");
  await startBoard(chain);
  const r = await call("POST", "/api/work", await postBody(client, { budget: "20" }));
  assert.equal(r.code, 201, JSON.stringify(r.json));
  const id = r.json.id;
  for (const [w, a] of [[ownerA, 12], [ownerB, 13]]) assert.equal((await call("POST", `/api/work/${id}/apply`, await stepBody(w, "apply", id, { agent: a, pitch: "on it" }))).code, 201);
  assert.equal((await call("POST", `/api/work/${id}/award`, await stepBody(client, "award", id, { agent: 12 }))).code, 200);
  return { chain, client, ownerA, walletA, ownerB, id };
}

test("the awarded agent's owner or agent wallet moves the payment to its income box, once", async () => {
  const s = await setup();
  const stranger = await call("POST", `/api/work/${s.id}/advance`, await stepBody(wallet(), "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(stranger.code, 401, "a stranger cannot sign it");
  const other = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerB, "advance", s.id, { agent: 13, box: "0x00000000000000000000000000000000000b0013" }));
  assert.equal(other.code, 403, "only the awarded agent");
  const wrongBox = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: "0x00000000000000000000000000000000000b0099" }));
  assert.equal(wrongBox.code, 400, "the box is the router's, not one the caller names");
  const ok = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.walletA, "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(ok.code, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.request.award.payTo, BOX);
  assert.equal(ok.json.request.award.advance.from, lc(s.walletA.address));
  const twice = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(twice.code, 409);
});

test("after an advance the board checks the payment against the income box, not the wallet", async () => {
  const s = await setup();
  assert.equal((await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: BOX }))).code, 200);
  const toWallet = txHash();
  s.chain.receipts[toWallet] = receiptOf({ from: s.client.address, to: s.walletA.address, amount: 20_000_000n });
  const bad = await call("POST", `/api/work/${s.id}/accept`, await stepBody(s.client, "accept", s.id, { tx: toWallet }));
  assert.equal(bad.code, 402, "paying the old wallet no longer counts");
  assert.equal(bad.json.payTo, BOX);
  const toBox = txHash();
  s.chain.receipts[toBox] = receiptOf({ from: s.client.address, to: BOX, amount: 20_000_000n });
  const good = await call("POST", `/api/work/${s.id}/accept`, await stepBody(s.client, "accept", s.id, { tx: toBox }));
  assert.equal(good.code, 200, JSON.stringify(good.json));
  assert.equal(good.json.request.state, "paid");
  const late = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(late.code, 409, "no advance once the job is paid");
});

test("no income box (router not live or chain down) means no advance", async () => {
  const s = await setup();
  s.chain.incomeBox = async () => { throw new Error("rpc down"); };
  const r = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(r.code, 503);
  delete s.chain.incomeBox;
  const r2 = await call("POST", `/api/work/${s.id}/advance`, await stepBody(s.ownerA, "advance", s.id, { agent: 12, box: BOX }));
  assert.equal(r2.code, 503);
});
