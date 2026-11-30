// The MCP core without a chain: protocol answers, tool list, refusals as tool errors.
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.LAB_DEPLOYMENTS = "contracts/deployments/lab-none.json"; // no deployment: every action refuses in words
const { handleRpc, handleBody, TOOLS } = await import("./mcp.mjs");
const { ACTIONS } = await import("./actions.mjs");

test("initialize, ping and tools/list", async () => {
  const init = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "mirai-lab");
  assert.match(init.result.instructions, /ERC-8458 to ERC-8467/);
  assert.deepEqual((await handleRpc({ jsonrpc: "2.0", id: 2, method: "ping" })).result, {});
  const list = await handleRpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.equal(list.result.tools.length, ACTIONS.length);
  for (const t of list.result.tools) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 20, t.name);
    assert.ok(/^[a-z_0-9]+$/.test(t.name));
  }
  assert.ok(TOOLS.some((t) => t.name === "borrow" && t.annotations.readOnlyHint === false));
  assert.ok(TOOLS.some((t) => t.name === "line_info" && t.annotations.readOnlyHint === true));
});

test("every draft has tools", () => {
  for (const n of [8458, 8459, 8460, 8461, 8462, 8463, 8464, 8465, 8466, 8467]) assert.ok(ACTIONS.some((a) => a.draft === n), `ERC-${n}`);
});

test("errors: invalid request, unknown method and tool, notifications", async () => {
  assert.equal((await handleRpc({ id: 1, method: "x" })).error.code, -32600);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 1, method: "nope" })).error.code, -32601);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } })).error.code, -32602);
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("a refused tool call is a tool error in words", async () => {
  const r = await handleRpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "mint_test_dollars", arguments: { from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", amount: "1" } } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /^Refused: The lab's contracts are not deployed/);
  const bad = await handleRpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "borrow", arguments: { from: "0x1", bogus: 1 } } });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /"bogus" is not a parameter of borrow/);
});

test("batches answer each request and skip notifications", async () => {
  const out = await handleBody([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]);
  assert.equal(out.length, 2);
  assert.equal(await handleBody({ jsonrpc: "2.0", method: "notifications/cancelled" }), null);
});
