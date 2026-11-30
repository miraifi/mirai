// Take the treasury's idle capital back to the owner's payout wallet (the only place it can go).
//   node tools/withdraw-idle.mjs                 → dry run: what is idle, what would come out, the early-exit fee
//   node tools/withdraw-idle.mjs all --send      → withdraw everything idle
//   node tools/withdraw-idle.mjs 7.5 --send      → withdraw 7.5 USDG (capped at what is idle)
// Options: --rpc URL · --deployments FILE (default contracts/deployments/<chain>.json, else config/deployments.json)
//          --key FILE (default ~/.config/mirai/deployer.json, the contracts' owner) · --vault treasury|stockVault|seatVault
// Idle = free stake (not backing a line or a locked fee) that the pool also holds in cash (money out on loan stays out).
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, Wallet, Contract, formatUnits, parseUnits } from "ethers";

const ROOT = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const SEND = args.includes("--send");
const amountArg = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--")) || "all";
const RPC = opt("--rpc", "https://robinhood-rpc.publicnode.com");
const VAULT = opt("--vault", "treasury");
const abi = (n) => JSON.parse(readFileSync(join(ROOT, "contracts/abi", n + ".json"), "utf8"));
const usd = (v) => Number(formatUnits(v, 6)).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");

const provider = new JsonRpcProvider(RPC);
const chainId = Number((await provider.getNetwork()).chainId);
const depFile = opt("--deployments", [join(ROOT, `contracts/deployments/${chainId}.json`)].find(existsSync) || join(ROOT, "config/deployments.json"));
let dep = JSON.parse(readFileSync(depFile, "utf8")); if (dep[String(chainId)]) dep = dep[String(chainId)];
if (!dep.pool || !dep[VAULT]) { console.log(`No MIRAI contracts in ${depFile} for chain ${chainId} yet.`); process.exit(1); }
const key = JSON.parse(readFileSync(opt("--key", join(homedir(), ".config/mirai/deployer.json")), "utf8")).privateKey;
const owner = new Wallet(key, provider);

const pool = new Contract(dep.pool, abi("MiraiPool"), owner);
const vault = new Contract(dep[VAULT], abi(VAULT === "treasury" ? "TreasurySponsor" : VAULT === "stockVault" ? "StockVault" : "SeatVault"), owner);
const [sid, payout, vOwner] = await Promise.all([vault.sponsorId(), vault.payout(), vault.owner()]);
if (payout === "0x0000000000000000000000000000000000000000") { console.log("Payout wallet is not set on this contract yet."); process.exit(1); }
const [info, liquid, params, block] = await Promise.all([pool.sponsorInfo(sid), pool.liquid(), pool.getParams(), provider.getBlock("latest")]);
const idle = info.free < liquid ? info.free : liquid;
const early = BigInt(block.timestamp) < BigInt(info.lastStakeAt) + BigInt(params.earlyExitWindow);
const want = amountArg === "all" ? idle : (() => { const a = parseUnits(String(amountArg), 6); return a < idle ? a : idle; })();

console.log(`${VAULT} ${dep[VAULT]} · sponsor id ${sid}`);
console.log(`  stake ${usd(info.backing)} USDG · backing lines ${usd(info.delegatedOut)} · locked fees ${usd(info.feeLocked)} · free ${usd(info.free)}`);
console.log(`  pool cash ${usd(liquid)} → idle now ${usd(idle)} USDG`);
console.log(`  payout wallet ${payout}${early ? ` · within ${Number(params.earlyExitWindow) / 86400} days of the last stake: ${Number(params.earlyExitBps) / 100}% stays in the pool` : ""}`);
if (vOwner.toLowerCase() !== owner.address.toLowerCase()) { console.log(`  ✗ ${owner.address} is not this contract's owner (${vOwner}).`); process.exit(1); }
if (want === 0n) { console.log("  nothing idle to withdraw"); process.exit(0); }

// shares for `want`, nudged down until the pool accepts them (rounding)
let shares = await pool.convertToShares(want), out = 0n;
for (let i = 0; i < 6 && shares > 0n; i++) {
  try { out = await vault.unstake.staticCall(shares, payout); break; }
  catch { shares = shares - shares / 1000n - 1n; }
}
if (!out) { console.log("  ✗ the pool refused every amount tried (nothing idle right now?)"); process.exit(1); }
console.log(`  → ${SEND ? "sending" : "would send"} ${usd(out)} USDG to ${payout}`);
if (!SEND) { console.log("  (dry run — add --send to do it)"); process.exit(0); }
const tx = await vault.unstake(shares, payout);
const rc = await tx.wait();
console.log(`  ✓ ${rc.status === 1 ? "done" : "failed"} ${tx.hash}`);
