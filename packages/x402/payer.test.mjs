// Offline: the payer and the paywall talking over real HTTP (port 9330), with a stand-in facilitator that checks
// signatures but moves nothing. The signer has no provider, so no balance is read.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import {
  createPayer, paywall, fileLedger, memoryLedger, readPayment, recoverAuthorizer, encodeHeader, decodeHeader, NETWORK, USDG, HEADER,
} from "./index.mjs";

const PORT = 9330;
const BASE = `http://127.0.0.1:${PORT}`;
const SELLER = Wallet.createRandom().address;
const seen = [];
let refuse = false;

const fac = {
  async verify(payment, terms) {
    const p = readPayment(payment);
    if (refuse) return { isValid: false, invalidReason: "insufficient_funds" };
    if (recoverAuthorizer(p.authorization, p.signature) !== p.authorization.from) return { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" };
    if (p.authorization.value !== String(terms.amount ?? terms.maxAmountRequired)) return { isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_value" };
    if (p.authorization.to !== terms.payTo) return { isValid: false, invalidReason: "invalid_exact_evm_payload_recipient_mismatch" };
    return { isValid: true, payer: p.authorization.from };
  },
  async settle(payment) { return { success: true, transaction: "0x" + "ab".repeat(32), network: NETWORK, payer: readPayment(payment).authorization.from }; },
};
const cheap = paywall({ price: "0.05", payTo: SELLER, facilitator: fac, description: "a cheap report" });
const dear = paywall({ price: "1.00", payTo: SELLER, facilitator: fac });

let server;
before(async () => {
  server = createServer(async (req, res) => {
    seen.push({ url: req.url, method: req.method, headers: { ...req.headers } });
    if (req.url === "/free") return res.end("free");
    if (req.url === "/paid") { if (await cheap.check(req, res)) res.end(JSON.stringify({ report: "ok", payer: req.x402.payer })); return; }
    if (req.url === "/dear") { if (await dear.check(req, res)) res.end("dear"); return; }
    if (req.url === "/post") { let b = ""; for await (const c of req) b += c; if (await cheap.check(req, res)) res.end(JSON.stringify({ echo: b })); return; }
    if (req.url === "/base-only") {
      res.statusCode = 402; res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: SELLER, maxTimeoutSeconds: 60 }] }));
    }
    if (req.url === "/v1") {
      const h = req.headers["x-payment"];
      const terms = { scheme: "exact", network: "robinhood", maxAmountRequired: "20000", resource: `${BASE}/v1`, payTo: SELLER, asset: USDG.address, maxTimeoutSeconds: 60, extra: { name: "Global Dollar", version: "1" } };
      if (!h) { res.statusCode = 402; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ x402Version: 1, error: "X-PAYMENT header is required", accepts: [terms] })); }
      const p = decodeHeader(h);
      const v = await fac.verify(p, terms);
      if (p.x402Version !== 1 || p.network !== "robinhood" || !v.isValid) { res.statusCode = 402; return res.end(JSON.stringify({ x402Version: 1, error: v.invalidReason || "bad", accepts: [terms] })); }
      res.setHeader("x-payment-response", encodeHeader({ success: true, transaction: "0x" + "cd".repeat(32), network: "robinhood", payer: v.payer }));
      return res.end("v1 ok");
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
});
after(() => new Promise((r) => server.close(r)));

test("an unpaid call gets a 402 with v2 terms in the header and the body", async () => {
  const r = await fetch(`${BASE}/paid`);
  assert.equal(r.status, 402);
  const head = decodeHeader(r.headers.get("payment-required"));
  const body = await r.json();
  assert.deepEqual(head, body);
  assert.equal(body.x402Version, 2);
  assert.equal(body.accepts[0].amount, "50000");
  assert.equal(body.accepts[0].payTo, SELLER);
  assert.equal(body.accepts[0].network, NETWORK);
  assert.equal(body.resource.url, `${BASE}/paid`);
});

test("the payer pays a v2 seller once and gets the receipt", async () => {
  const signer = Wallet.createRandom();
  const payer = createPayer({ signer, maxPerCall: "0.10", maxPerDay: "1" });
  const before = seen.length;
  const r = await payer.pay(`${BASE}/paid`);
  assert.equal(r.response.status, 200);
  assert.equal((await r.response.json()).payer, signer.address);
  assert.equal(r.paid, 0.05);
  assert.equal(r.amount, 50000n);
  assert.equal(r.settlement.success, true);
  assert.equal(r.settlement.transaction, "0x" + "ab".repeat(32));
  const second = seen.slice(before)[1];
  assert.ok(second.headers["payment-signature"], "v2 header sent");
  assert.equal(second.headers["x-payment"], second.headers["payment-signature"], "same payment in X-PAYMENT for sellers that read it");
  const s = await payer.spent();
  assert.equal(s.last24h, 0.05);
  assert.equal(s.entries[0].status, "paid");
});

test("headerMode can send only one of the two headers", async () => {
  const before = seen.length;
  await createPayer({ signer: Wallet.createRandom(), headerMode: "x-payment" }).pay(`${BASE}/paid`);
  const h = seen.slice(before)[1].headers;
  assert.ok(h["x-payment"] && !h["payment-signature"]);
});

test("the payer answers a v1 seller with a v1 X-PAYMENT", async () => {
  const before = seen.length;
  const r = await createPayer({ signer: Wallet.createRandom() }).pay(`${BASE}/v1`);
  assert.equal(r.response.status, 200);
  assert.equal(await r.response.text(), "v1 ok");
  assert.equal(r.x402Version, 1);
  assert.equal(r.settlement.transaction, "0x" + "cd".repeat(32));
  const h = seen.slice(before)[1].headers;
  assert.ok(h["x-payment"] && !h["payment-signature"]);
  assert.equal(decodeHeader(h["x-payment"]).network, "robinhood");
});

test("a request body is sent again with the payment", async () => {
  const r = await createPayer({ signer: Wallet.createRandom() }).pay(`${BASE}/post`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: "hello" }) });
  assert.deepEqual(await r.response.json(), { echo: '{"q":"hello"}' });
  await assert.rejects(createPayer({ signer: Wallet.createRandom() }).pay(`${BASE}/post`, { method: "POST", body: new ReadableStream() }), { code: "BODY_NOT_REPLAYABLE" });
});

test("caps: above the per-call cap nothing is signed", async () => {
  const signer = Wallet.createRandom();
  let signed = 0;
  const spy = new Proxy(signer, { get: (t, k) => (k === "signTypedData" ? (...a) => { signed++; return t.signTypedData(...a); } : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const before = seen.length;
  await assert.rejects(createPayer({ signer: spy, maxPerCall: "0.50" }).pay(`${BASE}/dear`), { code: "ABOVE_CALL_CAP" });
  assert.equal(signed, 0);
  assert.equal(seen.length - before, 1, "only the unpaid request went out");
});

test("caps: the 24-hour cap counts every signed payment", async () => {
  const payer = createPayer({ signer: Wallet.createRandom(), maxPerCall: "0.05", maxPerDay: "0.12" });
  await payer.pay(`${BASE}/paid`);
  await payer.pay(`${BASE}/paid`);
  await assert.rejects(payer.pay(`${BASE}/paid`), { code: "ABOVE_DAY_CAP" });
  assert.equal((await payer.spent()).last24h, 0.1);
});

test("a refused payment throws, and still counts against the day until proven unused", async () => {
  const payer = createPayer({ signer: Wallet.createRandom(), maxPerDay: "0.05" });
  refuse = true;
  try {
    const err = await payer.pay(`${BASE}/paid`).then(() => null, (e) => e);
    assert.equal(err?.code, "PAYMENT_REFUSED");
    assert.match(err.message, /insufficient_funds/);
    assert.equal(err.response.status, 402);
  } finally { refuse = false; }
  const s = await payer.spent();
  assert.equal(s.entries[0].status, "refused");
  await assert.rejects(payer.pay(`${BASE}/paid`), { code: "ABOVE_DAY_CAP" });
});

test("no USDG offer: refused before signing; a free URL passes through", async () => {
  const payer = createPayer({ signer: Wallet.createRandom() });
  await assert.rejects(payer.pay(`${BASE}/base-only`), { code: "NO_USDG_OFFER" });
  const r = await payer.pay(`${BASE}/free`);
  assert.equal(r.response.status, 200);
  assert.equal(r.paid, 0);
  assert.equal((await payer.spent()).entries.length, 0);
});

test("quote reads the price and the caps without signing", async () => {
  const payer = createPayer({ signer: Wallet.createRandom(), maxPerCall: "0.04" });
  const q = await payer.quote(`${BASE}/paid`);
  assert.equal(q.price, 0.05);
  assert.equal(q.payable, false);
  assert.equal(q.payTo, SELLER);
  assert.equal((await payer.spent()).entries.length, 0);
});

test("a file ledger keeps the daily cap across restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "x402-ledger-"));
  try {
    const signer = Wallet.createRandom();
    const ledger = fileLedger(join(dir, "spent.json"));
    await createPayer({ signer, ledger, maxPerDay: "0.05" }).pay(`${BASE}/paid`);
    await assert.rejects(createPayer({ signer, ledger: fileLedger(join(dir, "spent.json")), maxPerDay: "0.05" }).pay(`${BASE}/paid`), { code: "ABOVE_DAY_CAP" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("concurrent calls cannot overshoot the day", async () => {
  const payer = createPayer({ signer: Wallet.createRandom(), maxPerDay: "0.10", ledger: memoryLedger() });
  const results = await Promise.allSettled([1, 2, 3, 4].map(() => payer.pay(`${BASE}/paid`)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "ABOVE_DAY_CAP"));
});

test("the paywall refuses a payment made for other terms", async () => {
  const signer = Wallet.createRandom();
  const r402 = await fetch(`${BASE}/paid`);
  const terms = (await r402.json()).accepts[0];
  const { newAuthorization, signAuthorization } = await import("./index.mjs");
  const a = newAuthorization({ from: signer.address, to: SELLER, value: 1n });
  const bad = { x402Version: 2, accepted: { ...terms, amount: "1" }, payload: { authorization: a, signature: await signAuthorization(signer, a) } };
  const r = await fetch(`${BASE}/paid`, { headers: { [HEADER.signature]: encodeHeader(bad) } });
  assert.equal(r.status, 402);
  assert.equal((await r.json()).error, "payment_does_not_match_terms");
  const r2 = await fetch(`${BASE}/paid`, { headers: { [HEADER.payment]: "%%%not-base64%%%" } });
  assert.equal(r2.status, 402);
});
