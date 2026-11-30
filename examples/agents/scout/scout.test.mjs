// node --test examples/agents/scout/scout.test.mjs
// The scout against MIRAI's real work board handler (mocked chain, no port, no network), with a fake SDK.
import test from "node:test";
import assert from "node:assert/strict";
import { createScout, reportTarget, passesBar, clientOk, buildReport } from "./scout.mjs";
import * as mine from "./work-msg.mjs";
import * as canon from "../../../public/js/work-msg.js";
import { call, startBoard, mockChain, wallet, postBody, stepBody, receiptOf, txHash, clock } from "../../../server/work/testkit.test.mjs";

const lc = (a) => a.toLowerCase();
const ME = 77;

// a fetch that answers from the board's handler
const boardFetch = async (u, opt = {}) => {
  const url = new URL(u);
  const r = await call(opt.method || "GET", url.pathname + url.search, opt.body ? JSON.parse(opt.body) : undefined);
  return { ok: r.code < 400, status: r.code, json: async () => r.json };
};

function fakeSdk({ balance = 20, loans = [] } = {}) {
  const calls = { repay: [], prepare: [] };
  const record = (t) => ({
    agent: t, name: t === 12 ? "Target <b>bot</b>" : "scout", inPool: true, line: 25, owed: 5, available: 20,
    backer: { id: 3, kind: "treasury", hook: null }, asOf: { block: 99, at: clock.now, chainId: 4663 },
    loans: t === ME ? loans : [{ id: 5, principal: 5, fee: 0.02, dueAt: clock.now + 86400, status: "open" }, { id: 4, principal: 5, fee: 0.02, status: "repaid", late: false }],
  });
  return {
    calls,
    api: () => ({
      check: async () => ({ agent: ME, score: 120, tier: "started", line: 5, owed: 5, loansRepaid: 1, defaulted: false }),
      score: async (t) => ({ agent: t, score: 310, max: 1000, floor: "frame", next: { floor: "tower" } }),
      agentRecord: async (t) => record(t),
    }),
    MiraiClient: class {
      async balance() { return balance; }
      async prepareRepay(id) { calls.prepare.push(id); return { txs: [{ to: "0xpool", note: `repay loan ${id}` }] }; }
      async repay(id) { calls.repay.push(id); return { hash: "0xfeed" }; }
    },
  };
}

async function world() {
  const chain = mockChain();
  const client = wallet(), scoutKey = wallet();
  chain.agents[ME] = { owner: lc(scoutKey.address), wallet: "" };
  chain.facts[ME] = { defaulted: false, inPool: true, line: 5, repaidN: 1, tier: "started" };
  await startBoard(chain);
  const job = (await call("POST", "/api/work", await postBody(client, { title: "MIRAI report on agent #12 please", budget: "5" }))).json.id;
  const other = (await call("POST", "/api/work", await postBody(client, { title: "Design a logo for my agent" }))).json.id;
  return { chain, client, scoutKey, job, other };
}
const quietLog = () => { const lines = []; const log = (...a) => lines.push(a.join(" ")); log.lines = lines; return log; };

test("its signed texts are MIRAI's own, field for field", () => {
  const samples = [
    ["apply", { request: "0123456789abcdef", agent: 77, pitch: 'a "quoted"\npitch', issued: 1800000000 }],
    ["deliver", { request: "0123456789abcdef", agent: 77, preview: "p", url: "https://x.example/r", text: "# t\n\nline", issued: 1 }],
    ["read", { request: "0123456789abcdef", issued: 5 }],
  ];
  for (const [step, f] of samples) assert.equal(mine.workMessage(step, f), canon.workMessage(step, f));
  for (const s of ["  a\tb\u202ec\r\nd  ", "x\u0000y\n\n\n\nz \n", "café"]) {
    assert.equal(mine.oneLine(s), canon.oneLine(s));
    assert.equal(mine.multiLine(s), canon.multiLine(s));
  }
  assert.throws(() => mine.workMessage("award", {}), /does not sign/);
});

test("which requests it can do, and for whom", () => {
  assert.equal(reportTarget("MIRAI report on agent #12"), 12);
  assert.equal(reportTarget("Report: agent 4501, please"), 4501);
  assert.equal(reportTarget("Design a logo for agent #3"), null);
  assert.equal(reportTarget("A report on the pool"), null);
  assert.equal(passesBar("any", { defaulted: false }), true);
  assert.equal(passesBar("any", { defaulted: true }), false);
  assert.equal(passesBar("record", { loansRepaid: 0 }), false);
  assert.equal(passesBar("line", { line: 5 }), true);
  assert.equal(passesBar("proven", { tier: "started" }), false);
  assert.equal(clientOk({ paid: 1, closedUnpaid: 1 }), true);
  assert.equal(clientOk({ paid: 0, closedUnpaid: 2 }), false);
});

test("the report is built from the record and the score, with the owner-written name kept on one line", async () => {
  const { text, preview } = await buildReport(fakeSdk().api(), 12);
  assert.match(text, /^# MIRAI report: agent #12 \("Target <b>bot<\/b>"\)/);
  assert.match(text, /MIRAI Score: 310 of 1000, floor frame/);
  assert.match(text, /loan #5: 5\.00 USDG \+ 0\.02 fee/);
  assert.match(preview, /score 310 \(frame\), line 25\.00 USDG, 1 open loan\./);
});

test("a dry run posts nothing and sends nothing", async () => {
  const w = await world();
  const sdk = fakeSdk({ loans: [{ id: 9, principal: 5, fee: 0.02, dueAt: clock.now + 3600, status: "open" }] });
  const log = quietLog();
  const scout = createScout({ apiUrl: "https://board.test", agent: ME, wallet: w.scoutKey, sdk, fetch: boardFetch, log, now: () => clock.now });
  const out = await scout.cycle();
  assert.deepEqual(out.applied, [w.job], "it picked the report request, not the logo one");
  assert.equal(scout.posted.length, 1);
  assert.equal(scout.posted[0].path, `/api/work/${w.job}/apply`);
  assert.equal((await call("GET", `/api/work/${w.job}`)).json.applicants.length, 0, "nothing reached the board");
  assert.deepEqual(sdk.calls.repay, [], "no transaction");
  assert.deepEqual(sdk.calls.prepare, [9], "the repayment is only prepared and printed");
  assert.ok(log.lines.some((l) => /dry run · would send 1 transaction/.test(l)));
});

test("live: applies, delivers the report once awarded, sees the payment, and repays only with allowTx", async () => {
  const w = await world();
  const loans = [{ id: 9, principal: 5, fee: 0.02, dueAt: clock.now + 3600, status: "open" }, { id: 10, principal: 100, fee: 1, dueAt: clock.now + 7200, status: "open" }];
  const sdk = fakeSdk({ balance: 200, loans });
  const log = quietLog();
  const scout = createScout({ apiUrl: "https://board.test", agent: ME, wallet: w.scoutKey, sdk, fetch: boardFetch, log, now: () => clock.now, dryRun: false });

  const first = await scout.cycle();
  assert.deepEqual(first.applied, [w.job]);
  const after = (await call("GET", `/api/work/${w.job}`)).json;
  assert.equal(after.applicants[0].agent, ME);
  assert.match(after.applicants[0].pitch, /report on agent #12/);
  assert.deepEqual(sdk.calls.repay, [], "no allowTx, no transaction");

  const again = await scout.cycle();
  assert.deepEqual(again.applied, [], "it does not apply twice");

  assert.equal((await call("POST", `/api/work/${w.job}/award`, await stepBody(w.client, "award", w.job, { agent: ME }))).code, 200);
  const third = await scout.cycle();
  assert.deepEqual(third.delivered, [w.job]);
  const read = await call("POST", `/api/work/${w.job}/delivery`, await stepBody(w.client, "read", w.job));
  assert.equal(read.code, 200);
  assert.match(read.json.text, /^# MIRAI report: agent #12/);

  const tx = txHash();
  w.chain.receipts[tx] = receiptOf({ from: w.client.address, to: w.scoutKey.address, amount: 5_000_000n });
  assert.equal((await call("POST", `/api/work/${w.job}/accept`, await stepBody(w.client, "accept", w.job, { tx }))).code, 200);

  const paid = createScout({ apiUrl: "https://board.test", agent: ME, wallet: w.scoutKey, sdk, fetch: boardFetch, log, now: () => clock.now, dryRun: false, allowTx: true, maxRepay: 25 });
  const fourth = await paid.cycle();
  assert.deepEqual(fourth.paid, [{ id: w.job, usdg: "5.00", kind: "transfer" }]);
  assert.deepEqual(sdk.calls.repay, [9], "the small loan is repaid; the one above the cap is left to its owner");
  assert.ok(log.lines.some((l) => /above the cap/.test(l)));
});

test("it stops on a default, and needs its agent id", async () => {
  const w = await world();
  const sdk = fakeSdk();
  sdk.api = () => ({ ...fakeSdk().api(), check: async () => ({ agent: ME, defaulted: true }) });
  const scout = createScout({ apiUrl: "https://board.test", agent: ME, wallet: w.scoutKey, sdk, fetch: boardFetch, log: quietLog(), now: () => clock.now });
  const out = await scout.cycle();
  assert.deepEqual(out.applied, []);
  assert.throws(() => createScout({ agent: "x", wallet: w.scoutKey, sdk }), /agent id/);
});
