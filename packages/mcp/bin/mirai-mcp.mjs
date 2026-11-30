#!/usr/bin/env node
// Local MIRAI MCP server over stdio (newline-delimited JSON-RPC). Add it to any MCP client:
//   { "command": "npx", "args": ["-y", "@miraifi/mcp"] }
// Optional env: MIRAI_API (default https://miraifi.family), MIRAI_RPC (default the public Robinhood Chain node).
import { createInterface } from "node:readline";
import { handleRpc } from "../core.mjs";

const ctx = { apiUrl: process.env.MIRAI_API, rpcUrl: process.env.MIRAI_RPC };
const write = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let pending = 0, closing = false;
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
  pending++;
  try {
    const batch = Array.isArray(msg) ? msg : [msg];
    const out = (await Promise.all(batch.map((m) => handleRpc(m, ctx)))).filter(Boolean);
    if (out.length) write(Array.isArray(msg) ? out : out[0]);
  } finally { pending--; if (closing && !pending) process.exit(0); }
});
rl.on("close", () => { closing = true; if (!pending) process.exit(0); });
process.on("uncaughtException", (e) => process.stderr.write(`mirai-mcp: ${e.message}\n`));
