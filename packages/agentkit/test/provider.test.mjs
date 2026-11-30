// @miraifi/agentkit's AgentKit surface: the provider subclasses AgentKit's ActionProvider and binds each action to the
// wallet. "@coinbase/agentkit" resolves to test/stub-agentkit.mjs here, so the test needs no AgentKit install.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { fakeSdk, fakeWallet } from "./helpers.mjs";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@coinbase/agentkit") return { url: new URL("./stub-agentkit.mjs", import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { ActionProvider, AgentKit } = await import("@coinbase/agentkit");
const { miraiActionProvider, MiraiActionProvider } = await import("../src/index.mjs");

const CHECK = { agent: 25754, name: "MIRA test", inPool: true, score: 30, tier: "started", loansRepaid: 1, repaidUsdg: 5.023334, late: 0, defaulted: false, line: 0, owed: 0, source: "none" };

test("miraiActionProvider() is an AgentKit ActionProvider named mirai, offered on every network", () => {
  const p = miraiActionProvider({ sdk: fakeSdk().sdk });
  assert.ok(p instanceof ActionProvider && p instanceof MiraiActionProvider);
  assert.equal(p.name, "mirai");
  assert.equal(p.supportsNetwork({ protocolFamily: "evm", chainId: "8453" }), true);
});

test("on Robinhood Chain AgentKit lists all six actions; on another network only the four reads", () => {
  const { sdk } = fakeSdk();
  const names = (chainId) => new AgentKit({ walletProvider: fakeWallet({ chainId }), actionProviders: [miraiActionProvider({ sdk })] }).getActions().map((a) => a.name);
  assert.equal(names("4663").length, 6);
  assert.deepEqual(names("8453"), ["MiraiActionProvider_check_agent", "MiraiActionProvider_agent_score", "MiraiActionProvider_agent_record", "MiraiActionProvider_quote_loan"]);
});

test("a bound action takes only the schema's arguments, as AgentKit's framework adapters call it", async () => {
  const { sdk } = fakeSdk({ answers: { check: CHECK } });
  const kit = new AgentKit({ walletProvider: fakeWallet(), actionProviders: [miraiActionProvider({ sdk })] });
  const check = kit.getActions().find((a) => a.name === "MiraiActionProvider_check_agent");
  const args = check.schema.parse({ agentId: 25754 });
  assert.match(await check.invoke(args), /^Agent #25754 \("MIRA test"\) on MIRAI: 1 loan repaid/);
});

test("borrow through AgentKit is off by default and needs autoBorrow from code", async () => {
  const { sdk } = fakeSdk();
  const w = fakeWallet();
  const kit = new AgentKit({ walletProvider: w, actionProviders: [miraiActionProvider({ sdk })] });
  const borrow = kit.getActions().find((a) => a.name === "MiraiActionProvider_borrow");
  assert.match(await borrow.invoke({ agentId: 25754, amount: "5", days: 7 }), /Borrowing is off/);
  assert.equal(w.sent.length, 0);
});
