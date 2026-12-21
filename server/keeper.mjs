// Keeper ("robot penagih"): the contracts cannot act on their own, so this loop does the permissionless chores.
//   1. a loan past its due date + grace  → pool.markDefault(loanId)   (the backer's stake repays the pool)
//   2. a defaulted agent with a bond     → bond.slash(agentId)        (the 5 USDG goes to the owner's safe)
//   3. a treasury line that is idle      → treasury.reclaim(agentId)  (defaulted at once, otherwise after idlePeriod;
//                                                                       frees the capital so the owner can take it back)
// Every action is simulated first (eth_call) and only sent when it would succeed, so nothing is wasted on reverts.
// Key: KEEPER_KEY_FILE or ~/.config/mirai/keeper.json ({address, privateKey}, chmod 600). It only ever needs a little
// ETH for gas. No key or no contracts → the keeper stays idle. Never logs the key.
import { readFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, Interface, JsonRpcProvider, formatEther } from "ethers";
import { config } from "./config.mjs";
import { withRpc, isRevert } from "./chain.mjs";
import { inTurn, sendRoomy } from "./keeper-turn.mjs";
import { keeperView } from "./pool.mjs";

const ABI_DIR = fileURLToPath(new URL("../contracts/abi/", import.meta.url));
const iface = (n) => { const f = ABI_DIR + n + ".json"; return new Interface(existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []); };
const KEY_FILE = process.env.KEEPER_KEY_FILE || join(homedir(), ".config", "mirai", "keeper.json");
const LOW_GAS = 3n * 10n ** 14n; // 0.0003 ETH

let signer = null, busy = false, warnedLow = 0;
const POOL = iface("MiraiPool"), BOND = iface("InviteBond"), TREAS = iface("TreasurySponsor");
export const keeperStatus = { enabled: false, address: "", lastRun: 0, sent: 0, lastTx: "", lowGas: false };

export async function initKeeper() {
  try { signer = new Wallet(JSON.parse(await readFile(KEY_FILE, "utf8")).privateKey); }
  catch { console.warn("[keeper] no key; keeper idle"); return; }
  keeperStatus.enabled = true; keeperStatus.address = signer.address;
  console.log("[keeper] on as", signer.address);
  setTimeout(tick, 20_000).unref();
  setInterval(tick, config().local ? 20_000 : 10 * 60_000).unref();
}

// simulate, then send from one provider (no failover on sends, so a tx is never broadcast twice)
export async function act(label, to, data, gasLimit = 0n) {
  if (!signer) return false;
  const from = signer.address;
  const gas = gasLimit ? { gasLimit } : {};
  try { await withRpc((p) => p.call({ from, to, data, ...gas })); }
  catch (e) { if (isRevert(e)) return false; throw e; }
  const c = config();
  const w = signer.connect(new JsonRpcProvider(c.rpc[0], c.chainId, { staticNetwork: true }));
  const { tx, rc } = await inTurn(() => sendRoomy(w, { to, data, ...gas }));
  keeperStatus.sent++; keeperStatus.lastTx = tx.hash;
  console.log(`[keeper] ${label} ${rc?.status === 1 ? "ok" : "failed"} ${tx.hash}`);
  return rc?.status === 1;
}

async function tick() {
  const c = config();
  if (busy || !signer || !c.deployed) return;
  busy = true;
  try {
    const bal = await withRpc((p) => p.getBalance(signer.address));
    keeperStatus.lowGas = bal < LOW_GAS;
    if (keeperStatus.lowGas && Date.now() - warnedLow > 6 * 3600_000) { warnedLow = Date.now(); console.warn(`[keeper] low gas: ${formatEther(bal)} ETH at ${signer.address}`); }
    if (bal === 0n) return;
    const v = keeperView();
    // 1. defaults
    for (const l of v.loans) {
      if (l.dueAt + v.grace >= v.now) continue;
      await act(`markDefault loan ${l.id}`, c.contracts.pool, POOL.encodeFunctionData("markDefault", [l.id]));
    }
    // 2. bonds of defaulted agents
    if (c.contracts.inviteBond) for (const id of v.defaulted) {
      await act(`slash bond agent ${id}`, c.contracts.inviteBond, BOND.encodeFunctionData("slash", [id]));
    }
    // 3. idle (or defaulted) treasury lines with no loan open
    if (c.contracts.treasury && v.treasuryId >= 0) for (const id of v.treasuryLines) {
      await act(`reclaim line agent ${id}`, c.contracts.treasury, TREAS.encodeFunctionData("reclaim", [id]));
    }
    keeperStatus.lastRun = Math.floor(Date.now() / 1000);
  } catch (e) { console.warn("[keeper]", e.shortMessage || e.message); }
  finally { busy = false; }
}
