// /lab/openapi.json: the lab's HTTP API, generated from the same action list as the MCP tools.
import { ACTIONS, inputSchema } from "./actions.mjs";
import { labConfig } from "./config.mjs";

const refusal = { description: "Refused, with the reason in words.", content: { "application/json": { schema: { $ref: "#/components/schemas/Refusal" } } } };

export function openapi() {
  const c = labConfig();
  const paths = {
    "/lab/api/config": { get: { summary: "The lab's chain, contracts, guards and drip.", operationId: "config", responses: { 200: { description: "Config." } } } },
    "/lab/api/drafts": { get: { summary: "The ten drafts with their guided steps.", operationId: "drafts", responses: { 200: { description: "Drafts." } } } },
    "/lab/api/actions": { get: { summary: "Every action with its parameters.", operationId: "actions", responses: { 200: { description: "Actions." } } } },
    "/lab/api/tx": { get: { summary: "Read a transaction back: status, decoded events, ids created.", operationId: "tx", parameters: [{ name: "hash", in: "query", required: true, schema: { type: "string" } }], responses: { 200: { description: "Result." }, 422: refusal } } },
    "/lab/api/simulate": { post: { summary: "Simulate one unsigned transaction and say why it would fail.", operationId: "simulate", requestBody: { content: { "application/json": { schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, data: { type: "string" }, value: { type: "string" } }, required: ["from", "to", "data"] } } } }, responses: { 200: { description: "{ ok, reason }" } } } },
    "/lab/api/drip": {
      get: { summary: "Drip status and the message to sign.", operationId: "dripStatus", parameters: [{ name: "address", in: "query", schema: { type: "string" } }], responses: { 200: { description: "Status." } } },
      post: { summary: "Send a little test ETH to a wallet that signed the drip message (daily caps).", operationId: "drip", requestBody: { content: { "application/json": { schema: { type: "object", properties: { address: { type: "string" }, issuedAt: { type: "integer" }, signature: { type: "string" } }, required: ["address", "issuedAt", "signature"] } } } }, responses: { 200: { description: "Sent: the transaction hash." }, 422: refusal, 429: refusal, 503: refusal } },
    },
  };
  for (const a of ACTIONS) {
    const path = `/lab/api/${a.name}`;
    const op = { summary: a.title, description: `${a.draft ? `ERC-${a.draft}. ` : ""}${a.summary}`, operationId: a.name, tags: [a.draft ? `ERC-${a.draft}` : "lab"] };
    const schema = inputSchema(a);
    if (a.kind === "read") {
      op.parameters = Object.entries(schema.properties).map(([name, s]) => ({ name, in: "query", required: schema.required.includes(name), schema: { type: "string" }, description: s.description }));
      op.responses = { 200: { description: "Read from the chain." }, 422: refusal };
      paths[path] = { get: op };
    } else {
      op.requestBody = { required: true, content: { "application/json": { schema } } };
      op.responses = { 200: { description: a.kind === "sign" ? "EIP-712 typed data to sign; nothing sent." : "Unsigned transactions, in order; nothing sent.", content: { "application/json": { schema: { $ref: a.kind === "sign" ? "#/components/schemas/Sign" : "#/components/schemas/Prepared" } } } }, 422: refusal };
      paths[path] = { post: op };
    }
  }
  return {
    openapi: "3.1.0",
    info: { title: "MIRAI Lab API", version: "0.1.0", description: `Ten draft ERCs (ERC-8458 to ERC-8467) on the ${c.chainName} (chain ${c.chainId}), with test tokens of no value. Write actions return unsigned transactions for your own wallet, after the lab's guards: at most 5 tUSDG moved or approved a step, exact approvals, the lab's own tokens and contracts only, testnet only. The same actions are MCP tools at /lab/mcp. The drafts are under review.` },
    servers: [{ url: c.publicUrl }],
    paths,
    components: { schemas: {
      Refusal: { type: "object", properties: { error: { type: "string", enum: ["refused"] }, reason: { type: "string" } }, required: ["error", "reason"] },
      Step: { type: "object", properties: { label: { type: "string" }, to: { type: "string" }, data: { type: "string" }, value: { type: "string" }, call: { type: "object" }, words: { type: "string" } }, required: ["to", "data", "value"] },
      Prepared: { type: "object", properties: { action: { type: "string" }, chainId: { type: "integer" }, from: { type: "string" }, steps: { type: "array", items: { $ref: "#/components/schemas/Step" } }, simulation: { type: "array" }, wallet: { type: "object" }, nothingSent: { type: "boolean" }, note: { type: "string" } }, required: ["chainId", "steps"] },
      Sign: { type: "object", properties: { kind: { type: "string", enum: ["sign"] }, signer: { type: "string" }, typedData: { type: "object" }, next: { type: "object" } }, required: ["typedData"] },
    } },
  };
}
