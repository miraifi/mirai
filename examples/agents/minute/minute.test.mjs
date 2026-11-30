// node --test examples/agents/minute/minute.test.mjs
// The minute fleet through its handler: no port, no chain. Random wallets pay with real EIP-3009 signatures; the
// facilitator and MIRAI's API are mocked.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Wallet } from "ethers";
import { createMinuteService, loadWorkers, requirementsFor, paymentProblem, decodePayment, NETWORK, USDG } from "./minute.mjs";
import { buildPayment } from "./hire.mjs";

const NOW = 1_800_000_000;
const fleet = () => loadWorkers([0, 1, 2].map((i) => ({ id: `w${i}`, agent: 700 + i, name: `worker ${i}`, wallet: Wallet.createRandom().address, rate: "0.10", maxMinutes: 10 })));

function fakeReq(method, path, body, headers = {}) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  return { method, url: path, headers, async *[Symbol.asyncIterator]() { for (const b of raw) yield b; } };
}
async function hit(svc, method, path, body, headers) {
  const res = { code: 0, headers: {}, body: "", writeHead(c, h) { this.code = c; Object.assign(this.headers, h || {}); return this; }, end(b) { this.body = b ?? ""; } };
  await svc.handler(fakeReq(method, path, body, headers), res);
  return { code: res.code, headers: res.headers, json: res.body ? JSON.parse(res.body) : null };
}
// MIRAI's API and the facilitator, mocked; every call is recorded
function mocks({ valid = true, settleOk = true } = {}) {
  const calls = [];
  const fetch = async (u, opt = {}) => {
    calls.push(u);
    const url = new URL(u);
    let body = {};
    if (url.pathname === "/verify") body = { isValid: valid, invalidReason: valid ? undefined : "insufficient_funds", payer: JSON.parse(opt.body).paymentPayload.payload.authorization.from };
    else if (url.pathname === "/settle") body = settleOk ? { success: true, transaction: "0x" + "ee".repeat(32), network: NETWORK } : { success: false, errorReason: "nonce used" };
    else if (url.pathname === "/api/check") body = { agent: 12, inPool: true, tier: "started", line: 5, owed: 0, loansRepaid: 2, repaidUsdg: 10.04, late: 0, defaulted: false, block: 9 };
    else if (url.pathname === "/api/score") body = url.searchParams.get("agents") ? { items: [{ agent: 12, score: 50, floor: "footing" }, { agent: 13, score: 300, floor: "frame" }] } : { agent: 12, score: 50, floor: "footing" };
    else if (url.pathname === "/api/metrics") body = { block: 9, agents: 3, backers: 1, open: { loans: 1 }, defaultRate: 0, last7d: {}, last30d: {} };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, calls };
}
const job = { minutes: 3, task: { kind: "agent-report", agent: 12 } };

test("a job is answered with a 402 for exactly minutes x rate, to the assigned worker's wallet, in USDG on 4663", async () => {
  const workers = fleet();
  const svc = createMinuteService({ workers, origin: "https://minute.test", now: () => NOW, ...mocks() });
  const r = await hit(svc, "POST", "/jobs", job);
  assert.equal(r.code, 402);
  const req = r.json.accepts[0];
  assert.equal(r.json.x402Version, 1);
  assert.equal(req.maxAmountRequired, "300000");
  assert.equal(req.asset, USDG);
  assert.equal(req.network, "eip155:4663");
  assert.equal(req.resource, "https://minute.test/jobs");
  assert.deepEqual(req.extra, { name: "Global Dollar", version: "1" });
  const w = workers.find((x) => x.id === r.json.job.worker);
  assert.equal(req.payTo, w.wallet);
  assert.equal(r.json.job.agent, w.agent);
  const again = await hit(svc, "POST", "/jobs", job);
  assert.equal(again.json.job.worker, r.json.job.worker, "the same job goes to the same worker");
  const named = await hit(svc, "POST", "/jobs", { ...job, worker: "w2" });
  assert.equal(named.json.accepts[0].payTo, workers[2].wallet);
});

test("dry run: the payment is checked and verified, the work is served, nothing is settled", async () => {
  const workers = fleet(), m = mocks(), hirer = Wallet.createRandom();
  const svc = createMinuteService({ workers, facilitatorUrl: "https://facilitator.test", now: () => NOW, ...m });
  const req = (await hit(svc, "POST", "/jobs", job)).json.accepts[0];
  const { header } = await buildPayment(hirer, req, { now: NOW });
  const r = await hit(svc, "POST", "/jobs", job, { "x-payment": header });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.paid.settled, false);
  assert.equal(r.json.paid.tx, null);
  assert.equal(r.json.paid.amount, "0.30");
  assert.equal(r.json.paid.verified, "facilitator");
  assert.match(r.json.result.summary, /Agent #12: score 50 \(footing\), 2 loans repaid/);
  assert.ok(m.calls.some((u) => u.endsWith("/verify")));
  assert.ok(!m.calls.some((u) => u.endsWith("/settle")), "a dry run never settles");
  assert.equal(decodePayment(r.headers["x-payment-response"]).success, false);
  const back = await hit(svc, "GET", `/jobs/${r.json.job}`);
  assert.equal(back.code, 200);
  assert.equal(back.json.result.agent, 12);
  const reuse = await hit(svc, "POST", "/jobs", job, { "x-payment": header });
  assert.equal(reuse.code, 402);
  assert.match(reuse.json.error, /already used/);
  assert.equal(svc.manifest().workers.find((w) => w.id === r.json.worker).jobsDone, 1);
});

test("live: settled through the facilitator after the work, with the transaction in X-PAYMENT-RESPONSE", async () => {
  const workers = fleet(), m = mocks(), hirer = Wallet.createRandom();
  assert.throws(() => createMinuteService({ workers, live: true }), /FACILITATOR_URL/);
  const svc = createMinuteService({ workers, live: true, facilitatorUrl: "https://facilitator.test", now: () => NOW, ...m });
  const body = { minutes: 2, task: { kind: "compare", agents: [12, 13] } };
  const req = (await hit(svc, "POST", "/jobs", body)).json.accepts[0];
  const r = await hit(svc, "POST", "/jobs", body, { "payment-signature": (await buildPayment(hirer, req, { now: NOW })).header });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.paid.settled, true);
  assert.equal(r.json.result.best, 13);
  const pr = decodePayment(r.headers["x-payment-response"]);
  assert.equal(pr.success, true);
  assert.equal(pr.transaction, "0x" + "ee".repeat(32));
  assert.equal(svc.manifest().workers.find((w) => w.id === r.json.worker).earned, "0.20");

  const bad = createMinuteService({ workers, live: true, facilitatorUrl: "https://facilitator.test", now: () => NOW, ...mocks({ settleOk: false }) });
  const req2 = (await hit(bad, "POST", "/jobs", body)).json.accepts[0];
  const r2 = await hit(bad, "POST", "/jobs", body, { "x-payment": (await buildPayment(hirer, req2, { now: NOW })).header });
  assert.equal(r2.code, 402);
  assert.match(r2.json.error, /withheld/);
  assert.equal(r2.json.result, undefined);
});

test("payments refused: wrong payee, wrong amount, expired, not yet valid, too long, someone else's signature, facilitator says no", async () => {
  const workers = fleet(), hirer = Wallet.createRandom(), other = Wallet.createRandom();
  const svc = createMinuteService({ workers, facilitatorUrl: "https://facilitator.test", now: () => NOW, ...mocks() });
  const req = (await hit(svc, "POST", "/jobs", job)).json.accepts[0];
  const cases = [
    [{ ...req, payTo: Wallet.createRandom().address }, {}, /another wallet/],
    [{ ...req, maxAmountRequired: "299999" }, {}, /exactly 0\.30/],
    [req, { now: NOW - 400 }, /expired/],
    [req, { now: NOW + 100 }, /not valid yet/],
  ];
  for (const [r, o, re] of cases) {
    const { header } = await buildPayment(hirer, r, { now: NOW, ...o });
    const out = await hit(svc, "POST", "/jobs", job, { "x-payment": header });
    assert.equal(out.code, 402);
    assert.match(out.json.error, re);
  }
  const { payload } = await buildPayment(hirer, req, { now: NOW });
  const long = structuredClone(payload); long.payload.authorization.validBefore = String(NOW + 7200);
  assert.match(paymentProblem(long, req, NOW), /too long|signature/);
  const forged = structuredClone(payload); forged.payload.authorization.from = other.address;
  assert.match(paymentProblem(forged, req, NOW), /not the payer's/);
  assert.match(paymentProblem({ ...payload, network: "base" }, req, NOW), /eip155:4663/);
  assert.equal((await hit(svc, "POST", "/jobs", job, { "x-payment": "not base64 json" })).code, 402);
  const no = createMinuteService({ workers, facilitatorUrl: "https://facilitator.test", now: () => NOW, ...mocks({ valid: false }) });
  const out = await hit(no, "POST", "/jobs", job, { "x-payment": (await buildPayment(hirer, req, { now: NOW })).header });
  assert.equal(out.code, 402);
  assert.match(out.json.error, /insufficient_funds/);
});

test("limits: minutes, tasks, body size, workers; a full fleet refuses before asking for payment", async () => {
  const svc = createMinuteService({ workers: fleet(), now: () => NOW, ...mocks(), dayCap: 1 });
  for (const minutes of [0, 11, 2.5, "3"]) assert.equal((await hit(svc, "POST", "/jobs", { ...job, minutes })).code, 400, String(minutes));
  assert.equal((await hit(svc, "POST", "/jobs", { minutes: 1, task: { kind: "mine-bitcoin" } })).code, 400);
  assert.equal((await hit(svc, "POST", "/jobs", { minutes: 1, task: { kind: "compare", agents: [1] } })).code, 400);
  assert.equal((await hit(svc, "POST", "/jobs", { minutes: 1, task: { kind: "agent-report", agent: -4 } })).code, 400);
  assert.equal((await hit(svc, "POST", "/jobs", { ...job, worker: "nobody" })).code, 400);
  assert.equal((await hit(svc, "POST", "/jobs", "x".repeat(5000))).code, 413);
  assert.equal((await hit(svc, "POST", "/jobs", "{oops")).code, 400);
  for (const p of ["/jobs/..", "/jobs/.", "/jobs/%2e%2e", "/jobs/%2E", "/jobs/" + "a".repeat(31)]) assert.equal((await hit(svc, "GET", p)).code, 404, p);
  assert.equal((await hit(svc, "GET", "/jobs")).code, 405);
  // one job a day: the second is refused with a 503, never a 402
  const hirer = Wallet.createRandom();
  const req = (await hit(svc, "POST", "/jobs", job)).json.accepts[0];
  assert.equal((await hit(svc, "POST", "/jobs", job, { "x-payment": (await buildPayment(hirer, req, { now: NOW })).header })).code, 200);
  const full = await hit(svc, "POST", "/jobs", job);
  assert.equal(full.code, 503);
  assert.match(full.json.error, /nothing was charged/);
  assert.throws(() => loadWorkers([{ id: "a", wallet: "0x0000000000000000000000000000000000000001" }]), /wallet/);
  assert.throws(() => loadWorkers([{ id: "Bad Id", wallet: Wallet.createRandom().address }]), /id/);
  assert.throws(() => loadWorkers([{ id: "a", wallet: Wallet.createRandom().address, rate: "2" }]), /rate/);
});

test("a job that fails is not charged and its authorization can be sent again", async () => {
  const m = mocks(), hirer = Wallet.createRandom();
  let down = true;
  const fetch = async (u, o) => (down && new URL(u).pathname.startsWith("/api/") ? { ok: false, status: 503, json: async () => ({ error: "down" }) } : m.fetch(u, o));
  const svc = createMinuteService({ workers: fleet(), live: true, facilitatorUrl: "https://facilitator.test", now: () => NOW, fetch });
  const req = (await hit(svc, "POST", "/jobs", job)).json.accepts[0];
  const { header } = await buildPayment(hirer, req, { now: NOW });
  const r = await hit(svc, "POST", "/jobs", job, { "x-payment": header });
  assert.equal(r.code, 502);
  assert.ok(!m.calls.some((u) => u.endsWith("/settle")), "never settled");
  down = false;
  assert.equal((await hit(svc, "POST", "/jobs", job, { "x-payment": header })).code, 200);
});

test("the manifest lists the fleet, and the example file loads", async () => {
  const svc = createMinuteService({ workers: fleet(), now: () => NOW, ...mocks() });
  const m = (await hit(svc, "GET", "/manifest")).json;
  assert.equal(m.workers.length, 3);
  assert.equal(m.workers[0].rate, "0.10");
  assert.match(m.mode, /dry run/);
  assert.equal((await hit(svc, "GET", "/health")).json.ok, true);
  const ex = JSON.parse(readFileSync(new URL("./workers.example.json", import.meta.url), "utf8"));
  assert.equal(ex.example, true);
  assert.equal(loadWorkers(ex.workers).length, 3);
  assert.equal(requirementsFor(loadWorkers(ex.workers)[0], 10, "x").maxAmountRequired, "1000000");
});
