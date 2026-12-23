// node --test server/v2config.test.mjs: the v2 config block, the Ethos lane while it is closed and the leases route, with
// a fake request and response. No port, no chain (the leases route is only checked while AgentLease is absent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { v2Config, v2Public, v2Reset, handleV2, V2_KEYS } from "./v2config.mjs";
import { readProfile } from "./ethos.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "mirai-v2cfg-"));
const LANE = "0x5f3f1dBD7B74C6B46e8c44f98792A1dAf8d69154";
function local(v2) {
  const f = join(dir, `dep-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(f, JSON.stringify({ pool: "0xa513E6E4b8f2a923D98304ec87F64353C4D5C853", v2 }));
  process.env.CHAIN_ID = "31337";
  process.env.LOCAL_DEPLOYMENTS = relative(ROOT, f);
  v2Reset();
}
function call(method, path, body) {
  return new Promise((resolve) => {
    const chunks = body == null ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
    const req = { method, headers: {}, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
    const res = {};
    const send = (_res, code, obj) => resolve({ code, body: obj });
    handleV2(req, res, new URL("http://x" + path), send).then((handled) => { if (!handled) resolve({ code: 0, body: null }); });
  });
}
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("reads the v2 block; a missing or bad address is empty", () => {
  local({ autoRepay: "0x0e801d84fa97b50751dbf25036d067dcf18858bf", lineKey: "nope", ethosLane: LANE, fromBlock: 42 });
  const c = v2Config();
  assert.equal(c.addresses.autoRepay, "0x0E801D84Fa97b50751Dbf25036d067dCf18858bF");
  assert.equal(c.addresses.lineKey, "");
  assert.equal(c.fromBlock, 42);
  const p = v2Public();
  assert.deepEqual(Object.keys(p).sort(), [...V2_KEYS, "fromBlock"].sort());
  assert.equal(p.ethosLane, LANE);
});

test("mainnet today: Phase 1, the Ethos lane and the fee engine live, the rest still empty", () => {
  process.env.CHAIN_ID = "4663"; v2Reset();
  const p = v2Public();
  const LIVE = ["autoRepay", "lineKey", "agentLease", "incomeRouter", "ethosLane", "revenueRouter", "buyAndBack", "dailySplit", "dailyFeeder"];
  for (const k of V2_KEYS) {
    if (LIVE.includes(k)) assert.match(p[k], /^0x[0-9a-fA-F]{40}$/, k);
    else assert.equal(p[k], "", k);
  }
  assert.ok(p.fromBlock > 0);
});

test("the Ethos lane is closed without its contract or its key, and signs nothing", async () => {
  process.env.ETHOS_ATTESTER_KEY_FILE = join(dir, "no-such-key.json");
  const owner = Wallet.createRandom().address;
  for (const v2 of [{}, { ethosLane: LANE }]) {
    local(v2);
    const g = await call("GET", "/api/ethos/attest"); assert.equal(g.code, 200); assert.equal(g.body.open, false); assert.equal(g.body.contract.route, "POST /api/ethos/attest");
    const l = await call("GET", "/api/ethos/lane?owner=" + owner); assert.equal(l.code, 200); assert.equal(l.body.live, false); assert.equal(l.body.stop, "closed");
    const p = await call("POST", "/api/ethos/attest", { agentId: 9, owner }); assert.equal(p.code, 503); assert.equal(p.body.signature, undefined);
  }
  for (const bad of ["not json", "[]", { agentId: -1, owner }, { agentId: "9x", owner }, { agentId: 9, owner: "0x12" }]) assert.equal((await call("POST", "/api/ethos/attest", bad)).code, 400);
  assert.equal((await call("DELETE", "/api/ethos/attest")).code, 405);
});

test("only an active Ethos profile that lists this very wallet counts", () => {
  const a = "0x5EB8Afb52104eCf67E9723B778855039dEAfD7c5", good = { profileId: 10, displayName: "ze<b>ta", score: 1431, status: "ACTIVE", userkeys: ["address:" + a, "profileId:10"] };
  assert.deepEqual(readProfile(good, a.toLowerCase()), { id: 10, name: "zebta", score: 1431, flagged: false, link: "https://app.ethos.network/profile/" + a });
  for (const o of [{ profileId: null }, { profileId: 0 }, { profileId: "10" }, { status: "INACTIVE" }, { status: "MERGED" }, { userkeys: [] }, { userkeys: ["profileId:10"] }, { score: "1431" }, { score: 2801 }, { score: null }]) assert.equal(readProfile({ ...good, ...o }, a), null, JSON.stringify(o));
  assert.equal(readProfile(null, a), null);
  // what the live API answers for a wallet it has never seen: a number, and no profile
  assert.equal(readProfile({ profileId: null, score: 1200, status: "INACTIVE", userkeys: ["address:" + a] }, a), null);
});

test("leases: not live without an AgentLease address; other paths fall through", async () => {
  local({});
  const r = await call("GET", "/api/v2/leases");
  assert.equal(r.code, 200);
  assert.equal(r.body.live, false);
  assert.deepEqual(r.body.items, []);
  assert.equal((await call("POST", "/api/v2/leases")).code, 405);
  assert.equal((await call("GET", "/api/other")).code, 0);
});
