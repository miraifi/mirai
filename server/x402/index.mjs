// x402 on MIRAI (M4): the facilitator (/x402/supported, /x402/verify, /x402/settle, /x402/health), the seller
// directory (/api/sellers) and the x402 income reader that feeds the MIRAI Score (incomeFor()).
//   await initX402(dataDir)                      once, at start
//   if (await handleX402(req, res, url, send)) return true;   in the API router, before its own routes
import { createFacilitator } from "./facilitator.mjs";
import { createSellerDirectory } from "./sellers.mjs";
import { createIncomeReader } from "./income.mjs";
import { defaultChain } from "./rpc.mjs";

let FAC = null, SELLERS = null, INCOME = null;

/**
 * @param {string} dataDir
 * @param {{ chain?: object, keyFile?: string, sellers?: boolean|object, income?: boolean|object, agents?: Function, limits?: object }} [opts]
 */
export async function initX402(dataDir, opts = {}) {
  const chain = opts.chain || (await defaultChain());
  FAC = createFacilitator({ chain, dataDir, keyFile: opts.keyFile ?? process.env.FACILITATOR_KEY_FILE, limits: opts.limits });
  SELLERS = createSellerDirectory({ dataDir, ...(typeof opts.sellers === "object" ? opts.sellers : {}) });
  INCOME = createIncomeReader({ chain, dataDir, agents: opts.agents, ...(typeof opts.income === "object" ? opts.income : {}) });
  if (opts.sellers !== false && process.env.X402_SELLERS !== "off") SELLERS.start();
  if (opts.income !== false && process.env.X402_INCOME !== "off") INCOME.start();
  return { facilitator: FAC, sellers: SELLERS, income: INCOME };
}

export const incomeFor = () => (INCOME ? INCOME.incomeFor() : {});
export const x402Wallets = () => (INCOME ? INCOME.walletsFor() : {});

// a seller whose payTo is a MIRAI agent's payment wallet or owner carries that agent's MIRAI Score, so a buyer sees
// the seller's repayment record before paying (figures only; the seller's own text stays under `untrusted`)
async function withScores(out) {
  try {
    const [{ knownAgentIds, agentView }, { scoreOf }] = await Promise.all([import("../pool.mjs"), import("../records.mjs")]);
    const w = x402Wallets(), by = new Map();
    for (const id of knownAgentIds()) {
      const v = agentView(id);
      if (v?.isSponsor) continue;
      for (const a of [w[id], v?.owner]) if (a && !by.has(String(a).toLowerCase())) by.set(String(a).toLowerCase(), id);
    }
    for (const it of out.items || []) {
      const id = by.get(String(it.payTo || it.listedPayTo || "").toLowerCase());
      if (id == null) continue;
      const r = scoreOf(id);
      if (!r || r.unknown) continue;
      it.miraiAgent = { agent: id, score: Math.round(r.score), floor: r.defaulted ? "defaulted" : r.floor, page: `https://miraifi.family/agent/${id}`, score_api: `https://miraifi.family/api/score?agent=${id}` };
    }
    out.scoreNote = "miraiAgent: the seller's payTo is a MIRAI agent's payment wallet or owner; its MIRAI Score counts only money others put at risk on it, repaid on time. Figures, not an endorsement.";
  } catch {}
  return out;
}

// ── per-IP limits for the facilitator (the site's own limiter still applies in front of /api/*)
const hits = new Map();
function tooMany(req, bucket, perMinute) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "?";
  const k = `${bucket}|${ip}`, now = Date.now();
  const list = (hits.get(k) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(k, list);
  if (hits.size > 20_000) hits.clear();
  return list.length > perMinute;
}

async function jsonBody(req, max = 16_384) {
  let b = "";
  for await (const ch of req) { b += ch; if (b.length > max) throw Object.assign(new Error("body too large"), { status: 413 }); }
  try { return JSON.parse(b || "{}"); } catch { throw Object.assign(new Error("body is not JSON"), { status: 400 }); }
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "600" };
const num = (v, d) => (v == null || v === "" ? d : Number.isFinite(Number(v)) ? Number(v) : d);

export async function handleX402(req, res, url, send) {
  const p = url.pathname;
  const fac = p === "/x402/supported" || p === "/x402/verify" || p === "/x402/settle" || p === "/x402/health";
  if (!fac && p !== "/api/sellers" && p !== "/api/x402/income") return false;
  if (req.method === "OPTIONS") { res.writeHead(204, CORS); res.end(); return true; }
  if (!FAC) { send(res, 503, { error: "x402 is starting" }); return true; }
  try {
    if (p === "/x402/supported") { send(res, 200, FAC.supported(), "public, max-age=60"); return true; }
    if (p === "/x402/health") { send(res, 200, await FAC.health()); return true; }
    if (p === "/x402/verify") {
      if (req.method !== "POST") { send(res, 405, { error: "POST a JSON body { x402Version, paymentPayload, paymentRequirements }" }); return true; }
      if (tooMany(req, "verify", 120)) { send(res, 429, { isValid: false, invalidReason: "rate_limited", payer: "" }); return true; }
      const body = await jsonBody(req);
      send(res, 200, await FAC.verify(body));
      return true;
    }
    if (p === "/x402/settle") {
      if (req.method !== "POST") { send(res, 405, { error: "POST a JSON body { x402Version, paymentPayload, paymentRequirements }" }); return true; }
      if (tooMany(req, "settle", 30)) { send(res, 429, { success: false, errorReason: "rate_limited", payer: "", transaction: "", network: "eip155:4663" }); return true; }
      const body = await jsonBody(req);
      const r = await FAC.settle(body);
      send(res, r.status, r.body);
      return true;
    }
    if ((p === "/api/sellers" || p === "/api/x402/income") && tooMany(req, "read", 240)) { send(res, 429, { error: "slow down" }); return true; }
    if (p === "/api/sellers") {
      const q = url.searchParams;
      const out = SELLERS.query({ q: q.get("q") || "", max: q.has("max") ? num(q.get("max"), null) : null, method: q.get("method") || "", all: q.get("all") === "1", limit: num(q.get("limit"), 50), offset: num(q.get("offset"), 0) });
      send(res, 200, await withScores(out), "public, max-age=60");
      return true;
    }
    if (p === "/api/x402/income") {
      const id = parseInt(url.searchParams.get("agent"), 10);
      if (!(id >= 0)) { send(res, 200, { status: INCOME.status(), howTo: "?agent=<id> for one agent's x402 income" }); return true; }
      const r = INCOME.agentIncome(id);
      send(res, r ? 200 : 404, r ? { ...r, status: INCOME.status() } : { error: "not a MIRAI agent, or its wallet is not read yet", agent: id });
      return true;
    }
  } catch (e) {
    if (e?.status) { send(res, e.status, { error: e.message }); return true; }
    console.error("[x402]", p, e?.message || e);
    send(res, 500, { error: "internal" });
    return true;
  }
  return false;
}
