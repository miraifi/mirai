// Hosted MIRAI MCP over streamable HTTP: POST https://miraifi.family/mcp (also https://mcp.miraifi.family/ and /mcp).
// The data-only edition is at /mcp/data (server/mcp-data.mjs). Stateless, read-only, no key. The tools are the same module the npm package @miraifi/mcp runs over stdio.
import { handleRpc, SERVER_INFO, TOOLS } from "../packages/mcp/core.mjs";
import { handleDataRpc, DATA_INFO, DATA_TOOLS } from "./mcp-data.mjs";

const hits = new Map();
const limited = (ip) => { const now = Date.now(), w = (hits.get(ip) || []).filter((t) => now - t < 60_000); w.push(now); hits.set(ip, w); if (hits.size > 5000) hits.clear(); return w.length > 120; };
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, GET, OPTIONS", "access-control-allow-headers": "content-type, accept, mcp-session-id, mcp-protocol-version, authorization", "access-control-expose-headers": "mcp-session-id" };

const isData = (p) => p === "/mcp/data" || p === "/mcp/data/";

export function isMcpRequest(req, url) {
  const host = String(req.headers.host || "").split(":")[0].toLowerCase();
  return url.pathname === "/mcp" || url.pathname === "/mcp/" || isData(url.pathname) || (host.startsWith("mcp.") && (url.pathname === "/" || url.pathname === ""));
}

export async function handleMcpHttp(req, res, { port }) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  const json = (code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...extra }); res.end(obj == null ? "" : JSON.stringify(obj)); };
  const data = isData(new URL(req.url, "http://x").pathname), [info, tools, rpc, at] = data ? [DATA_INFO, DATA_TOOLS, handleDataRpc, "/mcp/data"] : [SERVER_INFO, TOOLS, handleRpc, "/mcp"];
  if (req.method === "OPTIONS") { res.writeHead(204, CORS); res.end(); return; }
  if (req.method === "GET") {
    if (String(req.headers.accept || "").includes("text/event-stream")) return json(405, null, { allow: "POST" });
    return json(200, { ...info, transport: "streamable-http", endpoint: "POST this URL with JSON-RPC 2.0", tools: tools.map((t) => t.name), connect: `claude mcp add --transport http mirai https://miraifi.family${at}` });
  }
  if (req.method !== "POST") return json(405, null, { allow: "POST, GET, OPTIONS" });
  if (limited(ip)) return json(429, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "slow down" } });
  let body = "";
  try { for await (const ch of req) { body += ch; if (body.length > 1_000_000) throw new Error("too big"); } }
  catch { return json(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } }); }
  let msg; try { msg = JSON.parse(body); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  const ctx = { apiUrl: `http://127.0.0.1:${port}` };
  const batch = Array.isArray(msg) ? msg : [msg];
  if (batch.length > 20) return json(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch too large" } });
  const out = (await Promise.all(batch.map((m) => rpc(m, ctx)))).filter(Boolean);
  if (!out.length) { res.writeHead(202, CORS); res.end(); return; }   // only notifications
  return json(200, Array.isArray(msg) ? out : out[0]);
}
