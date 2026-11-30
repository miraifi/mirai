// The facilitator against a local anvil (port 8550, chain id 4663, USDG stand-in at the USDG address), through its
// HTTP routes on port 9330, with a paywalled endpoint and the @miraifi/x402 payer on the other side.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet, Interface, Signature } from "ethers";
import { startAnvil, anvilBin } from "../../packages/x402/testkit/anvil.mjs";
import { createPayer, paywall, newAuthorization, signAuthorization, encodeHeader, NETWORK, USDG, USDG_ABI, confirmSettlement } from "../../packages/x402/index.mjs";
import { initX402, handleX402 } from "./index.mjs";
import { createFacilitator, loadGasWallet, judgeReceipt } from "./facilitator.mjs";
import { chainFromUrl } from "./rpc.mjs";

const HAVE = Boolean(anvilBin());
const PORT = 9330, BASE = `http://127.0.0.1:${PORT}`;
const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" }); res.end(JSON.stringify(obj)); };
let A, server, dir, gas, seller, chain, gate;
const post = (path, body) => fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));

function terms(amount, payTo, extra = {}) {
  return { scheme: "exact", network: NETWORK, amount: String(amount), asset: USDG.address, payTo, maxTimeoutSeconds: 120, extra: { name: "Global Dollar", version: "1" }, ...extra };
}
async function payment(signer, req, o = {}) {
  const now = Math.floor(Date.now() / 1000);
  const a = { ...newAuthorization({ from: signer.address, to: o.to || req.payTo, value: BigInt(o.value ?? req.amount), validSeconds: 120 }), ...(o.auth || {}) };
  const sig = await signAuthorization(o.signWith || signer, a);
  const paymentPayload = { x402Version: 2, accepted: o.accepted || req, payload: { authorization: a, signature: sig } };
  return { x402Version: 2, paymentPayload, paymentRequirements: req, now };
}

before(async () => {
  A = await startAnvil();
  if (!A) return;
  dir = await mkdtemp(join(tmpdir(), "x402-fac-"));
  gas = await A.wallet("5");
  seller = Wallet.createRandom().address;
  await writeFile(join(dir, "gas.json"), JSON.stringify({ address: gas.address, ["private" + "Key"]: gas.privateKey }));
  chain = chainFromUrl(A.url);
  await initX402(dir, { chain, keyFile: join(dir, "gas.json"), sellers: false, income: false });
  gate = paywall({ price: "0.25", payTo: seller, facilitator: `${BASE}/x402`, confirm: { provider: A.provider } });
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (await handleX402(req, res, url, send)) return;
    if (url.pathname === "/report") { if (await gate.check(req, res)) res.end(JSON.stringify({ report: 42 })); return; }
    send(res, 404, { error: "not found" });
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (A) await A.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("supported lists exact USDG on eip155:4663 and the gas wallet as signer", { skip: !HAVE && "anvil not installed" }, async () => {
  const r = await fetch(`${BASE}/x402/supported`).then((x) => x.json());
  assert.ok(r.kinds.some((k) => k.x402Version === 2 && k.scheme === "exact" && k.network === NETWORK && k.extra.asset === USDG.address && k.extra.name === "Global Dollar" && k.extra.version === "1"));
  assert.ok(r.kinds.some((k) => k.x402Version === 1));
  assert.deepEqual(r.signers[NETWORK], [gas.address]);
  const h = await fetch(`${BASE}/x402/health`).then((x) => x.json());
  assert.equal(h.settle, true);
  assert.equal(h.signer, gas.address);
});

test("an agent pays a paywalled endpoint end to end; USDG moves once", { skip: !HAVE && "anvil not installed" }, async () => {
  const agent = await A.wallet("0");
  await A.mint(agent.address, 1_000_000n);
  const payer = createPayer({ signer: agent, maxPerCall: "0.30", maxPerDay: "1" });
  const r = await payer.pay(`${BASE}/report`);
  assert.equal(r.response.status, 200);
  assert.deepEqual(await r.response.json(), { report: 42 });
  assert.equal(r.settlement.success, true);
  assert.match(r.settlement.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(await A.balance(agent.address), 750_000n);
  assert.equal(await A.balance(seller), 250_000n);
  const rc = await A.provider.getTransactionReceipt(r.settlement.transaction);
  assert.equal(rc.from, gas.address);
  assert.equal(judgeReceipt(rc, { from: agent.address, to: seller, value: 250_000n, nonce: r.nonce }), "moved");
  assert.deepEqual(await confirmSettlement({ transaction: r.settlement.transaction, payer: agent.address, payTo: seller, amount: "250000", nonce: r.nonce, provider: A.provider }), { ok: true });
  assert.equal((await confirmSettlement({ transaction: r.settlement.transaction, payer: agent.address, payTo: seller, amount: "250001", provider: A.provider })).ok, false);
});

test("one authorization settles once: a replayed payment is refused", { skip: !HAVE && "anvil not installed" }, async () => {
  const agent = await A.wallet("0");
  await A.mint(agent.address, 2_000_000n);
  const body = await payment(agent, terms(100_000, seller));
  const first = await post("/x402/settle", body);
  assert.equal(first.body.success, true, JSON.stringify(first.body));
  const again = await post("/x402/settle", body);
  assert.equal(again.body.success, false);
  assert.equal(again.body.errorReason, "invalid_transaction_state");
  const v = await post("/x402/verify", body);
  assert.equal(v.body.isValid, false);
  assert.equal(v.body.invalidReason, "invalid_transaction_state");
  // the same payment sent to the paywall as a header is refused too
  const r = await fetch(`${BASE}/report`, { headers: { "payment-signature": encodeHeader(body.paymentPayload) } });
  assert.equal(r.status, 402);
  assert.equal(await A.balance(agent.address), 1_900_000n);
});

test("verify refuses bad payments with the x402 reasons", { skip: !HAVE && "anvil not installed" }, async () => {
  const agent = await A.wallet("0");
  await A.mint(agent.address, 1_000_000n);
  const other = Wallet.createRandom();
  const now = Math.floor(Date.now() / 1000);
  const T = terms(50_000, seller);
  const cases = [
    ["invalid_exact_evm_payload_signature", await payment(agent, T, { signWith: other })],
    ["invalid_exact_evm_payload_authorization_value", await payment(agent, T, { value: 49_999 })],
    ["invalid_exact_evm_payload_recipient_mismatch", await payment(agent, T, { to: other.address })],
    ["invalid_exact_evm_payload_authorization_valid_before", await payment(agent, T, { auth: { validBefore: String(now - 5) } })],
    ["invalid_exact_evm_payload_authorization_valid_after", await payment(agent, T, { auth: { validAfter: String(now + 600) } })],
    ["insufficient_funds", await payment(agent, terms(2_000_000, seller))],
    ["invalid_payment_requirements", await payment(agent, terms(50_000, seller, { asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }))],
    ["invalid_network", await payment(agent, terms(50_000, seller, { network: "eip155:8453" }))],
    ["invalid_payment_requirements", await payment(agent, terms(10, seller))],
    ["invalid_payload", await payment(agent, T, { accepted: { ...T, amount: "1" } })],
    ["invalid_payload", await payment(agent, terms(50_000, agent.address))],
  ];
  for (const [reason, body] of cases) {
    const r = await post("/x402/verify", body);
    assert.equal(r.status, 200);
    assert.equal(r.body.isValid, false, reason);
    assert.equal(r.body.invalidReason, reason, `${reason}: got ${JSON.stringify(r.body)}`);
  }
  const ok = await post("/x402/verify", await payment(agent, T));
  assert.deepEqual(ok.body, { isValid: true, payer: agent.address });
  const v1 = await payment(agent, T);
  v1.x402Version = 1; v1.paymentPayload = { x402Version: 1, scheme: "exact", network: "robinhood", payload: v1.paymentPayload.payload };
  v1.paymentRequirements = { ...T, amount: undefined, maxAmountRequired: "50000", network: "robinhood" };
  assert.equal((await post("/x402/verify", v1)).body.isValid, true, "a v1 payment with the legacy network name");
  assert.equal((await post("/x402/verify", "{not json")).status, 400);
  assert.equal((await post("/x402/verify", { paymentPayload: {} })).body.invalidReason, "invalid_payment_requirements");
  assert.equal((await fetch(`${BASE}/x402/verify`)).status, 405);
  assert.equal(await A.balance(seller) >= 0n, true);
});

test("without a gas wallet, verify works and settle answers 503", { skip: !HAVE && "anvil not installed" }, async () => {
  const f = createFacilitator({ chain, log: { warn() {} } });
  const agent = await A.wallet("0");
  await A.mint(agent.address, 100_000n);
  const body = await payment(agent, terms(50_000, seller));
  assert.equal((await f.verify(body)).isValid, true);
  const s = await f.settle(body);
  assert.equal(s.status, 503);
  assert.equal(s.body.errorReason, "settlement_unavailable");
  assert.equal(await A.balance(agent.address), 100_000n);
  assert.deepEqual(f.supported().signers, {});
});

test("a key file whose key does not match its address is refused, and the key is never printed", { skip: !HAVE && "anvil not installed" }, async () => {
  const w = Wallet.createRandom();
  const file = join(dir, "bad.json");
  await writeFile(file, JSON.stringify({ address: Wallet.createRandom().address, ["private" + "Key"]: w.privateKey }));
  const lines = [];
  const log = { warn: (...a) => lines.push(a.join(" ")) };
  assert.equal(loadGasWallet(file, log), null);
  assert.equal(loadGasWallet(join(dir, "missing.json"), log), null);
  await writeFile(file, "{ broken");
  assert.equal(loadGasWallet(file, log), null);
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => !l.includes(w.privateKey.slice(2, 20))));
});

test("per-payer daily budget: the second settle of the day is rate limited", { skip: !HAVE && "anvil not installed" }, async () => {
  const f = createFacilitator({ chain, wallet: gas, limits: { settlesPerPayerPerDay: 1 } });
  const agent = await A.wallet("0");
  await A.mint(agent.address, 200_000n);
  assert.equal((await f.settle(await payment(agent, terms(50_000, seller)))).body.success, true);
  const second = await f.settle(await payment(agent, terms(50_000, seller)));
  assert.equal(second.status, 429);
  assert.equal(second.body.errorReason, "rate_limited");
  assert.equal(await A.balance(agent.address), 150_000n);
});

test("a transaction that succeeds but moves nothing is not a payment", { skip: !HAVE && "anvil not installed" }, async () => {
  const agent = await A.wallet("0");
  await A.mint(agent.address, 100_000n);
  const body = await payment(agent, terms(50_000, seller));
  assert.equal((await post("/x402/settle", body)).body.success, true);
  await A.quietReplay(true);
  try {
    const a = body.paymentPayload.payload.authorization, s = Signature.from(body.paymentPayload.payload.signature);
    const data = new Interface(USDG_ABI).encodeFunctionData("transferWithAuthorization", [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, s.v, s.r, s.s]);
    const tx = await A.admin.sendTransaction({ to: USDG.address, data });
    const rc = await tx.wait();
    assert.equal(rc.status, 1);
    assert.equal(judgeReceipt(rc, { ...a }), "moved_nothing");
  } finally { await A.quietReplay(false); }
});

test("routing: other paths are left alone, preflight is answered", { skip: !HAVE && "anvil not installed" }, async () => {
  const fake = { writeHead() {}, end() {} };
  assert.equal(await handleX402({ method: "GET", headers: {} }, fake, new URL("http://x/api/board"), send), false);
  assert.equal(await handleX402({ method: "GET", headers: {} }, fake, new URL("http://x/x402"), send), false);
  const r = await fetch(`${BASE}/x402/settle`, { method: "OPTIONS" });
  assert.equal(r.status, 204);
  const s = await fetch(`${BASE}/api/sellers`).then((x) => x.json());
  assert.equal(s.network, NETWORK);
  assert.ok(Array.isArray(s.items));
});
