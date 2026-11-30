import { test } from "node:test";
import assert from "node:assert/strict";
import { openapi } from "./openapi.mjs";
import { ACTIONS, INTERFACE_IDS } from "./actions.mjs";

test("the OpenAPI document covers every action once, with the right method", () => {
  const doc = openapi();
  assert.equal(doc.openapi, "3.1.0");
  const ids = new Set();
  for (const a of ACTIONS) {
    const item = doc.paths[`/lab/api/${a.name}`];
    assert.ok(item, a.name);
    const op = a.kind === "read" ? item.get : item.post;
    assert.ok(op, `${a.name} method`);
    assert.ok(!ids.has(op.operationId));
    ids.add(op.operationId);
    assert.ok(op.responses[422], `${a.name} documents refusals`);
  }
  for (const p of ["/lab/api/tx", "/lab/api/drip", "/lab/api/config", "/lab/api/simulate"]) assert.ok(doc.paths[p], p);
  assert.match(doc.info.description, /at most 5 tUSDG/);
});

test("interface ids are the ones the contracts report (pinned in LabInterfaceIds.t.sol)", () => {
  assert.equal(INTERFACE_IDS["ERC-8460 IAgentCreditLine"], "0x34fe3856");
  assert.equal(INTERFACE_IDS["ERC-8467 IBackedCreditLine"], "0x9a4b754b");
  assert.equal(INTERFACE_IDS["ERC-8467 ICreditBacker"], "0xf9e9ae69");
  assert.equal(INTERFACE_IDS["ERC-8461 IAgentDefaultRegistry"], "0x95030b12");
  assert.equal(INTERFACE_IDS["ERC-8459 ICreatorFeeRights"], "0xaae48ac7");
  assert.equal(INTERFACE_IDS["ERC-8463 ILiquidityLocks"], "0x15d36c4a");
  assert.equal(INTERFACE_IDS["ERC-8462 ILaunchDeclarations"], "0x84164db3");
  assert.equal(INTERFACE_IDS["ERC-8464 IRepayFirstPayee"], "0xb5649e43");
  assert.equal(INTERFACE_IDS["ERC-8465 ICreditMatchedLiquidity"], "0x5ff5a6f0");
  assert.equal(INTERFACE_IDS["ERC-8458 IIncomeStatementVerifier"], "0xcc3df75f");
});
