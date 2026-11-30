// MIRAI's ACP provider: requirements, deliverables, the job loop over fake ACP sessions, and the settings.
// fetch is replaced by a fixture router and the ACP SDK by fakes, so nothing reaches the network or a chain.
//   npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reader, parseRequirement, subjectOf, creditCheck, scoreReport, deliverableFor, BadRequest } from "../src/jobs.mjs";
import { createProvider, ledgerAt } from "../src/provider.mjs";
import { liveConfig, signerKey, describe } from "../src/config.mjs";
import { offeringsFrom, registryForm, OFFERINGS } from "../src/offerings.mjs";

const OWNER = "0x29A64f28A243a8bee454843e65Ad22623BC96c47";
const CHECK = { agent: 25754, name: "MIRA test", owner: OWNER, inPool: true, score: 30, tier: "started", loansRepaid: 1, repaidUsdg: 5.023334, late: 0, defaulted: false, line: 0, owed: 0, source: "none", block: 100 };
const SCORE = { agent: 25754, version: "1.0.0", score: 8, max: 1000, rung: 1, floor: "footing", components: [{ key: "tenure", points: 7.99, max: 100, why: "15 days" }], penalties: [], next: { rung: 2, floor: "frame", needs: [{ key: "backedRepaid", have: 1, need: 3, met: false }] } };
const RECORD = { agent: 25754, line: 25, owed: 5, available: 20, backer: { id: 25748, kind: "treasury", hook: null }, loans: [{ id: 2, principal: 5, fee: 0.02, termDays: 7, takenAt: 1, dueAt: 2, status: "open", overdue: true, graceEndsAt: 3 }], asOf: { block: 101 } };

/** A fetch that answers MIRAI API paths and the RPC from fixtures, and records every call. */
function router(fx = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push([String(url), init.body ? JSON.parse(init.body) : undefined]);
    const u = new URL(url);
    const json = (status, body) => ({ status, ok: status < 400, json: async () => body });
    if (u.host === "rpc.test") {
      if (fx.rpc instanceof Error) throw fx.rpc;
      return json(200, { jsonrpc: "2.0", id: 1, result: "0x" + (fx.ownerDefaults ?? 0).toString(16).padStart(64, "0") });
    }
    const k = { "/api/check": "check", "/api/score": "score", "/api/agent-record": "record", "/api/owned": "owned" }[u.pathname];
    const v = fx[k];
    if (v === 404 || v === undefined) return json(404, { error: "unknown agent" });
    if (v === 500) return json(500, {});
    return json(200, v);
  };
  return { calls, rd: reader({ api: "https://api.test", rpc: "https://rpc.test", fetchImpl }) };
}

test("requirements: a JSON object naming agentId or address, never both; the score report needs agentId", () => {
  assert.deepEqual(parseRequirement('{"agentId": 25754}'), { agentId: 25754 });
  assert.deepEqual(parseRequirement({ address: OWNER }), { address: OWNER });
  assert.throws(() => parseRequirement("agent 25754"), BadRequest);
  assert.throws(() => parseRequirement("[1]"), BadRequest);
  assert.deepEqual(subjectOf("mirai_credit_check", { agentId: "25754" }), { type: "agent", agentId: 25754 });
  assert.deepEqual(subjectOf("mirai_credit_check", { address: OWNER }), { type: "address", address: OWNER });
  assert.throws(() => subjectOf("mirai_credit_check", { agentId: 1, address: OWNER }), /not both/);
  assert.throws(() => subjectOf("mirai_credit_check", {}), /give agentId/);
  assert.throws(() => subjectOf("mirai_credit_check", { address: "0x12" }), /40 hex/);
  assert.throws(() => subjectOf("mirai_credit_check", { agentId: -1 }), /whole number/);
  assert.throws(() => subjectOf("mirai_score_report", { address: OWNER }), /needs agentId/);
});

test("credit check of an agent: repaid, defaulted or clean, with overdue loans and its sources", async () => {
  let { rd } = router({ check: CHECK, record: RECORD });
  let d = await creditCheck(rd, { type: "agent", agentId: 25754 }, 1_796_000_000_000);
  assert.equal(d.verdict, "repaid");
  assert.match(d.summary, /1 loan repaid \(5\.023334 USDG\).*1 loan\(s\) overdue now/);
  assert.deepEqual(d.details.overdue, [{ loanId: 2, principal: 5, dueAt: 2, graceEndsAt: 3 }]);
  assert.deepEqual(d.asOf, { chainId: 4663, block: 100, at: 1_796_000_000 });
  assert.deepEqual(d.sources, ["https://api.test/api/check?agent=25754", "https://api.test/api/agent-record?agent=25754"]);
  ({ rd } = router({ check: { ...CHECK, defaulted: true }, record: RECORD }));
  assert.equal((await creditCheck(rd, { type: "agent", agentId: 25754 })).verdict, "defaulted");
  ({ rd } = router({ check: { ...CHECK, loansRepaid: 0, repaidUsdg: 0 }, record: { ...RECORD, loans: [] } }));
  assert.equal((await creditCheck(rd, { type: "agent", agentId: 25754 })).verdict, "clean");
  ({ rd } = router({ check: 404 }));
  await assert.rejects(creditCheck(rd, { type: "agent", agentId: 5 }), BadRequest);
});

test("credit check of an address: its agents from /api/owned and the pool's ownerDefaults through one eth_call", async () => {
  let { rd, calls } = router({ owned: { items: [{ id: 25754, name: "MIRA test", inPool: true, repaidN: 1, repaid: 5.023334, late: 0, defaulted: false, out: 0, tier: "started" }] }, ownerDefaults: 0 });
  let d = await creditCheck(rd, { type: "address", address: OWNER });
  assert.equal(d.verdict, "repaid");
  assert.equal(d.details.ownerDefaults, 0);
  const rpc = calls.find((c) => c[0] === "https://rpc.test")[1];
  assert.equal(rpc.method, "eth_call");
  assert.equal(rpc.params[0].data, "0x2176181c" + OWNER.slice(2).toLowerCase().padStart(64, "0"));
  ({ rd } = router({ owned: { items: [] }, ownerDefaults: 1 }));
  d = await creditCheck(rd, { type: "address", address: OWNER });
  assert.equal(d.verdict, "defaulted", "an owner the pool marks in default is defaulted even with no agent now");
  ({ rd } = router({ owned: { items: [] }, rpc: new Error("down") }));
  d = await creditCheck(rd, { type: "address", address: OWNER });
  assert.equal(d.verdict, "clean");
  assert.equal(d.details.ownerDefaults, null);
  assert.match(d.details.ownerDefaultsUnread, /down/);
});

test("score report: the full score, the check, the record and a summary in words; unknown agents are refused", async () => {
  let { rd } = router({ score: SCORE, check: CHECK, record: RECORD });
  const d = await scoreReport(rd, { type: "agent", agentId: 25754 });
  assert.equal(d.score.score, 8);
  assert.match(d.summary, /MIRAI Score of agent #25754: 8 of 1000/);
  assert.equal(d.check.verdict, "repaid");
  assert.equal(d.record.loans[0].overdue, true);
  assert.equal(d.badge, "https://api.test/api/badge/25754.svg");
  ({ rd } = router({ score: { agent: 9, unknown: true }, check: 404, record: 404 }));
  await assert.rejects(scoreReport(rd, { type: "agent", agentId: 9 }), BadRequest);
  await assert.rejects(deliverableFor(rd, "something_else", {}), /MIRAI sells/);
});

// ── the job loop

const AssetToken = { usdc: (amount, chainId) => ({ amount, chainId, symbol: chainId === 4663 ? "USDG" : "USDC" }) };
function session({ chainId = 4663, jobId = "1", offering = "mirai_credit_check", status = "open", roles = ["provider"], entries = [] } = {}) {
  const s = {
    chainId, jobId, roles, entries, status, job: null, budgets: [], submitted: [], rejected: [],
    async fetchJob() { s.job = { description: offering, clientAddress: "0xclient" }; return s.job; },
    async setBudget(t) { s.budgets.push(t); s.status = "budget_set"; },
    async submit(x) { s.submitted.push(JSON.parse(x)); s.status = "submitted"; },
    async reject(r) { s.rejected.push(r); s.status = "rejected"; },
  };
  return s;
}
const requirement = (content) => ({ kind: "message", contentType: "requirement", content: JSON.stringify(content), from: "0xclient" });
const funded = { kind: "system", event: { type: "job.funded", amount: 0.03 } };
const providerWith = (fx, extra = {}) => {
  const logs = [];
  const { rd, calls } = router(fx);
  const p = createProvider({ offerings: offeringsFrom({}), rd, AssetToken, chainIds: [4663, 8453], log: (...a) => logs.push(a.join(" ")), retries: 2, retryMs: 1, ...extra });
  return { p, logs, calls };
};

test("a valid requirement gets the offering's fixed price in the job's chain token; funding gets one JSON deliverable", async () => {
  const { p } = providerWith({ check: CHECK, record: RECORD });
  const s = session();
  await p.onEntry(s, requirement({ agentId: 25754 }));
  assert.deepEqual(s.budgets, [{ amount: 0.03, chainId: 4663, symbol: "USDG" }]);
  s.status = "funded";
  await p.onEntry(s, funded);
  await p.onEntry(s, funded);   // a repeated event never delivers twice
  assert.equal(s.submitted.length, 1);
  assert.equal(s.submitted[0].verdict, "repaid");
  const base = session({ chainId: 8453, jobId: "2", offering: "mirai_score_report" });
  const q = providerWith({ check: CHECK, record: RECORD, score: SCORE });
  await q.p.onEntry(base, requirement({ agentId: 25754 }));
  assert.deepEqual(base.budgets, [{ amount: 0.05, chainId: 8453, symbol: "USDC" }]);
});

test("declined before any price: a bad requirement, an unknown agent, another offering, another chain", async () => {
  const { p } = providerWith({ check: 404 });
  const cases = [
    [session({ jobId: "a" }), requirement({ foo: 1 }), /give agentId/],
    [session({ jobId: "b" }), requirement({ agentId: 7 }), /agent #7 has no ERC-8004 identity/],
    [session({ jobId: "c", offering: "meme_generation" }), requirement({ agentId: 7 }), /MIRAI sells mirai_credit_check and mirai_score_report/],
    [session({ jobId: "d", chainId: 1 }), requirement({ agentId: 7 }), /takes jobs on chain 4663 or 8453, not 1/],
  ];
  for (const [s, e, why] of cases) {
    await p.onEntry(s, e);
    assert.equal(s.budgets.length, 0);
    assert.match(s.rejected[0], why);
    assert.match(s.rejected[0], /^MIRAI declined this job: /);
  }
});

test("only provider sessions are served, and only open jobs are priced", async () => {
  const { p } = providerWith({ check: CHECK });
  const buyer = session({ roles: ["client"] });
  await p.onEntry(buyer, requirement({ agentId: 25754 }));
  const late = session({ status: "budget_set" });
  await p.onEntry(late, requirement({ agentId: 25754 }));
  assert.equal(buyer.budgets.length + late.budgets.length, 0);
});

test("after a restart a funded job is delivered from the requirement in its history, and the ledger file prevents repeats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirai-acp-"));
  const s = session({ status: "funded", entries: [requirement({ agentId: 25754 })] });
  const a = providerWith({ check: CHECK, record: RECORD }, { ledger: ledgerAt(dir) });
  await a.p.resume([s]);
  assert.equal(s.submitted.length, 1);
  assert.equal(statSync(join(dir, "acp-jobs.json")).mode & 0o777, 0o600);
  assert.ok(JSON.parse(readFileSync(join(dir, "acp-jobs.json"), "utf8")).delivered["4663:1"]);
  const again = session({ status: "funded", entries: [requirement({ agentId: 25754 })] });
  const b = providerWith({ check: CHECK, record: RECORD }, { ledger: ledgerAt(dir) });
  await b.p.onEntry(again, funded);
  assert.equal(again.submitted.length, 0, "a new process reads the ledger and does not deliver again");
});

test("when MIRAI cannot be read, the job is retried and then left undelivered (the escrow refunds at expiry)", async () => {
  const { p, logs } = providerWith({ check: 500, record: 500 });
  const s = session({ status: "funded", entries: [requirement({ agentId: 25754 })] });
  await p.onEntry(s, funded);
  assert.equal(s.submitted.length, 0);
  assert.ok(logs.some((l) => /^not delivered 4663:1 MIRAI API answered HTTP 500/.test(l)));
});

test("resume prices open jobs that already carry a requirement", async () => {
  const { p } = providerWith({ check: CHECK });
  const s = session({ entries: [requirement({ agentId: 25754 })] });
  await p.resume([s, session({ roles: ["evaluator"], jobId: "9" })]);
  assert.equal(s.budgets.length, 1);
});

// ── settings

test("live settings come from the environment, are checked, and the key is never shown", () => {
  const env = { ACP_WALLET_ADDRESS: OWNER, ACP_WALLET_ID: "wallet-abcdef", ACP_SIGNER_PRIVATE_KEY: "MIGHsecretsecret" };
  const c = liveConfig(env);
  assert.deepEqual(c.chainIds, [4663, 8453]);
  assert.equal(c.signerKey(), "MIGHsecretsecret");
  assert.equal(JSON.stringify(describe(c)).includes("secret"), false);
  assert.deepEqual(liveConfig({ ...env, ACP_TESTNET: "1" }).chainIds, [46630, 84532]);
  assert.throws(() => liveConfig({ ...env, ACP_CHAIN_IDS: "1" }), /ACP_CHAIN_IDS/);
  assert.throws(() => liveConfig({ ...env, ACP_WALLET_ADDRESS: "nope" }), /ACP_WALLET_ADDRESS/);
  assert.throws(() => liveConfig({ ACP_WALLET_ADDRESS: OWNER }), /ACP_WALLET_ID/);
  assert.throws(() => liveConfig({ ACP_WALLET_ADDRESS: OWNER, ACP_WALLET_ID: "w" }).signerKey(), /ACP_SIGNER_KEY_FILE/);
});

test("a key file must be readable by its owner only", () => {
  const dir = mkdtempSync(join(tmpdir(), "mirai-acp-key-"));
  const f = join(dir, "signer.key");
  writeFileSync(f, "MIGHfilekey\n");
  chmodSync(f, 0o644);
  assert.throws(() => signerKey({ ACP_SIGNER_KEY_FILE: f }), /chmod 600/);
  chmodSync(f, 0o600);
  assert.equal(signerKey({ ACP_SIGNER_KEY_FILE: f }), "MIGHfilekey");
});

test("offerings: credit check at 0.03 USD, names and descriptions within the registry's limits, prices from env", () => {
  assert.equal(OFFERINGS.mirai_credit_check.priceUsd, 0.03);
  for (const o of registryForm(offeringsFrom({}))) {
    assert.ok(o.name.length >= 3 && o.name.length <= 20, o.name);
    assert.ok(o.description.length >= 10 && o.description.length <= 500, o.name);
    assert.ok(o.slaMinutes >= 5 && o.priceValue > 0 && o.priceType === "fixed");
  }
  assert.equal(offeringsFrom({ ACP_PRICE_SCORE_REPORT: "0.1" }).mirai_score_report.priceUsd, 0.1);
  assert.throws(() => offeringsFrom({ ACP_PRICE_CREDIT_CHECK: "free" }), /ACP_PRICE_CREDIT_CHECK/);
});

test("the CLI prints the offerings and refuses to start without the wallet settings, without touching the network", () => {
  const bin = fileURLToPath(new URL("../bin/mirai-acp.mjs", import.meta.url));
  const out = JSON.parse(execFileSync(process.execPath, [bin, "offerings"], { encoding: "utf8" }));
  assert.deepEqual(out.map((o) => o.name), ["mirai_credit_check", "mirai_score_report"]);
  let err = "";
  try { execFileSync(process.execPath, [bin, "start"], { encoding: "utf8", env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { err = e.stderr; }
  assert.match(err, /ACP_WALLET_ADDRESS must be/);
});
