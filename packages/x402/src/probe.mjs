// Ask an endpoint for its 402 without paying, and say whether a USDG wallet on Robinhood Chain could pay it.
// The probe sends no payment header, follows no redirect, reads at most a few hundred kilobytes, and refuses any
// address that is not public https (no private, loopback or link-local hosts), so a list cannot point it inward.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { USDG, toAtomic, fromAtomic, nowSeconds } from "./usdg.mjs";
import { readPaymentRequired, usdgOffers, whyNoUsdg } from "./wire.mjs";

export const PROBE_AGENT = "mirai-x402-probe/0.1 (+https://miraifi.family/x402)";
// a line lends at most 500 USDG; an offer above that is not payable from one
export const MAX_PROBE_PRICE = toAtomic("500");

function v4Private(ip) {
  const [a, b] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}
export function isPrivateIp(ip) {
  const kind = isIP(ip);
  if (kind === 4) return v4Private(ip);
  if (kind === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return v4Private(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s) || s.startsWith("64:ff9b:") || s.startsWith("2001:db8");
  }
  return true;
}

/** { ok, reason, url } — public https only: no credentials, port 443, a name that resolves to public addresses. */
export async function checkPublicHttps(input, { resolve = lookup } = {}) {
  let u;
  try { u = new URL(String(input)); } catch { return { ok: false, reason: "not a URL" }; }
  if (u.protocol !== "https:") return { ok: false, reason: "not https" };
  if (u.username || u.password) return { ok: false, reason: "credentials in the URL" };
  if (u.port && u.port !== "443") return { ok: false, reason: "port other than 443" };
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || /\.(localhost|local|internal|lan|home|arpa)$/.test(host) || !host.includes(".") && !isIP(host)) return { ok: false, reason: "not a public host name" };
  if (isIP(host)) return isPrivateIp(host) ? { ok: false, reason: "private address" } : { ok: true, url: u };
  try {
    const addrs = await resolve(host, { all: true, verbatim: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return { ok: false, reason: "resolves to a private address" };
  } catch { return { ok: false, reason: "does not resolve" }; }
  return { ok: true, url: u };
}

async function readCapped(res, max) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = []; let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel().catch(() => {}); break; }
      chunks.push(value);
    }
  } catch {}
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

/**
 * @returns {Promise<{ url, method, at, status, ok, reason, x402Version?, offer?: { amount, usdg, payTo, maxTimeoutSeconds, asset, network }, offers?: number }>}
 */
export async function probe402(url, { method = "GET", payTo = null, fetchImpl = globalThis.fetch, timeoutMs = 8000, maxBytes = 262_144, guard = checkPublicHttps, maxPrice = MAX_PROBE_PRICE } = {}) {
  const m = String(method).toUpperCase() === "POST" ? "POST" : "GET";
  const out = { url: String(url), method: m, at: nowSeconds(), status: 0, ok: false, reason: "" };
  if (guard) {
    const g = await guard(url);
    if (!g.ok) return { ...out, reason: `refused: ${g.reason}` };
  }
  let res;
  try {
    res = await fetchImpl(String(url), {
      method: m,
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": PROBE_AGENT, ...(m === "POST" ? { "content-type": "application/json" } : {}) },
      body: m === "POST" ? "{}" : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) { return { ...out, reason: e?.name === "TimeoutError" ? "timeout" : "unreachable" }; }
  out.status = res.status;
  if (res.status !== 402) { res.body?.cancel?.().catch(() => {}); return { ...out, reason: res.status >= 300 && res.status < 400 ? "redirect (not followed)" : `answered ${res.status}, not 402` }; }
  const terms = readPaymentRequired({ headers: res.headers, bodyText: await readCapped(res, maxBytes) });
  if (!terms) return { ...out, reason: "402 without x402 terms" };
  const opts = { asset: USDG.address, maxAmount: maxPrice };
  const any = usdgOffers(terms.accepts, opts);
  const good = payTo ? usdgOffers(terms.accepts, { ...opts, payTo }) : any;
  out.x402Version = terms.x402Version;
  out.offers = terms.accepts.length;
  if (!good.length) return { ...out, reason: any.length ? "pays an address other than the one listed" : whyNoUsdg(terms.accepts, opts) };
  const o = good[0];
  return { ...out, ok: true, reason: "", offer: { amount: o.amount, usdg: fromAtomic(o.amount), payTo: o.payTo, maxTimeoutSeconds: o.maxTimeoutSeconds, asset: o.asset, network: o.network }, description: o.description || terms.resource?.description || "" };
}

