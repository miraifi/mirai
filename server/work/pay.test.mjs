// node --test server/work/pay.test.mjs
// The payment check alone, on hand-made receipts (no chain).
import test from "node:test";
import assert from "node:assert/strict";
import { Wallet, zeroPadValue, toBeHex } from "ethers";
import { checkPayment, TRANSFER, AUTH_USED } from "./pay.mjs";
import { USDG_4663 } from "../../public/js/work-msg.js";

const client = Wallet.createRandom().address, payTo = Wallet.createRandom().address, other = Wallet.createRandom().address;
const t = (a) => zeroPadValue(a, 32);
const transfer = (from, to, units, token = USDG_4663) => ({ address: token, topics: [TRANSFER, t(from), t(to)], data: toBeHex(units, 32) });
const base = { usdg: USDG_4663, client, payTo, minUnits: 5_000_000n, notBefore: 1000 };
const rc = (logs, o = {}) => ({ status: 1, from: client, blockNumber: 9, logs, ...o });

test("a plain USDG transfer from the client to the payment wallet", () => {
  const r = checkPayment({ ...base, receipt: rc([transfer(client, payTo, 5_000_000n)]), blockTime: 2000 });
  assert.deepEqual(r, { ok: true, amount: 5_000_000n, kind: "transfer", at: 2000 });
});

test("several transfers in one transaction add up; other tokens and other recipients don't count", () => {
  const logs = [transfer(client, payTo, 2_000_000n), transfer(client, payTo, 3_000_000n), transfer(client, other, 9_000_000n), transfer(client, payTo, 9_000_000n, other)];
  const r = checkPayment({ ...base, receipt: rc(logs), blockTime: 2000 });
  assert.equal(r.ok, true);
  assert.equal(r.amount, 5_000_000n);
});

test("x402: EIP-3009's AuthorizationUsed from the client marks it, whoever sent the transaction", () => {
  const logs = [transfer(client, payTo, 5_000_000n), { address: USDG_4663, topics: [AUTH_USED, t(client), toBeHex(1n, 32)], data: "0x" }];
  const r = checkPayment({ ...base, receipt: rc(logs, { from: other }), blockTime: 2000 });
  assert.equal(r.kind, "x402");
  const relayed = checkPayment({ ...base, receipt: rc([transfer(client, payTo, 5_000_000n)], { from: other }), blockTime: 2000 });
  assert.equal(relayed.kind, "transfer", "a relayer or smart account sending a plain transfer is still a transfer");
});

test("refusals: no receipt, failed, too old, too little, wrong payer", () => {
  assert.equal(checkPayment({ ...base, receipt: null }).ok, false);
  assert.match(checkPayment({ ...base, receipt: rc([transfer(client, payTo, 5_000_000n)], { status: 0 }), blockTime: 2000 }).error, /failed/);
  assert.match(checkPayment({ ...base, receipt: rc([transfer(client, payTo, 5_000_000n)]), blockTime: 999 }).error, /older/);
  const short = checkPayment({ ...base, receipt: rc([transfer(client, payTo, 4_999_999n)]), blockTime: 2000 });
  assert.equal(short.ok, false);
  assert.equal(short.amount, 4_999_999n);
  assert.match(checkPayment({ ...base, receipt: rc([transfer(other, payTo, 5_000_000n)]), blockTime: 2000 }).error, /no USDG moved/);
  assert.match(checkPayment({ ...base, receipt: rc([{ address: USDG_4663, topics: [TRANSFER, t(client), t(payTo)], data: "0xzz" }]), blockTime: 2000 }).error, /no USDG moved/);
});

test("addresses match in any case", () => {
  const r = checkPayment({ ...base, client: client.toLowerCase(), payTo: payTo.toUpperCase().replace("0X", "0x"), usdg: USDG_4663.toLowerCase(), receipt: rc([transfer(client, payTo, 5_000_000n, USDG_4663)]), blockTime: 2000 });
  assert.equal(r.ok, true);
});
