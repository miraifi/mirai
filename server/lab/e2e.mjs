// MIRAI Lab end to end, on a local anvil (port 8552) and the lab test server (port 9350):
//   1. starts a fresh anvil on 8552 and deploys the lab with contracts/script/DeployLab.s.sol (no demo);
//   2. starts the lab API, MCP and pages on 9350 (LAB_LOCAL=1, a drip key that is an anvil test key);
//   3. runs each draft's flow through the HTTP API: prepare, sign with anvil test keys, send, read back;
//   4. checks the MCP server, the OpenAPI document, the drip and the pages; stops anvil and the server.
// Run from the project root: node server/lab/e2e.mjs   (needs forge and anvil on PATH; nothing leaves this machine)
import { spawn, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { JsonRpcProvider, Wallet, NonceManager, parseEther } from "ethers";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RPC = "http://127.0.0.1:8552", API = "http://127.0.0.1:9350";
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  owner: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  backer: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  payer: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  drip: "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
};
const freePort = (p) => { try { execSync(`lsof -ti tcp:${p} | xargs kill`, { stdio: "ignore" }); } catch {} };
let anvil, server, passed = 0;
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`); };

async function main() {
  freePort(8552);
  freePort(9350);
  anvil = spawn("anvil", ["--port", "8552", "--chain-id", "31337", "--silent"], { stdio: "ignore" });
  const provider = new JsonRpcProvider(RPC, 31337, { staticNetwork: true });
  for (let i = 0; i < 50; i++) { try { await provider.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  console.log("deploying the lab on anvil 8552 …");
  execSync(`forge script script/DeployLab.s.sol:DeployLab --rpc-url ${RPC} --broadcast --private-key ${KEYS.deployer} --out out-lab --cache-path cache-lab`, { cwd: join(ROOT, "contracts"), env: { ...process.env, LAB_DEMO: "0", FOUNDRY_SPARSE_MODE: "true" }, stdio: "ignore" });
  ok("DeployLab ran on anvil (CREATE2 salts)");

  const dir = mkdtempSync(join(tmpdir(), "mirai-lab-e2e-"));
  writeFileSync(join(dir, "drip.key"), KEYS.drip);
  Object.assign(process.env, { LAB_LOCAL: "1", LAB_CHAIN_ID: "31337", LAB_RPC: RPC, LAB_DRIP_KEY_FILE: join(dir, "drip.key"), LAB_DRIP_WEI: "1000000000000000", LAB_PUBLIC_URL: API, LAB_RATE_PER_MIN: "100000" });
  const { startTestServer } = await import("./test-server.mjs");
  server = await startTestServer({ port: 9350, dataDir: dir });
  ok("lab test server on 9350");

  const W = Object.fromEntries(Object.entries(KEYS).map(([k, v]) => [k, new NonceManager(new Wallet(v, provider))]));
  const addr = {};
  for (const [k, w] of Object.entries(W)) addr[k] = await w.getAddress();
  const writer = new NonceManager(Wallet.createRandom().connect(provider));
  addr.writer = await writer.getAddress();
  await provider.send("anvil_setBalance", [addr.writer, "0x56BC75E2D63100000"]);
  await provider.send("anvil_setBalance", [addr.drip, "0x56BC75E2D63100000"]);
  const mem = {};

  const get = async (path) => { const r = await fetch(API + path); const b = await r.json(); if (!r.ok) throw Object.assign(new Error(b.reason || r.status), { body: b, status: r.status }); return b; };
  const post = async (path, body) => { const r = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const b = await r.json(); if (!r.ok) throw Object.assign(new Error(b.reason || r.status), { body: b, status: r.status }); return b; };
  // anvil's block time can run ahead of the clock after many quick blocks: move it from the latest block's time
  const warp = async (s) => {
    const b = await provider.send("eth_getBlockByNumber", ["latest", false]);
    await provider.send("evm_setNextBlockTimestamp", [Number(BigInt(b.timestamp)) + s]);
    await provider.send("evm_mine", []);
    await new Promise((r) => setTimeout(r, 300));
  };

  /** prepare → sign each step with `w` → send → read back; remembers the ids found */
  async function run(action, args, w, label) {
    const p = await post(`/lab/api/${action}`, { from: await w.getAddress(), ...args });
    if (p.kind === "sign") return p;
    let last;
    for (const st of p.steps) {
      const tx = await w.sendTransaction({ to: st.to, data: st.data, value: 0n });
      await tx.wait();
      last = await get(`/lab/api/tx?hash=${tx.hash}`);
      assert.equal(last.status, "success", `${action}: ${last.reason || last.words}`);
      Object.assign(mem, last.found);
    }
    ok(label || `${action} (${p.steps.length} step${p.steps.length > 1 ? "s" : ""})`);
    return { p, last };
  }
  async function refused(action, args, re, label) {
    try { await post(`/lab/api/${action}`, args); } catch (e) { assert.equal(e.status, 422, `${action} status`); assert.match(e.body.reason, re); ok(label || `refused in words: ${e.body.reason.slice(0, 90)}`); return; }
    throw new Error(`${action} was not refused`);
  }
  async function signTyped(w, td) { return w.signer.signTypedData(td.domain, td.types, td.message); }

  // ── basics: drip, test dollars, agent ──
  const st = await get(`/lab/api/drip?address=${addr.writer}`);
  assert.equal(st.enabled, true);
  const fresh = Wallet.createRandom();
  const nowS = Math.floor(Date.now() / 1000);
  const msg = (await get(`/lab/api/drip?address=${fresh.address}`)).message.replace(/issued: \d+/, `issued: ${nowS}`);
  const d1 = await post("/lab/api/drip", { address: fresh.address, issuedAt: nowS, signature: await fresh.signMessage(msg) });
  assert.match(d1.hash, /^0x/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await provider.getBalance(fresh.address), 1000000000000000n);
  ok("drip sent test ETH to a wallet that signed its message");
  try { await post("/lab/api/drip", { address: fresh.address, issuedAt: nowS, signature: await fresh.signMessage(msg) }); assert.fail("second drip"); } catch (e) { assert.equal(e.status, 429); ok(`drip daily cap: ${e.body.reason.slice(0, 60)}`); }

  for (const who of ["owner", "owner", "backer", "payer", "payer"]) await run("mint_test_dollars", { amount: "5" }, W[who], `mint 5 tUSDG for ${who}`);
  await refused("mint_test_dollars", { from: addr.owner, amount: "5.01" }, /at most 5 tUSDG a step/);
  await run("register_agent", { name: "e2e-agent" }, W.owner);
  const agentId = mem.agentId;
  assert.ok(agentId);

  // ── ERC-8460 ──
  await run("create_line", { feeBps: "100", graceSeconds: "60", maxTermSeconds: "3600" }, W.deployer);
  const line = mem.line;
  await run("send_test_dollars", { to: line, amount: "5" }, W.owner, "fund the line");
  await run("mint_test_dollars", { amount: "5" }, W.owner);
  await run("set_credit_limit", { line, agentId, amount: "4" }, W.deployer);
  const q = await get(`/lab/api/quote_loan?line=${line}&agentId=${agentId}&amount=2&termSeconds=600&from=${addr.owner}`);
  assert.equal(q.controller, true);
  assert.equal(q.available, "4 tUSDG");
  ok(`quote_loan: fee ${q.fee}, repay ${q.repay}`);
  await refused("borrow", { from: addr.payer, line, agentId, amount: "1" }, /cannot borrow for agent/);
  await refused("borrow", { from: addr.owner, line, agentId, amount: "4.5" }, /at most 4 tUSDG/);
  await run("borrow", { line, agentId, amount: "2", termSeconds: "600" }, W.owner);
  const loan1 = mem.loanId;
  const li = await get(`/lab/api/line_info?line=${line}&agentId=${agentId}`);
  assert.equal(li.agent.openLoan, loan1);
  ok("line_info reads the open loan back");
  await refused("mark_default", { from: addr.payer, line, loanId: loan1 }, /can be marked defaulted from/);
  await run("repay", { line, loanId: loan1 }, W.payer, "a third party repays (exact approval + repay)");
  assert.equal((await get(`/lab/api/loan_info?line=${line}&loanId=${loan1}`)).status, "Repaid");
  ok("loan 1 reads Repaid");

  // ── ERC-8467 ──
  await run("create_backer", { maxLoan: "3", maxTermSeconds: "3600" }, W.backer);
  const backer = mem.backer;
  await run("send_test_dollars", { to: backer, amount: "5" }, W.backer, "fund the backer");
  await run("backer_allowance", { backer, line, amount: "3" }, W.backer);
  const c = await post("/lab/api/backer_consent", { from: addr.owner, line, agentId, backer, amount: "3" });
  assert.equal(c.kind, "sign");
  const sig = await signTyped(W.owner, c.typedData);
  ok("the owner signs the BackerConsent typed data");
  await refused("back_agent", { from: addr.backer, backer, line, agentId, amount: "2", deadline: c.next.with.deadline, signature: sig }, /not agent .* consent/);
  await run("back_agent", { backer, line, agentId, amount: "3", deadline: c.next.with.deadline, signature: sig }, W.backer);
  assert.equal((await get(`/lab/api/line_info?line=${line}&agentId=${agentId}`)).agent.backer, backer);
  await run("borrow", { line, agentId, amount: "1", termSeconds: "60" }, W.owner, "borrow under the backer");
  const loan2 = mem.loanId;
  await warp(200);
  await run("mark_default", { line, loanId: loan2 }, W.payer, "anyone marks the backed loan defaulted");
  const loss = await get(`/lab/api/loss_info?line=${line}&loanId=${loan2}`);
  assert.equal(loss.paid, "1 tUSDG");
  ok("the backer was charged the principal (loss_info)");
  await run("recover_loan", { line, loanId: loan2, amount: "2" }, W.payer, "recover: back to the backer, then the fee");
  await run("pay_backer", { line, backer }, W.payer);
  assert.match((await get(`/lab/api/backer_info?backer=${backer}&line=${line}&agentId=${agentId}`)).holds, /^5 tUSDG|^4\.|^5/);
  ok("backer_info reads the backer whole again");

  // ── ERC-8461 ──
  const def = await get(`/lab/api/defaults_of?agentId=${agentId}&trusted=${line}`);
  assert.equal(def.provisional, "1");
  ok("the line's default is in the registry (provisional, under the line)");
  await run("cure_line_default", { line, loanId: loan2 }, W.deployer);
  assert.equal((await get(`/lab/api/defaults_of?agentId=${agentId}&trusted=${line}`)).cured, "1");
  ok("defaults_of reads it cured");
  await run("record_default", { agentId, owner: addr.owner, principal: "1", line, loanId: "99" }, W.payer, "a lender records a default itself");
  const rec = mem.recordId;
  await run("void_record", { recordId: rec }, W.payer, "and voids it within the window");

  // ── ERC-8464 ──
  await run("create_payee", { agentId }, W.owner);
  const payee = mem.payee;
  await run("add_creditor", { payee, creditor: line, maxShareBps: "5000" }, W.owner);
  await run("borrow", { line, agentId, amount: "1", termSeconds: "600" }, W.owner, "borrow again");
  const loan3 = mem.loanId;
  await refused("remove_creditor", { from: addr.owner, payee, creditor: line }, /still has a claim/);
  await run("pay_as_customer", { to: payee, amount: "5" }, W.payer, "a customer pays the agent's payee");
  await run("sweep_payee", { payee }, W.payer, "anyone sweeps the payee");
  assert.equal((await get(`/lab/api/loan_info?line=${line}&loanId=${loan3}`)).status, "Repaid");
  ok("the sweep repaid the line first");

  // ── ERC-8459 / ERC-8462 / ERC-8463 ──
  const s1 = await post("/lab/api/launch_token", { from: addr.owner, name: "Lab Coin", symbol: "LABC", quoteIn: "5", lockSeconds: "600", agentId });
  assert.equal(s1.kind, "sign");
  const authSig = await signTyped(W.owner, s1.typedData);
  ok("the creator signs the ERC-8462 authorization for its identity");
  await run("launch_token", { name: "Lab Coin", symbol: "LABC", quoteIn: "5", lockSeconds: "600", agentId, deadline: s1.next.with.deadline, signature: authSig }, W.owner, "launch: pool, lock, declarations, fee stream");
  const token = mem.token, lockId = mem.lockId;
  await run("buy_token", { token, quoteIn: "2" }, W.payer);
  await run("claim_creator_fees", { token }, W.payer, "anyone claims the creator fees to the recipient");
  const info = await get(`/lab/api/launch_info?token=${token}`);
  assert.equal(info.declaration.kind, "Erc8376");
  assert.equal(info.declaration.agentId, agentId);
  assert.equal(info.fees.claimable, "0 tUSDG");
  ok(`launch_info: declared with agent ${agentId}, lock ${info.lock.words}`);
  await refused("release_lock", { from: addr.payer, lockId }, /locked until/);
  await run("extend_lock", { lockId, addSeconds: "60" }, W.owner);
  await warp(700);
  await run("release_lock", { lockId }, W.payer, "anyone releases the lapsed lock to the beneficiary");
  await run("lock_pool_tokens", { pair: info.pair, amount: "0.001", lockSeconds: "600" }, W.owner, "lock pool tokens again");
  assert.match((await get(`/lab/api/lock_info?lockId=${mem.lockId}`)).words, /locked, unlocks in/);
  await refused("send_test_dollars", { from: addr.owner, to: line, amount: "7" }, /at most 5 tUSDG/);

  // ── ERC-8465 ──
  await run("create_market", { name: "Lab Stock", symbol: "LSTK", price: "0.01" }, W.deployer);
  const { pool, feed, base } = mem;
  await run("create_cml", { termSeconds: "3600" }, W.deployer);
  const cml = mem.cml;
  await run("mint_test_dollars", { amount: "5", to: cml }, W.deployer, "fund the escrow");
  await run("cml_set_pool", { cml, pool, feed }, W.deployer);
  const baseToken = new (await import("ethers")).Contract(base, ["function transfer(address,uint256) returns (bool)"], W.deployer);
  await (await baseToken.transfer(addr.owner, parseEther("1000"))).wait();
  await refused("cml_open", { from: addr.owner, cml, pool, baseIn: "400", quoteToBorrow: "3" }, /at most 2 tUSDG/);
  await run("cml_open", { cml, pool, baseIn: "400", quoteToBorrow: "2", agentId }, W.owner, "open: base matched with lent quote");
  const pos = mem.positionId;
  await run("swap_range_pool", { pool, amountIn: "3" }, W.payer, "trades earn the position fees");
  await run("cml_apply_fees", { cml, positionId: pos }, W.payer, "fees repay the lender first");
  await refused("cml_unwind", { from: addr.payer, cml, positionId: pos }, /not unwindable/);
  await run("set_feed_price", { feed, price: "0.0005" }, W.deployer);
  await run("cml_unwind", { cml, positionId: pos }, W.payer, "anyone unwinds at the feed's price");
  assert.equal((await get(`/lab/api/cml_info?cml=${cml}&positionId=${pos}`)).position.status, "Unwound");
  await run("set_feed_price", { feed, price: "0.01" }, W.deployer);
  await run("mint_test_dollars", { amount: "5", to: cml }, W.deployer);
  await run("cml_open", { cml, pool, baseIn: "100", quoteToBorrow: "0.5" }, W.owner, "open a second position");
  await run("cml_close", { cml, positionId: mem.positionId }, W.owner, "the holder closes by repaying");

  // ── ERC-8458 ──
  await run("set_income_writer", { agentId, writer: addr.writer }, W.owner);
  const payTx = await run("pay_as_customer", { to: addr.owner, amount: "3" }, W.payer, "a customer pays the agent wallet");
  await refused("income_statement", { from: addr.owner, agentId }, /cannot be the agent's owner/);
  const inc1 = await run("income_statement", { agentId }, writer, "the writer posts income statement 1");
  assert.ok(BigInt(inc1.p.statement.file.income.received.amount) >= 3_000_000n);
  await run("pay_as_customer", { to: addr.owner, amount: "1.5" }, W.payer);
  await run("income_statement", { agentId }, writer, "the writer posts income statement 2");
  const chk = await get(`/lab/api/income_statements?agentId=${agentId}`);
  assert.equal(chk.ok, true, chk.fails.join("; "));
  assert.equal(chk.statements.length, 2);
  ok(`income_statements: full rebuild passes (${chk.words})`);
  const proof = await get(`/lab/api/prove_payment?agentId=${agentId}&writer=${addr.writer}&txHash=${payTx.last.hash}&seq=1`);
  assert.equal(proof.onChain, true);
  ok("prove_payment: the verifier contract accepts the proof");

  // ── ERC-8466 ──
  await run("credit_statement", { line, agentId }, writer, "the writer posts credit statement 1");
  await run("credit_default_entry", { line, agentId, loanId: loan2 }, writer, "and the default entry");
  const hist = await get(`/lab/api/credit_history?agentId=${agentId}&writer=${addr.writer}`);
  assert.equal(hist.ok, true, hist.fails.join("; "));
  assert.equal(hist.statements[0].closed.onTime.count, 2);
  assert.equal(hist.statements[0].closed.defaulted.count, 1);
  ok(`credit_history: full rebuild passes (${hist.statements[0].closed.onTime.count} on time, ${hist.statements[0].closed.defaulted.count} defaulted)`);
  const lp = await get(`/lab/api/prove_loan?agentId=${agentId}&writer=${addr.writer}&loanId=${loan1}`);
  assert.equal(lp.onChain, true);
  ok("prove_loan: the leaf verifier accepts the proof");

  // ── MCP, OpenAPI, interfaces, pages ──
  const rpc = (m, params) => post("/lab/mcp", { jsonrpc: "2.0", id: 1, method: m, params });
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "mirai-lab");
  const tl = (await rpc("tools/list")).result.tools;
  ok(`MCP tools/list: ${tl.length} tools`);
  const tc = await rpc("tools/call", { name: "line_info", arguments: { line, agentId } });
  assert.equal(tc.result.isError, false);
  assert.equal(tc.result.structuredContent.agent.agentId, agentId);
  const tb = await rpc("tools/call", { name: "borrow", arguments: { from: addr.owner, line, agentId, amount: "9" } });
  assert.equal(tb.result.isError, true);
  ok(`MCP refusal as a tool error: ${tb.result.content[0].text.slice(0, 80)}`);
  const prep = await rpc("tools/call", { name: "mint_test_dollars", arguments: { from: addr.payer, amount: "1" } });
  assert.equal(prep.result.structuredContent.steps.length, 1);
  ok("MCP prepare returns the same unsigned step as the API");
  const oa = await get("/lab/openapi.json");
  assert.ok(oa.paths["/lab/api/borrow"].post && oa.paths["/lab/api/line_info"].get);
  ok(`openapi.json: ${Object.keys(oa.paths).length} paths`);
  const ifs = await get(`/lab/api/check_interfaces?address=${line}`);
  assert.equal(ifs.interfaces["ERC-8460 IAgentCreditLine"].supported, true);
  assert.equal(ifs.interfaces["ERC-8467 IBackedCreditLine"].supported, true);
  ok("check_interfaces: the line reports ERC-8460 and ERC-8467");
  for (const pg of ["/lab.html", "/lab-8458.html", "/lab-8467.html", "/js/page-lab.js", "/css/lab.css"]) {
    const r = await fetch(API + pg);
    assert.equal(r.status, 200, pg);
  }
  ok("pages, page script and stylesheet are served");
  console.log(`\nE2E passed: ${passed} checks (agent ${agentId}, line ${line}).`);
}

main().then(() => { cleanup(); process.exit(0); }, (e) => { console.error("\nE2E FAILED:", e?.body?.reason || e?.message || e); cleanup(); process.exit(1); });
function cleanup() {
  try { server?.close(); } catch {}
  try { anvil?.kill(); } catch {}
  freePort(8552);
  freePort(9350);
}
