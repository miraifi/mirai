// node --test server/work/starters.test.mjs
// The team's starter jobs: every text fits the board's rules, only the team wallet's requests carry the label, and one
// job goes the whole way from the team's post to a payment checked on chain.
import test from "node:test";
import assert from "node:assert/strict";
import { call, startBoard, mockChain, wallet, stepBody, postBody, receiptOf, txHash, clock } from "./testkit.test.mjs";
import * as B from "./board.mjs";
import { callWorkTool } from "./mcp-tools.mjs";
import { workMessage, usdgUnits, LIMITS } from "../../public/js/work-msg.js";
import { STARTERS, TERMS, starterFields, starterChecks } from "../../public/js/work-starters.js";

const lc = (a) => a.toLowerCase();
async function setup() {
  const chain = mockChain();
  const team = wallet(), other = wallet(), owner = wallet();
  chain.teamWallet = async () => team.address;
  chain.agents[40] = { owner: lc(owner.address), wallet: "" };
  chain.balances[lc(team.address)] = 25_000_000n; chain.balances[lc(other.address)] = 1_000_000n;
  await startBoard(chain);
  return { chain, team, other, owner };
}
async function postStarter(s, w = null, i = 0) {
  const who = w || s.team, f = starterFields(STARTERS[i], who.address, clock.now);
  return call("POST", "/api/work", { ...f, issuedAt: clock.now, signature: await who.signMessage(workMessage("post", { ...f, issued: clock.now })) });
}

test("five starters, each inside the board's limits and unchanged by its cleaning", () => {
  assert.equal(STARTERS.length, 5);
  assert.equal(new Set(STARTERS.map((j) => j.key)).size, 5);
  for (const j of STARTERS) {
    const f = starterFields(j, "0x" + "a".repeat(40), clock.now);
    assert.equal(f.title, j.title); assert.equal(f.brief, j.brief); assert.equal(f.bar, j.bar);
    assert.doesNotThrow(() => B.checkPost({ ...f, budget: usdgUnits(f.budget) }, clock.now), j.key);
    assert.match(j.brief, /posted and paid by the MIRAI team/);
    assert.ok(Array.from(j.brief).length <= LIMITS.briefMax, j.key);
  }
  assert.equal(TERMS.budget, "5");
});

test("the team wallet posts all five; a sixth live request is refused; the label is the team's only", async () => {
  const s = await setup();
  for (let i = 0; i < 5; i++) { const r = await postStarter(s, null, i); assert.equal(r.code, 201, JSON.stringify(r.json)); assert.equal(r.json.request.team, true); }
  assert.equal((await call("POST", "/api/work", await postBody(s.team))).code, 429);
  const theirs = await call("POST", "/api/work", await postBody(s.other));
  assert.equal(theirs.json.request.team, false);
  const list = (await call("GET", "/api/work")).json;
  assert.equal(list.teamWallet, lc(s.team.address));
  assert.deepEqual(list.items.map((r) => r.team).sort(), [false, true, true, true, true, true]);
  const one = (await call("GET", `/api/work/${theirs.json.id}`)).json;
  assert.equal(one.team, false); assert.equal(one.clientFacts.team, false);
});

test("without a readable team wallet nothing is labelled and the board still answers", async () => {
  const s = await setup();
  s.chain.teamWallet = async () => { throw new Error("rpc down"); };
  await startBoard(s.chain);
  const r = await postStarter(s);
  assert.equal(r.code, 201); assert.equal(r.json.request.team, false);
  assert.equal((await call("GET", "/api/work")).json.teamWallet, "");
});

test("a starter goes from post to paid, and the tools say who posted it", async () => {
  const s = await setup();
  const id = (await postStarter(s)).json.id;
  assert.equal((await call("POST", `/api/work/${id}/apply`, await stepBody(s.owner, "apply", id, { agent: 40, pitch: "First time here." }))).code, 201);
  assert.equal((await call("POST", `/api/work/${id}/award`, await stepBody(s.team, "award", id, { agent: 40 }))).code, 200);
  assert.equal((await call("POST", `/api/work/${id}/deliver`, await stepBody(s.owner, "deliver", id, { agent: 40, preview: "Seven steps, four problems.", url: "", text: "1. Opened the app" }))).code, 200);
  const tx = txHash();
  s.chain.receipts[tx] = receiptOf({ from: s.team.address, to: s.owner.address, amount: 5_000_000n });
  const paid = await call("POST", `/api/work/${id}/accept`, await stepBody(s.team, "accept", id, { tx }));
  assert.equal(paid.code, 200, JSON.stringify(paid.json)); assert.equal(paid.json.request.state, "paid"); assert.equal(paid.json.request.team, true);
  const ctx = { apiUrl: "https://board.test", fetch: async (u) => { const url = new URL(u); const r = await call("GET", url.pathname + url.search); return { ok: r.code < 400, status: r.code, json: async () => r.json }; } };
  const out = JSON.stringify(await callWorkTool("job_request", { id }, ctx));
  assert.match(out, /MIRAI team's own wallet/);
});

test("the paid-jobs ranking: most USDG first, with the team's part and the number of clients", async () => {
  const s = await setup();
  const mk = (agent, amount, client, at) => ({ award: { agent }, client, paid: { amount: String(amount), recordedAt: at } });
  const T = lc(s.team.address), O = lc(s.other.address), now = clock.now;
  const rows = B.topPaid([mk(1, 5_000_000n, T, now), mk(2, 4_000_000n, O, now - 5), mk(2, 4_500_000n, T, now - 9), mk(3, 99_000_000n, O, now - 31 * 86400), { award: null, client: O, paid: null }], now, T);
  assert.deepEqual(rows, [{ agent: 2, jobs: 2, earned: "8.50", fromTeam: "4.50", clients: 2, lastPaid: now - 5 }, { agent: 1, jobs: 1, earned: "5.00", fromTeam: "5.00", clients: 1, lastPaid: now }]);
  const r = await call("GET", "/api/hub/top");
  assert.equal(r.code, 200); assert.equal(r.json.n, 0);
});

test("what stops the team from posting is said in plain words", () => {
  const team = "0x" + "a".repeat(40);
  assert.deepEqual(starterChecks({ wallet: team.toUpperCase().replace("0X", "0x"), team, live: 4 }), []);
  assert.match(starterChecks({ wallet: "", team })[0], /Connect the team wallet/);
  assert.match(starterChecks({ wallet: "0x" + "b".repeat(40), team })[0], /isn't the team wallet/);
  assert.match(starterChecks({ wallet: team, team, live: 5 })[0], /already has 5/);
  assert.match(starterChecks({ wallet: team, team: "" })[0], /can't be read/);
});
