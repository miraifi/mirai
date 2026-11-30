// The x402 wire format: the 402 terms (v1 in the body, v2 in the PAYMENT-REQUIRED header), the payment header a
// client sends back (v1 X-PAYMENT, v2 PAYMENT-SIGNATURE) and the settlement receipt (PAYMENT-RESPONSE).
import { isAddress, ZeroAddress } from "ethers";
import { NETWORK, NETWORK_ALIASES, USDG, sameAddress } from "./usdg.mjs";

export const HEADER = Object.freeze({
  required: "payment-required",
  signature: "payment-signature",   // v2
  payment: "x-payment",             // v1, and what many v2 sellers still read
  response: "payment-response",     // v2
  responseV1: "x-payment-response", // v1
});

const MAX_AMOUNT = (1n << 255n);

export function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
export function decodeHeader(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 65536) throw new Error("empty or oversized header");
  const s = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  const json = Buffer.from(s, "base64").toString("utf8");
  const out = JSON.parse(json);
  if (!out || typeof out !== "object") throw new Error("header is not a JSON object");
  return out;
}

const headerOf = (headers, name) => {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const v = headers[name] ?? headers[name.toLowerCase()] ?? Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
  return Array.isArray(v) ? v[0] : v ?? null;
};

export const canonicalNetwork = (n) => (NETWORK_ALIASES.includes(String(n || "").toLowerCase()) ? NETWORK : String(n || ""));

// One offer from a 402, in one shape whatever the version.
export function normalizeOffer(raw, version, resource) {
  if (!raw || typeof raw !== "object") return null;
  const amount = raw.amount ?? raw.maxAmountRequired ?? raw.price?.amount;
  return {
    x402Version: version,
    scheme: String(raw.scheme || ""),
    network: canonicalNetwork(raw.network),
    networkAsSent: String(raw.network || ""),
    amount: amount == null ? "" : String(amount),
    asset: typeof raw.asset === "string" ? raw.asset : raw.asset?.address || "",
    payTo: String(raw.payTo || ""),
    maxTimeoutSeconds: Number(raw.maxTimeoutSeconds) || 60,
    extra: raw.extra && typeof raw.extra === "object" ? raw.extra : {},
    resource: typeof raw.resource === "string" ? raw.resource : resource?.url || "",
    description: String(raw.description || resource?.description || ""),
    mimeType: String(raw.mimeType || resource?.mimeType || ""),
    raw,
  };
}

// Read the payment terms of a 402. Prefers the v2 header, falls back to the JSON body (v1, or v2 echoed there).
export function readPaymentRequired({ headers, bodyText } = {}) {
  let doc = null;
  const h = headerOf(headers, HEADER.required);
  if (h) { try { doc = decodeHeader(h); } catch { doc = null; } }
  if (!doc && bodyText) {
    try {
      const b = typeof bodyText === "string" ? JSON.parse(bodyText) : bodyText;
      if (b && typeof b === "object" && (Array.isArray(b.accepts) || Array.isArray(b.paymentRequirements))) doc = b;
    } catch { doc = null; }
  }
  if (!doc) return null;
  const list = Array.isArray(doc.accepts) ? doc.accepts : Array.isArray(doc.paymentRequirements) ? doc.paymentRequirements : [];
  const version = Number(doc.x402Version) || (list.some((r) => r && r.maxAmountRequired != null && r.amount == null) ? 1 : 2);
  const resource = doc.resource && typeof doc.resource === "object" ? doc.resource : typeof doc.resource === "string" ? { url: doc.resource } : null;
  return {
    x402Version: version,
    error: typeof doc.error === "string" ? doc.error : "",
    resource,
    accepts: list.map((r) => normalizeOffer(r, version, resource)).filter(Boolean),
    extensions: doc.extensions && typeof doc.extensions === "object" ? doc.extensions : null,
  };
}

// Why an offer cannot be paid in exact USDG on chain 4663 by EIP-3009, or "" when it can.
export function offerProblem(o, { asset = USDG.address, payTo = null, maxAmount = MAX_AMOUNT } = {}) {
  if (!o) return "no offer";
  if (o.scheme !== "exact") return `scheme ${o.scheme || "missing"}`;
  if (o.network !== NETWORK) return `network ${o.networkAsSent || "missing"}`;
  if (!sameAddress(o.asset, asset)) return "asset is not USDG";
  const method = String(o.extra?.assetTransferMethod || "eip3009").toLowerCase();
  if (method !== "eip3009") return `transfer method ${method}`;
  if (!isAddress(o.payTo) || sameAddress(o.payTo, ZeroAddress)) return "payTo is not an address";
  if (sameAddress(o.payTo, USDG.address)) return "payTo is the token itself";
  if (payTo && !sameAddress(o.payTo, payTo)) return "payTo differs from the listed address";
  if (!/^\d{1,78}$/.test(o.amount)) return "amount is not an integer";
  const a = BigInt(o.amount);
  if (a <= 0n) return "amount is zero";
  if (a > maxAmount) return "amount above the limit";
  return "";
}

// Offers a USDG wallet can pay on Robinhood Chain, cheapest first.
export function usdgOffers(accepts, opts = {}) {
  return (accepts || []).filter((o) => !offerProblem(o, opts)).sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : BigInt(a.amount) > BigInt(b.amount) ? 1 : 0));
}

export function whyNoUsdg(accepts, opts = {}) {
  if (!accepts?.length) return "the 402 lists no offers";
  const seen = [...new Set(accepts.map((o) => `${o.scheme || "?"} on ${o.networkAsSent || "?"}: ${offerProblem(o, opts)}`))];
  return `no offer in exact USDG on ${NETWORK} by EIP-3009 (${seen.slice(0, 6).join("; ")})`;
}

// The settlement receipt a seller sends with the paid response.
export function readSettlement(headers) {
  for (const name of [HEADER.response, HEADER.responseV1]) {
    const v = headerOf(headers, name);
    if (v) { try { return decodeHeader(v); } catch { return { undecodable: true }; } }
  }
  return null;
}

// The payment a client sends back, in the version the seller asked in.
export function buildPayment({ offer, authorization, signature, resource }) {
  const payload = { signature, authorization };
  if (offer.x402Version === 1) return { x402Version: 1, scheme: "exact", network: offer.networkAsSent || NETWORK, payload };
  const out = { x402Version: 2, accepted: offer.raw, payload };
  if (resource) out.resource = resource;
  return out;
}

// Pull the pieces out of a payment, whatever its version. Never throws.
export function readPayment(p) {
  if (!p || typeof p !== "object") return null;
  const version = Number(p.x402Version);
  const inner = p.payload && typeof p.payload === "object" ? p.payload : null;
  if (!inner) return null;
  const accepted = version === 2 && p.accepted && typeof p.accepted === "object" ? p.accepted : null;
  return {
    x402Version: version,
    scheme: String(accepted ? accepted.scheme : p.scheme || ""),
    network: canonicalNetwork(accepted ? accepted.network : p.network),
    accepted,
    signature: inner.signature,
    authorization: inner.authorization && typeof inner.authorization === "object" ? inner.authorization : null,
  };
}
