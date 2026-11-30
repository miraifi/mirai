#!/usr/bin/env node
// scout from a terminal.
//   node cli.mjs init                       make the scout's own wallet (.scout/wallet.json, owner-only) and print its address
//   node cli.mjs status                     its record, its USDG, and the open requests it could do
//   node cli.mjs run [--once] [--every 300] a pass every 5 minutes; dry run unless --live
//   node cli.mjs run --live                 post its signed steps (apply, deliver) to the work board
//   node cli.mjs run --live --repay         also repay its loans; needs SCOUT_ALLOW_TX=1, at most SCOUT_MAX_REPAY USDG a loan
// Env: SCOUT_AGENT (its ERC-8004 id), MIRAI_API, MIRAI_RPC, SCOUT_KEY_FILE, SCOUT_MIN_BUDGET, SCOUT_MAX_REPAY.
// The key is read from its file and given to an ethers Wallet; it is never printed or sent anywhere.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, JsonRpcProvider } from "ethers";
import { createScout, loadSdk } from "./scout.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = process.env.SCOUT_KEY_FILE || join(HERE, ".scout", "wallet.json");
const args = process.argv.slice(2);
const flag = (f) => args.includes(`--${f}`);
const opt = (f, d) => { const i = args.indexOf(`--${f}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

function loadWallet() {
  if (!existsSync(KEY)) throw new Error(`no wallet yet: run "node cli.mjs init" (or set SCOUT_KEY_FILE)`);
  if (process.platform !== "win32" && (statSync(KEY).mode & 0o077)) throw new Error(`${KEY} must be readable by its owner only (chmod 600)`);
  return new Wallet(JSON.parse(readFileSync(KEY, "utf8")).privateKey);
}

const cmd = args.find((a) => !a.startsWith("--")) || "help";
try {
  if (cmd === "init") {
    if (existsSync(KEY)) { console.log(`a wallet already exists: ${new Wallet(JSON.parse(readFileSync(KEY, "utf8")).privateKey).address}`); process.exit(0); }
    mkdirSync(dirname(KEY), { recursive: true, mode: 0o700 });
    const w = Wallet.createRandom();
    writeFileSync(KEY, JSON.stringify({ address: w.address, privateKey: w.privateKey }), { mode: 0o600 });
    console.log(`scout wallet: ${w.address}\nkept in ${KEY} (owner-only). Set it as your agent's wallet, or register the agent from it, then set SCOUT_AGENT.`);
  } else if (cmd === "status" || cmd === "run") {
    const agent = Number(process.env.SCOUT_AGENT);
    if (!Number.isInteger(agent) || agent < 0) throw new Error("set SCOUT_AGENT to the scout's ERC-8004 agent id");
    const sdk = await loadSdk();
    const live = flag("live");
    const allowTx = live && flag("repay") && process.env.SCOUT_ALLOW_TX === "1";
    let wallet = loadWallet();
    if (allowTx) wallet = wallet.connect(new JsonRpcProvider(process.env.MIRAI_RPC || sdk.DEPLOYMENTS[sdk.CHAIN_ID].rpc, sdk.CHAIN_ID, { staticNetwork: true }));
    const scout = createScout({
      apiUrl: process.env.MIRAI_API, agent, wallet, sdk, dryRun: !live, allowTx, rpcUrl: process.env.MIRAI_RPC,
      minBudget: Number(process.env.SCOUT_MIN_BUDGET || 1), maxRepay: Number(process.env.SCOUT_MAX_REPAY || 25),
      log: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a),
    });
    if (cmd === "status") {
      const rec = await scout.record();
      console.log(JSON.stringify({ agent, wallet: wallet.address, record: rec }, null, 2));
      const jobs = await scout.findJobs(rec);
      console.log(jobs.length ? jobs.map(({ job, target }) => `${job.id}  ${job.budget} USDG  report on #${target}  deliver by ${new Date(job.deadline * 1000).toISOString().slice(0, 10)}`).join("\n") : "no open request it can do right now");
    } else {
      if (!live) console.log("dry run: nothing is posted and no transaction is sent (add --live to post to the board)");
      if (flag("repay") && !allowTx) console.log("repayments are printed, not sent: they need --live, --repay and SCOUT_ALLOW_TX=1");
      const every = Math.max(60, Number(opt("every", 300)));
      for (;;) {
        await scout.cycle().catch((e) => console.log("pass failed:", e.message));
        if (flag("once")) break;
        await new Promise((r) => setTimeout(r, every * 1000));
      }
    }
  } else {
    const head = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
    console.log(head.slice(0, head.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
} catch (e) { console.error("scout:", e.message); process.exitCode = 1; }
