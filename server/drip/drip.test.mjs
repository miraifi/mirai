// node --test server/drip/drip.test.mjs
// Starter gas with mocked chain reads and sends (no real send), plus one send on a local anvil when DRIP_ANVIL is set:
//   DRIP_ANVIL=http://127.0.0.1:8554 node --test server/drip/drip.test.mjs      (anvil only, refuses any other chain)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Wallet, JsonRpcProvider, Contract } from "ethers";
import { initDrip, handleDrip } from "./index.mjs";
import { dripMessage } from "../../public/js/app-drip-msg.js";

const dir = mkdtempSync(join(tmpdir(), "mirai-drip-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let ip = 0;
function call(method, path, body, from) {
  return new Promise((resolve) => {
    const chunks = body == null ? [] : [Buffer.from(JSON.stringify(body))];
    const req = { method, headers: { "x-forwarded-for": from || `10.0.0.${++ip}` }, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
    handleDrip(req, {}, new URL("http://x" + path), (_r, code, obj) => resolve({ code, body: obj })).then((h) => { if (!h) resolve({ code: 0 }); });
  });
}
const sends = [];
function mock(over = {}) {
  sends.length = 0;
  return { on: () => true, chainId: () => 4663, dripAddress: () => "0x000000000000000000000000000000000000d1d1", ethBalance: async () => 0n, usdgBalance: async () => 10_000_000n, hasLinedAgent: async () => false, send: async (to, wei) => { sends.push({ to, wei }); return "0x" + "ab".repeat(32); }, ...over };
}
async function ask(w, over = {}, chainId = 4663) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await w.signMessage(dripMessage({ chainId, address: w.address, issued: issuedAt }));
  return call("POST", "/api/drip/starter", { address: w.address, issuedAt, signature, ...over });
}

test("status says on, the amount and today's room", async () => {
  process.env.STARTER_GAS_DAILY = "3"; delete process.env.STARTER_GAS_WEI;
  await initDrip(join(dir, "a"), { deps: mock(), quiet: true });
  const r = await call("GET", "/api/drip/status");
  assert.equal(r.code, 200);
  assert.equal(r.body.on, true);
  assert.equal(r.body.amountWei, "30000000000000");
  assert.equal(r.body.remainingToday, 3);
});

test("off without a key: status off, requests refused in words", async () => {
  await initDrip(join(dir, "b"), { deps: mock({ on: () => false }), quiet: true });
  assert.equal((await call("GET", "/api/drip/status")).body.on, false);
  const r = await ask(Wallet.createRandom());
  assert.equal(r.code, 503); assert.equal(r.body.code, "off");
});

test("one drip per wallet, signed, fresh, persisted", async () => {
  process.env.STARTER_GAS_DAILY = "20";
  const d = join(dir, "c");
  await initDrip(d, { deps: mock(), quiet: true });
  const w = Wallet.createRandom();
  assert.equal((await ask(w, { issuedAt: 1 })).code, 400);
  assert.equal((await ask(w, { signature: await Wallet.createRandom().signMessage("x") })).code, 401);
  const ok = await ask(w);
  assert.equal(ok.code, 200); assert.equal(sends.length, 1); assert.equal(sends[0].wei, 30000000000000n);
  const again = await ask(w);
  assert.equal(again.code, 409); assert.equal(again.body.code, "used");
  const saved = JSON.parse(readFileSync(join(d, "drip.json"), "utf8"));
  assert.ok(saved.wallets[w.address.toLowerCase()].tx);
  await initDrip(d, { deps: mock(), quiet: true });   // a restart keeps the record
  assert.equal((await ask(w)).body.code, "used");
});

test("needs 5 USDG, little ETH, and no agent with a line", async () => {
  await initDrip(join(dir, "d"), { deps: mock({ usdgBalance: async () => 4_999_999n }), quiet: true });
  assert.equal((await ask(Wallet.createRandom())).body.code, "usdg");
  await initDrip(join(dir, "e"), { deps: mock({ ethBalance: async () => 30000000000000n }), quiet: true });
  assert.equal((await ask(Wallet.createRandom())).body.code, "has_eth");
  await initDrip(join(dir, "f"), { deps: mock({ hasLinedAgent: async () => true }), quiet: true });
  assert.equal((await ask(Wallet.createRandom())).body.code, "has_line");
  assert.equal(sends.length, 0);
});

test("daily cap and per-network limit", async () => {
  process.env.STARTER_GAS_DAILY = "2";
  await initDrip(join(dir, "g"), { deps: mock(), quiet: true });
  assert.equal((await ask(Wallet.createRandom())).code, 200);
  assert.equal((await ask(Wallet.createRandom())).code, 200);
  const third = await ask(Wallet.createRandom());
  assert.equal(third.code, 429); assert.equal(third.body.code, "daily");
  process.env.STARTER_GAS_DAILY = "20";
  await initDrip(join(dir, "h"), { deps: mock(), quiet: true });
  const codes = [];
  for (let i = 0; i < 6; i++) { const w = Wallet.createRandom(); const t = Math.floor(Date.now() / 1000); codes.push((await call("POST", "/api/drip/starter", { address: w.address, issuedAt: t, signature: await w.signMessage(dripMessage({ chainId: 4663, address: w.address, issued: t })) }, "203.0.113.9")).code); }
  assert.deepEqual(codes.slice(0, 4), [200, 200, 200, 200]);
  assert.equal(codes[4], 429);
});

test("a failed send records nothing and says so", async () => {
  await initDrip(join(dir, "i"), { deps: mock({ send: async () => { throw new Error("nonce too low"); } }), quiet: true });
  const w = Wallet.createRandom();
  const r = await ask(w);
  assert.equal(r.code, 503); assert.equal(r.body.code, "send");
});

test("anvil: a real send from a local key file", { skip: !(process.env.DRIP_ANVIL && process.env.DRIP_DEPLOY) }, async () => {
  const rpc = process.env.DRIP_ANVIL;
  const p = new JsonRpcProvider(rpc, 31337, { staticNetwork: true });
  assert.equal(Number((await p.getNetwork()).chainId), 31337, "anvil only");
  const dep = JSON.parse(readFileSync(process.env.DRIP_DEPLOY, "utf8"));
  const key = new Wallet("0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"); // anvil account 9
  const kf = join(dir, "starter-gas.json"); writeFileSync(kf, JSON.stringify({ address: key.address, privateKey: key.privateKey }), { mode: 0o600 });
  const root = new URL("../../", import.meta.url).pathname;
  Object.assign(process.env, { CHAIN_ID: "31337", LOCAL_RPC: rpc, STARTER_GAS_KEY_FILE: kf, STARTER_GAS_DAILY: "20", LOCAL_DEPLOYMENTS: relative(root, process.env.DRIP_DEPLOY) });
  delete process.env.STARTER_GAS_WEI;
  await initDrip(join(dir, "anvil"), { quiet: true });          // the real chain side, reading anvil
  const user = Wallet.createRandom();
  const minter = new Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", p);
  const usdg = new Contract(dep.usdg, ["function mint(address,uint256)"], minter);
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await user.signMessage(dripMessage({ chainId: 31337, address: user.address, issued: issuedAt }));
  const body = { address: user.address, issuedAt, signature };
  const poor = await call("POST", "/api/drip/starter", body);
  assert.equal(poor.code, 409); assert.equal(poor.body.code, "usdg", "no USDG yet: refused, nothing sent");
  await (await usdg.mint(user.address, 5_000_000n)).wait();
  const ok = await call("POST", "/api/drip/starter", body);
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  await p.waitForTransaction(ok.body.tx, 1, 30000);
  assert.equal(await p.getBalance(user.address), 30000000000000n);
  assert.equal((await call("POST", "/api/drip/starter", body)).body.code, "used");
});
