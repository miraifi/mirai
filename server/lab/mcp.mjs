// MIRAI Lab MCP server core: JSON-RPC 2.0 over HTTP POST at /lab/mcp. One tool per lab action. Tools read the lab's
// chain or return UNSIGNED transactions and typed data; the server holds no key and sends nothing.
import { ACTIONS, byName, runAction, inputSchema } from "./actions.mjs";
import { Refusal } from "./guards.mjs";
import { labConfig } from "./config.mjs";

export const SERVER_INFO = { name: "mirai-lab", title: "MIRAI Lab: ten draft ERCs for agent credit", version: "0.1.0" };
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const INSTRUCTIONS = `MIRAI Lab puts ten draft ERCs (ERC-8458 to ERC-8467) to use on the Robinhood Chain testnet (chain 46630) with test tokens of no value. Tools whose names start with prepare-like verbs return UNSIGNED transactions (to, data, value) for your own wallet: send them in order, then call tx_result with the hash to read the result back. "sign" tools return EIP-712 typed data to sign with eth_signTypedData_v4. Guards: at most 5 tUSDG moved or approved a step, exact approvals only, only the lab's own tokens and contracts, testnet only. Refusals come back as plain sentences. The drafts are under review.`;

const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
export const TOOLS = ACTIONS.map((a) => ({
  name: a.name,
  title: a.title,
  description: `${a.draft ? `ERC-${a.draft}. ` : ""}${a.summary}${a.kind === "tx" ? " Returns unsigned transactions; nothing is sent." : a.kind === "sign" ? " Returns typed data to sign; nothing is sent." : ""}`,
  inputSchema: inputSchema(a),
  annotations: { readOnlyHint: a.kind === "read", destructiveHint: false, openWorldHint: true },
}));

/** One JSON-RPC message in, one response out (null for a notification). */
export async function handleRpc(msg) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "invalid request");
  if (msg.id === undefined || msg.id === null) return null;
  switch (msg.method) {
    case "initialize": {
      const want = msg.params?.protocolVersion;
      return reply({ protocolVersion: PROTOCOL_VERSIONS.includes(want) ? want : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: TOOLS });
    case "resources/list": return reply({ resources: [] });
    case "prompts/list": return reply({ prompts: [] });
    case "tools/call": {
      const { name, arguments: args } = msg.params || {};
      if (!byName.has(name)) return fail(-32602, `unknown tool: ${name}`);
      try {
        const out = await runAction(name, args || {});
        const text = JSON.stringify(out, big, 2);
        return reply({ content: [{ type: "text", text: text.length > 60000 ? text.slice(0, 60000) + "\n…(truncated)" : text }], structuredContent: JSON.parse(JSON.stringify(out, big)), isError: false });
      } catch (e) {
        const words = e instanceof Refusal ? e.message : `The lab could not do that: ${String(e?.shortMessage || e?.message || e).slice(0, 300)}`;
        return reply({ content: [{ type: "text", text: `Refused: ${words}` }], isError: true });
      }
    }
    default: return fail(-32601, `method not found: ${msg.method}`);
  }
}

/** A JSON-RPC body (one message or a batch) to the response body, or null when nothing needs an answer. */
export async function handleBody(body) {
  if (Array.isArray(body)) {
    if (!body.length) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "empty batch" } };
    const out = (await Promise.all(body.slice(0, 20).map(handleRpc))).filter(Boolean);
    return out.length ? out : null;
  }
  return handleRpc(body);
}

export function mcpInfo() {
  const c = labConfig();
  return { server: SERVER_INFO, transport: "streamable-http (POST JSON-RPC 2.0)", url: `${c.publicUrl}/lab/mcp`, tools: TOOLS.length, chainId: c.chainId,
    connect: { claudeCode: `claude mcp add --transport http mirai-lab ${c.publicUrl}/lab/mcp` } };
}
