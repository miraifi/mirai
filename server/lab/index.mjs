// MIRAI Lab HTTP entry. server.mjs calls initLab(dataDir) once and handleLab(req, res, url, send) for each request;
// handleLab answers /lab/api/*, /lab/openapi.json and /lab/mcp and returns true, or returns false for anything else
// (the lab pages are static files: public/lab.html and public/lab-<n>.html).
import { labConfig } from "./config.mjs";
import { ACTIONS, byName, runAction, describe } from "./actions.mjs";
import { Refusal } from "./guards.mjs";
import { simulate, txResult } from "./chain.mjs";
import { handleBody, mcpInfo } from "./mcp.mjs";
import { openapi } from "./openapi.mjs";
import { initDrip, drip, dripStatus } from "./drip.mjs";
import { DRAFTS, TOUR } from "./drafts.mjs";

const MAX_BODY = 64 * 1024;
const hits = new Map();

export async function initLab(dataDir, env = process.env) {
  await initDrip(dataDir, env);
  const c = labConfig(env);
  console.log(`[lab] chain ${c.chainId} (${c.chainName}); ${c.deployed ? "contracts found" : "contracts not deployed"}; writes ${c.writable ? "on" : "off: " + c.problems[0]}`);
}

const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, mcp-protocol-version, mcp-session-id" };
function defaultSend(res, code, obj, cache = "no-store") {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": cache, "x-content-type-options": "nosniff", ...cors });
  res.end(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

function ipOf(req) { return req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "?"; }
function limited(req, max = Number(process.env.LAB_RATE_PER_MIN || 120)) {
  const ip = ipOf(req), t = Date.now();
  const w = (hits.get(ip) || []).filter((x) => t - x < 60_000);
  w.push(t);
  hits.set(ip, w);
  if (hits.size > 5000) hits.clear();
  return w.length > max;
}
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const ch of req) { size += ch.length; if (size > MAX_BODY) throw new Refusal("The request body is too large."); chunks.push(ch); }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new Refusal("The request body must be JSON."); }
}
function queryArgs(url) {
  const o = {};
  for (const [k, v] of url.searchParams) o[k] = v;
  return o;
}

export async function handleLab(req, res, url, send) {
  const p = url.pathname;
  if (p !== "/lab/openapi.json" && p !== "/lab/mcp" && !p.startsWith("/lab/api/")) return false;
  const out = (code, obj, cache) => (send || defaultSend)(res, code, obj, cache);
  if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return true; }
  if (limited(req)) { out(429, { error: "refused", reason: "Too many requests from this address: wait a minute." }); return true; }
  try {
    if (p === "/lab/openapi.json") { out(200, openapi(), "public, max-age=300"); return true; }
    if (p === "/lab/mcp") {
      if (req.method !== "POST") { out(405, { error: "POST JSON-RPC 2.0 messages to this URL.", ...mcpInfo() }); return true; }
      const r = await handleBody(await body(req));
      if (r === null) { res.writeHead(202, cors); res.end(); return true; }
      out(200, r);
      return true;
    }
    const name = p.slice("/lab/api/".length);
    if (name === "config") {
      const c = labConfig();
      out(200, { chainId: c.chainId, chainName: c.chainName, rpc: c.rpc, explorer: c.explorer, writable: c.writable, problems: c.problems, deployed: c.deployed, contracts: c.contracts,
        guards: { stepCap: "5 tUSDG", decimals: 6, approvals: "exact", tokens: "lab-made only", writes: "testnet 46630 only" }, drip: dripStatus(), mcp: `${c.publicUrl}/lab/mcp`, openapi: `${c.publicUrl}/lab/openapi.json` });
      return true;
    }
    if (name === "drafts") { out(200, { drafts: DRAFTS, tour: TOUR }, "public, max-age=60"); return true; }
    if (name === "actions") { out(200, { actions: ACTIONS.map(describe) }, "public, max-age=60"); return true; }
    if (name === "tx") {
      const h = url.searchParams.get("hash") || "";
      if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Refusal("hash must be a transaction hash (0x + 64 hex).");
      out(200, await txResult(h));
      return true;
    }
    if (name === "simulate") {
      if (req.method !== "POST") throw new Refusal("POST { from, to, data, value } to simulate.");
      const b = await body(req);
      if (!/^0x[0-9a-fA-F]{40}$/.test(b.from || "") || !/^0x[0-9a-fA-F]{40}$/.test(b.to || "") || !/^0x[0-9a-fA-F]*$/.test(b.data || "")) throw new Refusal("from and to must be addresses and data hex.");
      out(200, await simulate(b));
      return true;
    }
    if (name === "drip") {
      if (req.method === "GET") { out(200, dripStatus(url.searchParams.get("address") || "")); return true; }
      if (limited(req, 10)) throw new Refusal("Too many drip requests from this address.", { status: 429 });
      out(200, await drip(await body(req), ipOf(req)));
      return true;
    }
    const a = byName.get(name);
    if (!a) { out(404, { error: "refused", reason: `There is no lab endpoint /lab/api/${name}. See /lab/openapi.json.` }); return true; }
    if (a.kind === "read" && req.method !== "GET") throw new Refusal(`${name} is a read: use GET with query parameters.`);
    if (a.kind !== "read" && req.method !== "POST") throw new Refusal(`${name} prepares transactions: POST a JSON body.`);
    const args = a.kind === "read" ? queryArgs(url) : await body(req);
    out(200, await runAction(name, args));
    return true;
  } catch (e) {
    if (e instanceof Refusal) { out(e.extra?.status || 422, { error: "refused", reason: e.message, ...(e.extra?.step ? { step: e.extra.step } : {}) }); return true; }
    console.error("[lab]", e?.shortMessage || e?.message || e);
    out(502, { error: "refused", reason: "The lab could not read its chain just now. Try again in a moment." });
    return true;
  }
}
