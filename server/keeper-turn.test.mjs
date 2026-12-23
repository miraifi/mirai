import test from "node:test";
import assert from "node:assert/strict";
import { roomy, sendRoomy, inTurn, noteSent, strayCount } from "./keeper-turn.mjs";

const wallet = (wait) => { const sent = []; return { sent, estimateGas: async () => 360_142n, sendTransaction: async (t) => { sent.push(t); return { hash: "0xabc", wait }; } }; };

test("a send leaves room above the estimate", async () => {
  const w = wallet(async () => ({ status: 1 })), { tx, rc } = await sendRoomy(w, { to: "0x1", data: "0x" });
  assert.equal(w.sent[0].gasLimit, roomy(360_142n)); assert.ok(w.sent[0].gasLimit > 460_000n); assert.equal(rc.status, 1); assert.equal(tx.hash, "0xabc");
});
test("a limit given by the caller is kept", async () => {
  const w = wallet(async () => ({ status: 1 })); await sendRoomy(w, { to: "0x1", data: "0x", gasLimit: 1_500_000n }); assert.equal(w.sent[0].gasLimit, 1_500_000n);
});
test("a failed transaction comes back with its hash and status, a lost node still throws", async () => {
  const r = await sendRoomy(wallet(async () => { throw Object.assign(new Error("transaction execution reverted"), { receipt: { status: 0 } }); }), { to: "0x1", data: "0x" });
  assert.equal(r.rc.status, 0); assert.equal(r.tx.hash, "0xabc");
  await assert.rejects(sendRoomy(wallet(async () => { throw new Error("timeout"); }), { to: "0x1", data: "0x" }), /timeout/);
});
test("one failed turn does not block the next", async () => { await assert.rejects(inTurn(async () => { throw new Error("x"); })); assert.equal(await inTurn(async () => 7), 7); });
test("the nonce watch counts only transactions this server did not send", () => {
  const a = "0xAbC0000000000000000000000000000000000001";
  assert.equal(strayCount(a, 40), 0); // first look records
  noteSent(a, 40); noteSent(a, 41); // two of ours
  assert.equal(strayCount(a, 42), 0);
  assert.equal(strayCount(a.toLowerCase(), 41), 0); // a lagging node is no alarm
  assert.equal(strayCount(a, 42), 0);
  assert.equal(strayCount(a, 45), 3); // three from someone else
  assert.equal(strayCount(a, 45), 0); // and only once
});
