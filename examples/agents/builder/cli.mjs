#!/usr/bin/env node
// builder from a terminal.
//   node cli.mjs init                        make the agent's own wallet (.builder/wallet.json, owner-only), print its address
//   node cli.mjs status                      its record, line, USDG and what the next pass would do
//   node cli.mjs run [--once] [--every 900]  a pass every 15 minutes; dry run unless --live and BUILDER_ALLOW_TX=1
// Env: BUILDER_AGENT (its ERC-8004 id), MIRAI_API, MIRAI_RPC, BUILDER_KEY_FILE, BUILDER_AMOUNT (USDG, default 5),
//      BUILDER_TERM_DAYS (default 8), BUILDER_REPAY_BEFORE_HOURS (default 12), BUILDER_MAX_AMOUNT (default 25),
//      BUILDER_MAX_FEE (USDG, default 0.5), BUILDER_ALLOW_TX (1 to send transactions with --live).
// The key is read from its file and given to an ethers Wallet; it is never printed or sent anywhere.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, JsonRpcProvider } from "ethers";
import { createBuilder, loadSdk } from "./builder.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = process.env.BUILDER_KEY_FILE || join(HERE, ".builder", "wallet.json");
const args = process.argv.slice(2);
const flag = (f) => args.includes(`--${f}`);
const opt = (f, d) => { const i = args.indexOf(`--${f}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const num = (v, d) => (v == null || v === "" ? d : Number(v));

function loadWallet() {
  if (!existsSync(KEY)) throw new Error(`no wallet yet: run "node cli.mjs init" (or set BUILDER_KEY_FILE)`);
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
    console.log(`builder wallet: ${w.address}\nkept in ${KEY} (owner-only). Register the agent from this wallet (or make it the agent's owner), open its line, then set BUILDER_AGENT.`);
  } else if (cmd === "status" || cmd === "run") {
    const agent = Number(process.env.BUILDER_AGENT);
    if (!Number.isInteger(agent) || agent < 0) throw new Error("set BUILDER_AGENT to the agent's ERC-8004 id");
    const sdk = await loadSdk();
    const allowTx = cmd === "run" && flag("live") && process.env.BUILDER_ALLOW_TX === "1";
    let wallet = loadWallet();
    wallet = wallet.connect(new JsonRpcProvider(process.env.MIRAI_RPC || sdk.DEPLOYMENTS[sdk.CHAIN_ID].rpc, sdk.CHAIN_ID, { staticNetwork: true }));
    const builder = createBuilder({
      sdk, agent, wallet, allowTx, apiUrl: process.env.MIRAI_API, rpcUrl: process.env.MIRAI_RPC,
      amount: num(process.env.BUILDER_AMOUNT, 5), termDays: num(process.env.BUILDER_TERM_DAYS, 8),
      repayBeforeHours: num(process.env.BUILDER_REPAY_BEFORE_HOURS, 12), maxAmount: num(process.env.BUILDER_MAX_AMOUNT, 25),
      maxFee: num(process.env.BUILDER_MAX_FEE, 0.5),
      log: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a),
    });
    if (cmd === "status") {
      const s = await builder.state();
      const open = (s.record.loans || []).filter((l) => l.status === "open");
      console.log(JSON.stringify({ agent, wallet: wallet.address, score: s.score, line: s.line, usdg: s.balance, open, next: builder.decide(s) }, null, 2));
    } else {
      if (!allowTx) console.log("dry run: no transaction is sent (add --live and set BUILDER_ALLOW_TX=1 to borrow and repay for real)");
      const every = Math.max(60, Number(opt("every", 900)));
      for (;;) {
        await builder.cycle().catch((e) => console.log("pass failed:", e.message));
        if (flag("once")) break;
        await new Promise((r) => setTimeout(r, every * 1000));
      }
    }
  } else {
    const head = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
    console.log(head.slice(0, head.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  }
} catch (e) { console.error("builder:", e.message); process.exitCode = 1; }
