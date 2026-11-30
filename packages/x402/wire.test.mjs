// Offline: the x402 wire format, amounts, EIP-3009 signing and the public-https guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet, TypedDataEncoder, id } from "ethers";
import {
  USDG, DOMAIN, DOMAIN_SEPARATOR, NETWORK, TRANSFER_TYPES, toAtomic, fromAtomic, encodeHeader, decodeHeader, readPaymentRequired,
  usdgOffers, offerProblem, whyNoUsdg, buildPayment, readPayment, readSettlement, newAuthorization, signAuthorization,
  recoverAuthorizer, authorizationShapeProblem, isEoaSignature, checkPublicHttps, isPrivateIp, usdgRequirement, asV1,
} from "./index.mjs";

const PAY_TO = "0x00000000000000000000000000000000000000A1";
const usdgOffer = (amount = "5000", extra = { name: "Global Dollar", version: "1" }) => ({ scheme: "exact", network: "eip155:4663", amount, asset: USDG.address, payTo: PAY_TO, maxTimeoutSeconds: 300, extra });
const baseOffer = { scheme: "exact", network: "eip155:8453", amount: "5000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };

test("amounts: numbers and strings are USDG, bigints are base units", () => {
  assert.equal(toAtomic("0.10"), 100000n);
  assert.equal(toAtomic("$1.5"), 1500000n);
  assert.equal(toAtomic(2), 2000000n);
  assert.equal(toAtomic("3 USDG"), 3000000n);
  assert.equal(toAtomic(42n), 42n);
  assert.equal(fromAtomic(1234567n), 1.234567);
  for (const bad of ["abc", "-1", "0.0000001", "", "1e3"]) assert.throws(() => toAtomic(bad), { code: "BAD_AMOUNT" });
});

test("the EIP-712 domain hashes to the DOMAIN_SEPARATOR USDG returns on chain", () => {
  assert.equal(TypedDataEncoder.hashDomain(DOMAIN), DOMAIN_SEPARATOR);
  const typeString = "TransferWithAuthorization(" + TRANSFER_TYPES.TransferWithAuthorization.map((f) => `${f.type} ${f.name}`).join(",") + ")";
  assert.equal(id(typeString), "0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267"); // TRANSFER_WITH_AUTHORIZATION_TYPEHASH() on chain
});

test("headers round-trip, base64url included", () => {
  const obj = { a: 1, b: "two", c: [true] };
  assert.deepEqual(decodeHeader(encodeHeader(obj)), obj);
  const url = encodeHeader(obj).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assert.deepEqual(decodeHeader(url), obj);
  assert.throws(() => decodeHeader(""));
  assert.throws(() => decodeHeader(Buffer.from("[1,2]").toString("base64").replace("WzEsMl0=", "MQ==")));
});

test("a v2 402 is read from its PAYMENT-REQUIRED header", () => {
  const doc = { x402Version: 2, error: "Payment required", resource: { url: "https://seller.example/api", description: "x" }, accepts: [baseOffer, usdgOffer()] };
  const r = readPaymentRequired({ headers: new Headers({ "payment-required": encodeHeader(doc) }), bodyText: "" });
  assert.equal(r.x402Version, 2);
  assert.equal(r.accepts.length, 2);
  assert.equal(r.accepts[1].network, NETWORK);
  assert.equal(r.accepts[1].resource, "https://seller.example/api");
  const offers = usdgOffers(r.accepts);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].amount, "5000");
});

test("a v1 402 is read from its body; the legacy network name maps to eip155:4663", () => {
  const body = JSON.stringify({ x402Version: 1, error: "X-PAYMENT header is required", accepts: [{ scheme: "exact", network: "robinhood", maxAmountRequired: "10000", resource: "https://s.example/r", payTo: PAY_TO, asset: USDG.address, maxTimeoutSeconds: 60, extra: { name: "Global Dollar", version: "1" } }] });
  const r = readPaymentRequired({ headers: {}, bodyText: body });
  assert.equal(r.x402Version, 1);
  assert.equal(r.accepts[0].amount, "10000");
  assert.equal(r.accepts[0].network, NETWORK);
  assert.equal(r.accepts[0].networkAsSent, "robinhood");
  assert.equal(usdgOffers(r.accepts).length, 1);
  // some sellers name the list paymentRequirements
  const r2 = readPaymentRequired({ bodyText: JSON.stringify({ x402Version: 1, paymentRequirements: [{ ...usdgOffer(), amount: undefined, maxAmountRequired: "7" }] }) });
  assert.equal(r2.accepts[0].amount, "7");
  assert.equal(readPaymentRequired({ bodyText: "not json" }), null);
  assert.equal(readPaymentRequired({ bodyText: JSON.stringify({ hello: 1 }) }), null);
});

test("only exact USDG on 4663 by EIP-3009 is payable, cheapest first", () => {
  const mk = (o) => ({ ...usdgOffer(), ...o, network: "eip155:4663", networkAsSent: "eip155:4663" });
  const ok = [mk({ amount: "9000" }), mk({ amount: "3000" })];
  const bad = [
    mk({ scheme: "upto" }),
    mk({ asset: "0x020bfC650A365f8BB26819deAAbF3E21291018b4" }),
    mk({ extra: { assetTransferMethod: "permit2" } }),
    mk({ payTo: "0x0000000000000000000000000000000000000000" }),
    mk({ payTo: USDG.address }),
    mk({ amount: "0" }),
    mk({ amount: "1.5" }),
    { ...mk({}), network: "eip155:8453", networkAsSent: "eip155:8453" },
  ];
  const picked = usdgOffers([...bad, ...ok]);
  assert.deepEqual(picked.map((o) => o.amount), ["3000", "9000"]);
  for (const b of bad) assert.notEqual(offerProblem(b), "");
  assert.match(offerProblem(mk({}), { payTo: "0x00000000000000000000000000000000000000B2" }), /listed/);
  assert.match(offerProblem(mk({ amount: "600000000" }), { maxAmount: toAtomic("500") }), /limit/);
  assert.match(whyNoUsdg(bad), /no offer in exact USDG/);
});

test("EIP-3009: sign, recover, and refuse a tampered authorization", async () => {
  const w = Wallet.createRandom();
  const a = newAuthorization({ from: w.address, to: PAY_TO, value: 5000n, validSeconds: 120, now: 1_800_000_000 });
  assert.equal(a.validAfter, String(1_800_000_000 - 300));
  assert.equal(a.validBefore, String(1_800_000_120));
  assert.equal(authorizationShapeProblem(a), "");
  const sig = await signAuthorization(w, a);
  assert.ok(isEoaSignature(sig));
  assert.equal(recoverAuthorizer(a, sig), w.address);
  assert.notEqual(recoverAuthorizer({ ...a, value: "5001" }, sig), w.address);
  assert.notEqual(recoverAuthorizer(a, sig, { ...DOMAIN, version: "2" }), w.address);
  assert.match(authorizationShapeProblem({ ...a, nonce: "0x12" }), /nonce/);
  assert.match(authorizationShapeProblem({ ...a, value: "-1" }), /value/);
});

test("payments are built in the version the seller asked for and read back", async () => {
  const w = Wallet.createRandom();
  const v2offer = readPaymentRequired({ bodyText: JSON.stringify({ x402Version: 2, accepts: [usdgOffer()] }) }).accepts[0];
  const a = newAuthorization({ from: w.address, to: PAY_TO, value: 5000n });
  const sig = await signAuthorization(w, a);
  const p2 = buildPayment({ offer: v2offer, authorization: a, signature: sig, resource: { url: "https://x.example" } });
  assert.equal(p2.x402Version, 2);
  assert.deepEqual(p2.accepted, v2offer.raw);
  const back = readPayment(decodeHeader(encodeHeader(p2)));
  assert.equal(back.network, NETWORK);
  assert.equal(back.authorization.nonce, a.nonce);
  const v1offer = readPaymentRequired({ bodyText: JSON.stringify({ x402Version: 1, accepts: [{ ...usdgOffer(), amount: undefined, maxAmountRequired: "5000", network: "robinhood" }] }) }).accepts[0];
  const p1 = buildPayment({ offer: v1offer, authorization: a, signature: sig });
  assert.deepEqual(Object.keys(p1).sort(), ["network", "payload", "scheme", "x402Version"]);
  assert.equal(p1.network, "robinhood");
  assert.equal(readPayment(p1).network, NETWORK);
  assert.equal(readPayment({ x402Version: 2 }), null);
  assert.deepEqual(readSettlement(new Headers({ "x-payment-response": encodeHeader({ success: true, transaction: "0xabc" }) })), { success: true, transaction: "0xabc" });
});

test("merchant terms are USDG on 4663 with the token's domain", () => {
  const r = usdgRequirement({ price: "0.05", payTo: PAY_TO, description: "one report" });
  assert.deepEqual({ scheme: r.scheme, network: r.network, amount: r.amount, asset: r.asset }, { scheme: "exact", network: NETWORK, amount: "50000", asset: USDG.address });
  assert.deepEqual(r.extra, { name: "Global Dollar", version: "1", assetTransferMethod: "eip3009" });
  assert.equal(asV1(r, "https://x.example/r").maxAmountRequired, "50000");
  assert.throws(() => usdgRequirement({ price: "0.05", payTo: "nope" }), { code: "BAD_PAYTO" });
  assert.throws(() => usdgRequirement({ price: "0", payTo: PAY_TO }), { code: "BAD_PRICE" });
});

test("the probe guard takes public https only", async () => {
  const pub = async () => [{ address: "93.184.216.34", family: 4 }];
  const priv = async () => [{ address: "10.0.0.7", family: 4 }];
  assert.equal((await checkPublicHttps("https://seller.example/api", { resolve: pub })).ok, true);
  assert.equal((await checkPublicHttps("https://seller.example/api", { resolve: priv })).ok, false);
  for (const u of ["http://seller.example/", "https://user:pw@seller.example/", "https://seller.example:8443/", "https://localhost/", "https://127.0.0.1/", "https://[::1]/", "https://box.internal/", "ftp://x.example/", "nope"]) {
    assert.equal((await checkPublicHttps(u, { resolve: pub })).ok, false, u);
  }
  for (const ip of ["10.1.2.3", "172.20.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "93.184.216.34", "2606:4700::1111"]) assert.equal(isPrivateIp(ip), false, ip);
});
