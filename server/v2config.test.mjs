// node --test server/v2config.test.mjs: the v2 config block, the Ethos attestation stub and the leases route, with
// a fake request and response. No port, no chain (the leases route is only checked while AgentLease is absent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { v2Config, v2Public, v2Reset, handleV2, V2_KEYS } from "./v2config.mjs";
import { ethosMessage } from "../public/js/go-ethos-msg.js";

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
async function signed(over = {}) {
  const owner = Wallet.createRandom(), issuedAt = Math.floor(Date.now() / 1000);
  const f = { agentId: 9, owner: owner.address, profileId: 4242, profileWallet: owner.address, issuedAt, ...over };
  const msg = ethosMessage({ chainId: 31337, lane: LANE, ...f });
  return { ...f, ownerSignature: await owner.signMessage(msg) };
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

test("mainnet today: Phase 1 contracts live, Phase 2 still empty", () => {
  process.env.CHAIN_ID = "4663"; v2Reset();
  const p = v2Public();
  const PHASE1 = ["autoRepay", "lineKey", "agentLease", "incomeRouter"];
  for (const k of V2_KEYS) {
    if (PHASE1.includes(k)) assert.match(p[k], /^0x[0-9a-fA-F]{40}$/, k);
    else assert.equal(p[k], "", k);
  }
  assert.ok(p.fromBlock > 0);
});

test("GET /api/ethos/attest describes the route and says it is not open", async () => {
  local({ ethosLane: LANE });
  const r = await call("GET", "/api/ethos/attest");
  assert.equal(r.code, 200);
  assert.equal(r.body.open, false);
  assert.equal(r.body.contract.route, "POST /api/ethos/attest");
  assert.match(r.body.contract.message, /MIRAI Ethos lane · attest/);
});

test("POST checks the request, then refuses without an attester key", async () => {
  local({ ethosLane: LANE });
  delete process.env.ETHOS_ATTESTER_KEY_FILE;
  assert.equal((await call("POST", "/api/ethos/attest", "not json")).code, 400);
  assert.equal((await call("POST", "/api/ethos/attest", { ...(await signed()), profileId: 0 })).code, 400);
  assert.equal((await call("POST", "/api/ethos/attest", { ...(await signed()), issuedAt: 1 })).code, 400);
  const bad = await signed(); bad.ownerSignature = (await signed()).ownerSignature;
  assert.equal((await call("POST", "/api/ethos/attest", bad)).code, 401);
  const other = await signed({ profileWallet: Wallet.createRandom().address });
  assert.equal((await call("POST", "/api/ethos/attest", other)).code, 401, "a separate profile wallet must sign too");
  const ok = await call("POST", "/api/ethos/attest", await signed());
  assert.equal(ok.code, 503);
  assert.equal(ok.body.code, "no_attester");
  assert.match(ok.body.error, /not open yet/);
});

test("POST with an attester key file present still signs nothing (501)", async () => {
  local({ ethosLane: LANE });
  const f = join(dir, "attester-placeholder.json"); writeFileSync(f, "{}");
  process.env.ETHOS_ATTESTER_KEY_FILE = f;
  const r = await call("POST", "/api/ethos/attest", await signed());
  delete process.env.ETHOS_ATTESTER_KEY_FILE;
  assert.equal(r.code, 501);
  assert.equal(r.body.code, "not_built");
});

test("POST without a lane address says the lane is not deployed", async () => {
  local({});
  const owner = Wallet.createRandom(), issuedAt = Math.floor(Date.now() / 1000);
  const f = { agentId: 9, owner: owner.address, profileId: 7, profileWallet: owner.address, issuedAt };
  const r = await call("POST", "/api/ethos/attest", { ...f, ownerSignature: await owner.signMessage(ethosMessage({ chainId: 31337, lane: "", ...f })) });
  assert.equal(r.code, 503);
  assert.equal(r.body.code, "no_lane");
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
