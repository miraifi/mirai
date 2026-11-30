#!/usr/bin/env node
// MIRAI's provider on Virtuals' Agent Commerce Protocol (agent "Mirai").
//   mirai-acp offerings                         print the two offerings as the Service Registry wants them
//   mirai-acp dry-run <offering> '<json>'      no ACP connection: check the requirement, show the price and the
//                                               deliverable read from the live public MIRAI API
//   mirai-acp check-env                         check the live settings without connecting (never prints the key)
//   mirai-acp start                             connect with the env's wallet and serve jobs
import { offeringsFrom, registryForm } from "../src/offerings.mjs";
import { reader, parseRequirement, subjectOf, precheck, deliverableFor, DEFAULTS } from "../src/jobs.mjs";
import { createProvider, ledgerAt } from "../src/provider.mjs";
import { liveConfig, describe } from "../src/config.mjs";

const [cmd = "help", ...rest] = process.argv.slice(2);
const out = (x) => process.stdout.write((typeof x === "string" ? x : JSON.stringify(x, null, 2)) + "\n");
const log = (...a) => process.stderr.write(`${new Date().toISOString()} ${a.join(" ")}\n`);

async function dryRun(name, json) {
  const offerings = offeringsFrom();
  const o = offerings[name];
  if (!o) throw new Error(`unknown offering ${name}: use ${Object.keys(offerings).join(" or ")}`);
  const rd = reader({ api: process.env.MIRAI_API || DEFAULTS.api, rpc: process.env.MIRAI_RPC || DEFAULTS.rpc });
  const req = parseRequirement(json);
  const subject = subjectOf(name, req);
  const why = await precheck(rd, subject);
  if (why) return out({ mode: "dry-run", offering: name, action: "decline", reason: why });
  out({ mode: "dry-run", offering: name, action: "setBudget", priceUsd: o.priceUsd, note: "on Robinhood Chain the price is paid in USDG, on Base in USDC" });
  out({ mode: "dry-run", action: "submit", deliverable: await deliverableFor(rd, name, req) });
}

async function start() {
  const c = liveConfig();
  log("mirai-acp starting", JSON.stringify(describe(c)));
  const acp = await import("@virtuals-protocol/acp-node-v2");
  const chains = [...acp.EVM_MAINNET_CHAINS, ...acp.EVM_TESTNET_CHAINS].filter((ch) => c.chainIds.includes(ch.id));
  const adapter = await acp.PrivyAlchemyEvmProviderAdapter.create({ walletAddress: c.wallet, walletId: c.walletId, signerPrivateKey: c.signerKey(), chains, builderCode: c.builderCode });
  const agent = await acp.AcpAgent.create({ evmProvider: adapter });
  const offerings = offeringsFrom();
  // the price buyers saw is the one registered on app.virtuals.io: use it, and say when it differs from ours
  const registered = new Map();
  try {
    const me = await agent.getMe();
    for (const o of me.offerings || []) registered.set(o.name, o);
    for (const o of Object.values(offerings)) {
      const r = registered.get(o.name);
      if (!r) log("warning: offering", o.name, "is not registered on app.virtuals.io; buyers cannot find it");
      else if (Number(r.priceValue) !== o.priceUsd) log("warning:", o.name, "is registered at", r.priceValue, "USD, local default", o.priceUsd, "; the registered price is used");
    }
  } catch (e) { log("warning: could not read the registered offerings:", String(e?.message || e)); }
  const provider = createProvider({
    offerings, chainIds: c.chainIds, AssetToken: acp.AssetToken, log,
    rd: reader({ api: c.api || DEFAULTS.api, rpc: c.rpc || DEFAULTS.rpc }),
    ledger: ledgerAt(c.stateDir),
    priceOf: (name) => Number(registered.get(name)?.priceValue) || offerings[name].priceUsd,
  });
  agent.on("entry", provider.onEntry);
  await agent.start(() => log("connected; listening for jobs as", c.wallet));
  await provider.resume(agent.sessions);
  const stop = async () => { log("stopping"); await agent.stop().catch(() => {}); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

try {
  if (cmd === "offerings") out(registryForm());
  else if (cmd === "dry-run") await dryRun(rest[0], rest[1] ?? "{}");
  else if (cmd === "check-env") { out({ ok: true, ...describe(liveConfig()), signerKey: (liveConfig().signerKey(), "readable") }); }
  else if (cmd === "start") await start();
  else out("usage: mirai-acp offerings | dry-run <mirai_credit_check|mirai_score_report> '<json>' | check-env | start");
} catch (e) {
  log("error:", String(e?.message || e));
  process.exit(1);
}
