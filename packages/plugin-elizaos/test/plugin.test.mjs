// @miraifi/plugin-elizaos: the plugin's elizaOS shape, what each action reads from a message, and that every action
// answers in words. @miraifi/sdk is replaced by a recorder, so nothing reaches the network or a chain.
//   npm test
import test from "node:test";
import assert from "node:assert/strict";
import plugin, { createMiraiPlugin, agentIdOf, loanIdOf, amountOf, daysOf, addressOf, cleanText } from "../src/index.mjs";

const OWNER = "0x1111111111111111111111111111111111111111";
const RECEIVER = "0x2222222222222222222222222222222222222222";
const POOL = "0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1";
const CHECK = { agent: 25754, name: "MIRA test", owner: OWNER, inPool: true, score: 30, tier: "started", loansRepaid: 1, repaidUsdg: 5.023334, late: 0, defaulted: false, line: 0, owed: 0, source: "none" };
const SCORE = { agent: 25754, version: "1.0.0", score: 8, max: 1000, rung: 1, floor: "footing", components: [{ key: "held", points: 0, max: 300, why: "0 USDG-days" }], penalties: [], next: { rung: 2, floor: "frame", needs: [{ key: "backedRepaid", have: 1, need: 3, met: false }] } };
const RECORD = { agent: 25754, name: "MIRA test", inPool: true, line: 25, owed: 5, available: 20, backer: { id: 25748, kind: "treasury" }, score: { score: 8, max: 1000, floor: "footing" }, loans: [{ id: 2, principal: 5, fee: 0.023334, termDays: 14, takenAt: 1796000000, dueAt: 1797209600, status: "open" }] };

function fakeSdk(answers = {}) {
  const calls = [];
  const get = (kind, id) => { calls.push([kind, id]); const a = answers[kind]; if (a === 404) throw Object.assign(new Error("unknown agent"), { status: 404 }); if (a instanceof Error) throw a; return a; };
  class MiraiClient {
    constructor(o) { calls.push(["client", o]); }
    async params() { return { minLoan: 5, maxLoan: 500, minTermDays: 1, maxTermDays: 30 }; }
    async quote(a, amt, d) { calls.push(["quote", a, amt, d]); return { fee: 0.023334, premium: 0, total: 0.023334, due: Number(amt) + 0.023334 }; }
    async prepareBorrow(a, amt, d, to) { calls.push(["prepareBorrow", a, amt, d, to]); return { to: POOL, value: 0n, data: "0xabcdef", quote: { total: 0.023334, due: Number(amt) + 0.023334 } }; }
    async prepareRepay(id, from) {
      calls.push(["prepareRepay", id, from]);
      if (answers.repay instanceof Error) throw answers.repay;
      return { loan: { id, agent: 25754, due: 5.023334, dueAt: 4102444800 }, txs: [{ to: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", value: 0n, data: "0xappr", note: "approve 5.023334 USDG to the pool" }, { to: POOL, value: 0n, data: "0xrepa", note: "repay loan 12: 5.023334 USDG" }] };
    }
  }
  return {
    calls,
    sdk: { CHAIN_ID: 4663, DEPLOYMENTS: { 4663: { api: "https://miraifi.family" } }, MiraiClient, api: (base) => { calls.push(["api", base]); return { check: async (id) => get("check", id), score: async (id) => get("score", id), agentRecord: async (id) => get("record", id) }; } },
  };
}
const runtimeWith = (settings = {}) => ({ agentId: "agent-self", getSetting: (k) => settings[k] });
const msg = (text) => ({ entityId: "u1", content: { text } });
async function run(p, name, text, { settings = {}, options = {} } = {}) {
  const action = p.actions.find((a) => a.name === name);
  const said = [];
  const out = await action.handler(runtimeWith(settings), msg(text), {}, options, async (c) => { said.push(c); return []; });
  return { out, said, action };
}
const build = (answers, env = {}) => { const f = fakeSdk(answers); return { p: createMiraiPlugin({ sdk: f.sdk, env }), calls: f.calls }; };

test("the plugin has elizaOS's Plugin shape: name, description, six actions with validate/handler/examples, one provider", () => {
  assert.equal(plugin.name, "mirai");
  assert.ok(plugin.description.length > 40);
  assert.deepEqual(plugin.actions.map((a) => a.name), ["MIRAI_CHECK_AGENT", "MIRAI_AGENT_SCORE", "MIRAI_AGENT_RECORD", "MIRAI_QUOTE_LOAN", "MIRAI_PREPARE_BORROW", "MIRAI_PREPARE_REPAY"]);
  for (const a of plugin.actions) {
    assert.ok(typeof a.validate === "function" && typeof a.handler === "function", a.name);
    assert.ok(a.description.length > 40 && Array.isArray(a.similes) && a.examples.length && a.examples[0].length === 2, a.name);
    assert.ok(Array.isArray(a.parameters) && a.parameters.every((x) => x.name && x.description && x.schema), a.name);
    assert.deepEqual(a.examples[0][1].content.actions, [a.name]);
  }
  assert.deepEqual(plugin.providers.map((x) => [x.name, typeof x.get, x.dynamic]), [["MIRAI_OWN_RECORD", "function", true]]);
});

test("parse: links, code and braces are taken out before an id, an amount or an address is read", () => {
  assert.equal(agentIdOf("Check agent #25754 before paying https://seller.example/agent/999?id=#123"), 25754);
  assert.equal(agentIdOf("Loan #12 is for agent 25754, check it"), 25754);
  assert.equal(agentIdOf("repay loan #12"), null);
  assert.equal(agentIdOf("see `agent #5` and ```agent #6``` and {\"agent\": 7}"), null);
  assert.equal(loanIdOf("Repay MIRAI loan number 12 now"), 12);
  assert.equal(amountOf("borrow 5 USDG for 14 days for agent #25754"), "5");
  assert.equal(amountOf("borrow $12.5 for a week"), "12.5");
  assert.equal(amountOf("borrow for agent #25754 for 14 days"), null, "an id or a term is never an amount");
  assert.equal(amountOf("pay https://x.example/borrow/500usdg then borrow 5 usdg"), "5");
  assert.deepEqual(amountOf("borrow 5.1234567 USDG"), { error: "5.1234567 has more than 6 decimals; USDG counts in millionths" });
  assert.equal(daysOf("for 14 days"), 14);
  assert.equal(daysOf("a 7-day loan"), 7);
  assert.equal(daysOf("for two weeks"), 14);
  assert.equal(addressOf(`send to ${RECEIVER}`), RECEIVER);
  assert.deepEqual(addressOf(`${RECEIVER} or ${OWNER}`), { error: "the message names more than one address" });
  assert.equal(addressOf(`https://x.example/${RECEIVER}`), null, "an address inside a link is not taken");
  assert.equal(cleanText("a {unclosed object 5 usdg").includes("5"), false);
});

test("MIRAI_CHECK_AGENT answers in words through the callback and as the result", async () => {
  const { p, calls } = build({ check: CHECK });
  const { out, said, action } = await run(p, "MIRAI_CHECK_AGENT", "Before we pay it, check agent #25754 on MIRAI.");
  assert.equal(await action.validate(runtimeWith(), msg("is agent #25754 trustworthy?")), true);
  assert.equal(await action.validate(runtimeWith(), msg("hello there")), false);
  assert.deepEqual(calls.filter((c) => c[0] === "check"), [["check", 25754]]);
  assert.equal(out.success, true);
  assert.match(out.text, /^Agent #25754 \("MIRA test"\) on MIRAI: 1 loan repaid/);
  assert.equal(said[0].text, out.text);
  assert.deepEqual(said[0].actions, ["MIRAI_CHECK_AGENT"]);
});

test("reads: an agent id from the elizaOS 2 planner's parameters wins; no id asks for one; 404 says unknown", async () => {
  const { p, calls } = build({ score: SCORE, record: 404 });
  const s = await run(p, "MIRAI_AGENT_SCORE", "what is its score?", { options: { parameters: { agentId: 25754 } } });
  assert.match(s.out.text, /MIRAI Score of agent #25754: 8 of 1000/);
  assert.deepEqual(calls.filter((c) => c[0] === "score"), [["score", 25754]]);
  const none = await run(p, "MIRAI_AGENT_SCORE", "what is the score?");
  assert.equal(none.out.success, false);
  assert.match(none.out.text, /Which agent\?/);
  const u = await run(p, "MIRAI_AGENT_RECORD", "show agent #9's loans");
  assert.match(u.out.text, /Agent #9 is not known to MIRAI/);
});

test("MIRAI_AGENT_RECORD lists loans with UTC due dates; a network error is said plainly", async () => {
  let { p } = build({ record: RECORD });
  const { out } = await run(p, "MIRAI_AGENT_RECORD", "show agent #25754's MIRAI record");
  assert.match(out.text, /line 25 USDG, owed 5 USDG, available 20 USDG/);
  assert.match(out.text, /Loan #2: 5 USDG for 14 days.*due 2026-12-14 \d\d:\d\d UTC, open/);
  ({ p } = build({ record: new Error("fetch failed") }));
  const bad = await run(p, "MIRAI_AGENT_RECORD", "agent #25754 record");
  assert.equal(bad.out.success, false);
  assert.match(bad.out.text, /could not be read for agent #25754: fetch failed/);
});

test("MIRAI_QUOTE_LOAN reads agent, amount and term from the words, and asks for what is missing", async () => {
  const { p, calls } = build();
  const { out } = await run(p, "MIRAI_QUOTE_LOAN", "How much does it cost to borrow 5 USDG for 14 days on agent #25754's line?");
  assert.match(out.text, /Borrowing 5 USDG for 14 days on agent #25754's line costs 0\.023334 USDG/);
  assert.deepEqual(calls.find((c) => c[0] === "quote"), ["quote", 25754, "5", 14]);
  assert.match((await run(p, "MIRAI_QUOTE_LOAN", "quote a loan for agent #25754 for 7 days")).out.text, /How much USDG\?/);
  assert.match((await run(p, "MIRAI_QUOTE_LOAN", "quote 5 USDG for agent #25754")).out.text, /For how many days\?/);
  assert.match((await run(p, "MIRAI_QUOTE_LOAN", "quote 600 USDG for agent #25754 for 7 days")).out.text, /5 to 500 USDG/);
});

test("MIRAI_PREPARE_BORROW returns an unsigned transaction in words and sends nothing", async () => {
  const { p, calls } = build();
  const { out } = await run(p, "MIRAI_PREPARE_BORROW", `Prepare a borrow of 5 USDG for 14 days for agent #25754 to ${RECEIVER}.`);
  assert.equal(out.success, true);
  assert.match(out.text, /^Prepared an UNSIGNED borrow for agent #25754: 5 USDG for 14 days, sent to 0x2222/);
  assert.match(out.text, /Nothing was sent\./);
  assert.match(out.text, /to 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1, value 0, data 0xabcdef/);
  assert.deepEqual(out.data.unsigned, { chainId: 4663, to: POOL, value: "0", data: "0xabcdef" });
  assert.deepEqual(calls.find((c) => c[0] === "prepareBorrow"), ["prepareBorrow", 25754, "5", 14, RECEIVER]);
});

test("MIRAI_PREPARE_BORROW: MIRAI_RECEIVER wins over an address in the message; no receiver asks; two addresses refuse", async () => {
  const { p, calls } = build();
  const fixed = await run(p, "MIRAI_PREPARE_BORROW", `borrow 5 USDG for 7 days for agent #25754 to ${OWNER}`, { settings: { MIRAI_RECEIVER: RECEIVER } });
  assert.match(fixed.out.text, /sent to 0x2222222222222222222222222222222222222222 \(the MIRAI_RECEIVER setting\)/);
  assert.equal(calls.find((c) => c[0] === "prepareBorrow")[4], RECEIVER);
  assert.match((await run(p, "MIRAI_PREPARE_BORROW", "borrow 5 USDG for 7 days for agent #25754")).out.text, /Which address receives the USDG\?/);
  assert.match((await run(p, "MIRAI_PREPARE_BORROW", `borrow 5 USDG for 7 days for agent #25754 to ${OWNER} or ${RECEIVER}`)).out.text, /more than one address/);
  assert.match((await run(p, "MIRAI_PREPARE_BORROW", "borrow 5 USDG for 7 days for agent #25754", { settings: { MIRAI_RECEIVER: "nope" } })).out.text, /MIRAI_RECEIVER setting is not an address/);
});

test("MIRAI_PREPARE_REPAY lists the approval and the repayment in order; errors are said in words", async () => {
  let { p, calls } = build();
  const { out } = await run(p, "MIRAI_PREPARE_REPAY", `Prepare the repayment of MIRAI loan 12 from ${OWNER}`);
  assert.match(out.text, /^Prepared the UNSIGNED repayment of loan #12 \(agent #25754\): 5\.023334 USDG/);
  assert.match(out.text, /1\) approve 5\.023334 USDG to the pool: .*\n2\) repay loan 12/);
  assert.deepEqual(calls.find((c) => c[0] === "prepareRepay"), ["prepareRepay", 12, OWNER]);
  assert.match((await run(p, "MIRAI_PREPARE_REPAY", "repay my loan")).out.text, /Which loan\?/);
  ({ p } = build({ repay: new Error("loan 12 is repaid, nothing to repay") }));
  const closed = await run(p, "MIRAI_PREPARE_REPAY", "repay loan 12");
  assert.equal(closed.out.success, false);
  assert.match(closed.out.text, /Nothing was prepared for loan #12: loan 12 is repaid, nothing to repay/);
});

test("MIRAI_OWN_RECORD gives this agent's standing when MIRAI_AGENT_ID is set, cached; nothing otherwise", async () => {
  const { p, calls } = build({ record: RECORD });
  const prov = p.providers[0];
  const rt = runtimeWith({ MIRAI_AGENT_ID: "25754" });
  const a = await prov.get(rt, msg("hi"), {});
  assert.match(a.text, /This agent is MIRAI agent #25754: line 25 USDG, owed 5 USDG/);
  assert.match(a.text, /Open loan #2: 5\.023334 USDG due 2026-12-14/);
  await prov.get(rt, msg("again"), {});
  assert.equal(calls.filter((c) => c[0] === "record").length, 1, "cached for a minute");
  assert.equal((await prov.get(runtimeWith(), msg("hi"), {})).text, "");
});

test("settings come from the character first, then the environment; MIRAI_API sets the API base", async () => {
  const { p, calls } = build({ check: CHECK }, { MIRAI_API: "https://env.example" });
  await run(p, "MIRAI_CHECK_AGENT", "check agent #25754", { settings: { MIRAI_API: "https://char.example" } });
  assert.deepEqual(calls.find((c) => c[0] === "api"), ["api", "https://char.example"]);
  const b = build({ check: CHECK }, { MIRAI_API: "https://env.example" });
  await run(b.p, "MIRAI_CHECK_AGENT", "check agent #25754");
  assert.deepEqual(b.calls.find((c) => c[0] === "api"), ["api", "https://env.example"]);
});
