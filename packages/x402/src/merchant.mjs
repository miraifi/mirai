// The selling side: answer 402 with terms in USDG on Robinhood Chain, then verify and settle the payment through
// a facilitator (MIRAI's at https://miraifi.family/x402 by default, or any facilitator that speaks the x402 HTTP API).
import { JsonRpcProvider, isAddress, zeroPadValue } from "ethers";
import { USDG, NETWORK, CHAIN_ID, RPC_URL, FACILITATOR_URL, TOPICS, X402Error, toAtomic, sameAddress } from "./usdg.mjs";
import { HEADER, encodeHeader, decodeHeader, readPayment } from "./wire.mjs";

// ── facilitator client
export function facilitatorClient({ url = FACILITATOR_URL, headers = {}, fetchImpl = globalThis.fetch, timeoutMs = 45_000 } = {}) {
  const root = String(url).replace(/\/+$/, "");
  const call = async (path, body) => {
    const r = await fetchImpl(root + path, {
      method: body ? "POST" : "GET",
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, ...j };
  };
  return {
    url: root,
    supported: () => call("/supported"),
    verify: (paymentPayload, paymentRequirements) => call("/verify", { x402Version: paymentPayload?.x402Version ?? 2, paymentPayload, paymentRequirements }),
    settle: (paymentPayload, paymentRequirements) => call("/settle", { x402Version: paymentPayload?.x402Version ?? 2, paymentPayload, paymentRequirements }),
  };
}

// ── terms
/** x402 v2 terms for one price in USDG. price: number/string = USDG ("0.05", "$0.05"), bigint = atomic. */
export function usdgRequirement({ price, payTo, maxTimeoutSeconds = 120, resource, description, mimeType } = {}) {
  if (!isAddress(payTo)) throw new X402Error("BAD_PAYTO", "payTo must be the address that receives the USDG");
  const amount = toAtomic(price);
  if (amount <= 0n) throw new X402Error("BAD_PRICE", "price must be above zero");
  const r = { scheme: "exact", network: NETWORK, amount: amount.toString(), asset: USDG.address, payTo, maxTimeoutSeconds: Math.floor(maxTimeoutSeconds), extra: { name: USDG.name, version: USDG.version, assetTransferMethod: "eip3009" } };
  if (resource) r.resource = String(resource);
  if (description) r.description = String(description);
  if (mimeType) r.mimeType = String(mimeType);
  return r;
}

// the same terms in the v1 shape, for a client that paid with a v1 X-PAYMENT
export function asV1(req, resource) {
  return { scheme: "exact", network: NETWORK, maxAmountRequired: req.amount, resource: req.resource || resource || "", description: req.description || "", mimeType: req.mimeType || "application/json", payTo: req.payTo, maxTimeoutSeconds: req.maxTimeoutSeconds, asset: req.asset, extra: { name: USDG.name, version: USDG.version } };
}

export function paymentRequiredBody(req, { resource, error = "Payment required" } = {}) {
  return { x402Version: 2, error, resource: { url: resource || req.resource || "", description: req.description || "", mimeType: req.mimeType || "application/json" }, accepts: [req] };
}

const EXPOSE = "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE";
function send402(res, req, resource, error) {
  const body = paymentRequiredBody(req, { resource, error });
  res.statusCode = 402;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("access-control-expose-headers", EXPOSE);
  res.setHeader(HEADER.required, encodeHeader(body));
  res.end(JSON.stringify(body));
}

// Does the offer the client says it accepted match ours? (v2 echoes it; v1 names scheme and network only.)
function sameTerms(p, req) {
  if (p.scheme !== "exact" || p.network !== NETWORK) return false;
  if (!p.accepted) return true;
  const a = p.accepted;
  return String(a.amount ?? a.maxAmountRequired) === req.amount && sameAddress(a.asset, req.asset) && sameAddress(a.payTo, req.payTo);
}

/**
 * A paywall for node:http, Express or Connect.
 *   const gate = paywall({ price: "0.05", payTo, description });
 *   Express:   app.get("/report", gate, (req, res) => res.json(...))
 *   node:http: if (await gate.check(req, res)) { ...serve... }
 * On success it sets PAYMENT-RESPONSE (and X-PAYMENT-RESPONSE) and puts { payer, amount, transaction } on req.x402.
 */
export function paywall(o = {}) {
  const fac = typeof o.facilitator === "object" && o.facilitator?.verify ? o.facilitator : facilitatorClient({ url: o.facilitator || FACILITATOR_URL, headers: o.facilitatorHeaders, fetchImpl: o.fetchImpl });
  const base = usdgRequirement({ price: o.price, payTo: o.payTo, maxTimeoutSeconds: o.maxTimeoutSeconds, description: o.description, mimeType: o.mimeType });
  const resourceOf = typeof o.resource === "function" ? o.resource : (req) => o.resource || `${req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http")}://${req.headers.host || "localhost"}${req.originalUrl || req.url || "/"}`;
  const confirm = o.confirm ? (typeof o.confirm === "object" ? o.confirm : {}) : null;

  async function check(req, res) {
    const resource = resourceOf(req);
    const reqTerms = { ...base, resource };
    const raw = req.headers[HEADER.signature] || req.headers[HEADER.payment];
    if (!raw) { send402(res, reqTerms, resource); return false; }
    let payment;
    try { payment = decodeHeader(String(raw)); } catch { send402(res, reqTerms, resource, "invalid_payment_header"); return false; }
    const p = readPayment(payment);
    if (!p || !sameTerms(p, reqTerms)) { send402(res, reqTerms, resource, "payment_does_not_match_terms"); return false; }
    const terms = p.x402Version === 1 ? asV1(reqTerms, resource) : reqTerms;

    let v;
    try { v = await fac.verify(payment, terms); } catch (e) { v = { isValid: false, invalidReason: "facilitator_unreachable" }; }
    if (!v?.isValid) { send402(res, reqTerms, resource, v?.invalidReason || "payment_invalid"); return false; }
    let s;
    try { s = await fac.settle(payment, terms); } catch (e) { s = { success: false, errorReason: "facilitator_unreachable" }; }
    if (!s?.success) { send402(res, reqTerms, resource, s?.errorReason || "settlement_failed"); return false; }
    if (confirm) {
      const c = await confirmSettlement({ transaction: s.transaction, payer: p.authorization?.from, payTo: reqTerms.payTo, amount: reqTerms.amount, nonce: p.authorization?.nonce, ...confirm });
      if (!c.ok && c.reason !== "unreadable") { send402(res, reqTerms, resource, "settlement_moved_nothing"); return false; }
    }
    const receipt = encodeHeader({ success: true, transaction: s.transaction, network: NETWORK, payer: s.payer || p.authorization?.from });
    res.setHeader(HEADER.response, receipt);
    res.setHeader(HEADER.responseV1, receipt);
    res.setHeader("access-control-expose-headers", EXPOSE);
    req.x402 = { payer: s.payer || p.authorization?.from, amount: reqTerms.amount, transaction: s.transaction, network: NETWORK };
    if (typeof o.onPaid === "function") { try { o.onPaid(req.x402); } catch {} }
    return true;
  }

  const middleware = (req, res, next) => { check(req, res).then((ok) => { if (ok) next(); }, (e) => { if (typeof next === "function") next(e); else { res.statusCode = 500; res.end(); } }); };
  middleware.check = check;
  middleware.requirement = base;
  return middleware;
}

// ── defense in depth: read the settlement's receipt and check USDG itself logged the payment
const pad = (a) => zeroPadValue(String(a).toLowerCase(), 32);
export async function confirmSettlement({ transaction, payer, payTo, amount, nonce, provider, rpcUrl = RPC_URL, waitMs = 3000 }) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(transaction || ""))) return { ok: false, reason: "no_transaction" };
  const p = provider || new JsonRpcProvider(rpcUrl, CHAIN_ID, { staticNetwork: true });
  let rc;
  try { rc = await Promise.race([p.getTransactionReceipt(transaction), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), waitMs))]); }
  catch { return { ok: false, reason: "unreadable" }; }
  if (!rc) return { ok: false, reason: "unreadable" };
  if (rc.status !== 1) return { ok: false, reason: "reverted" };
  const logs = rc.logs.filter((l) => sameAddress(l.address, USDG.address));
  const used = logs.some((l) => l.topics[0] === TOPICS.AuthorizationUsed && l.topics[1] === pad(payer) && (!nonce || l.topics[2] === String(nonce).toLowerCase()));
  const moved = logs.some((l) => l.topics[0] === TOPICS.Transfer && l.topics[1] === pad(payer) && l.topics[2] === pad(payTo) && BigInt(l.data) === BigInt(amount));
  return used && moved ? { ok: true } : { ok: false, reason: "moved_nothing" };
}
