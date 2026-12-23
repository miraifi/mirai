// Creator-fee splitter and seat-funder runner. The splitter is permissionless (anyone may call claimAndSplit) and holds
// every rule: fees from before activation go to the team first, then 10% (20% after the 20.58 ETH graduation market
// cap) goes to the seat funder and the rest to the team. The seat funder turns that ETH into USDG and adds it to the
// seat vault, which backs the USDG credit lines of agents whose owners stake $MIRAI. Its swaps take a floor from the
// live ETH price, so only the operator (this keeper key) or the owner may start one.
// This loop only presses the buttons, from the keeper key (KEEPER_KEY_FILE), when it is worth the gas:
//   - activate() once the splitter holds the creator fee role (fallback; normally run by hand right after the move)
//   - claimAndSplit() when at least SPLIT_MIN ETH waits (claimable in the escrow + held), or once a day for any amount
//   - fund(amount, floor) on the seat funder when a full chunk waits or a smaller amount has waited FUND_STALE;
//     floor = ETH price (Hyperliquid, Coinbase fallback) less FLOOR_BPS; every call is simulated first
//   - the same fund() on the stock funder (same contract, pointed at StockVault v2): the team sends it ETH equal to
//     STOCK_COMMIT_BPS of every creator-fee split since STOCK_COMMIT_FROM (a team commitment, not a splitter rule)
// It runs offset from the oracle poster so the two never send at the same moment from the same key.
import { readFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { Wallet, Interface, JsonRpcProvider } from "ethers";
import { config } from "./config.mjs";
import { withRpc, isRevert } from "./chain.mjs";
import { inTurn, sendRoomy } from "./keeper-turn.mjs";
import { ethUsd } from "./market.mjs";
import { v2Config } from "./v2config.mjs";

const KEY_FILE = process.env.KEEPER_KEY_FILE || join(homedir(), ".config", "mirai", "keeper.json");
export const SPLITTER = new Interface([
  "function activate()", "function claimAndSplit() returns (uint256,uint256)",
  "function activated() view returns (bool)", "function activatedAt() view returns (uint256)", "function claimable() view returns (uint256)",
  "function boosted() view returns (bool)", "function shareBps() view returns (uint256)", "function owedToTeam() view returns (uint256)",
  "function preActivationFees() view returns (uint256)", "function totalSplit() view returns (uint256)", "function totalToStaking() view returns (uint256)",
  "function totalToTeam() view returns (uint256)", "function totalEarlierPaid() view returns (uint256)", "function milestoneEth() view returns (uint256)",
  "function marketCapEth() view returns (uint256,bool)", "function hook() view returns (address)", "function poolId() view returns (bytes32)",
  "function exitTo() view returns (address)", "function exitReadyAt() view returns (uint256)", "function team() view returns (address)",
  "function hookCreatorPending() view returns (uint256)",
]);
export const FUNDER = new Interface([
  "function fund(uint256 amountIn, uint256 minUsdgOut) returns (uint256)", "function pushUsdg()", "function nextChunk() view returns (uint256)",
  "function maxChunk() view returns (uint256)", "function minInterval() view returns (uint256)", "function lastSwapAt() view returns (uint256)",
  "function swaps() view returns (uint256)", "function totalEthIn() view returns (uint256)", "function totalUsdgFunded() view returns (uint256)",
  "function operator() view returns (address)",
]);
// MiraiDailyFeeder (22 Dec 2026): ETH the team put in, sent to MiraiDailySplit once a day between 17:00 and 18:00 UTC.
// It can only go there or back to the team's wallet; this key can only start the send.
export const FEEDER = new Interface([
  "function run(uint256 minTokens) returns (uint256)", "function ready() view returns (bool)", "function nextSend() view returns (uint256)",
  "function runs() view returns (uint256)", "function lastRunAt() view returns (uint256)", "function totalSent() view returns (uint256)",
  "function totalBurned() view returns (uint256)", "function operator() view returns (address)",
]);
const DAILY = new Interface(["function owed() view returns (uint256)"]);
// the team's word in public (X, 22 Dec 2026): "from 25 dec the daily send goes out by itself"
const DAILY_AUTO_FROM = Math.floor(Date.parse(process.env.DAILY_AUTO_FROM || "2026-12-25T17:00:00Z") / 1000);
const DAILY_SLIP_BPS = 300n; // the send must bring at least the simulated tokens less 3% (the split's own floor holds too)
export const HOOK = new Interface(["function launches(bytes32) view returns (bool,bool,address,address,address,address,uint16,uint16,uint16,uint16,uint16,bool,uint64)"]);
const TICK_MS = 5 * 60_000, FIRST_MS = 150_000;
const SPLIT_MIN = 2_000_000_000_000_000n; // 0.002 ETH
const SPLIT_EVERY = 24 * 3600, FUND_STALE = 6 * 3600, FUND_MIN = 300_000_000_000_000n; // 0.0003 ETH
// the stock funder only receives deliberate team sends (the 10% commitment), so it swaps at the next tick, about 5 min,
// instead of batching for 6 hours (owner, 21 Dec 2026: "kok ga langsung ngisi waktu saya kirim")
const STOCK_STALE = 120;
const FLOOR_BPS = 150n; // the swap must return at least the live ETH price less 1.5%
const lower = (s) => String(s || "").toLowerCase();
// team commitment (21 Dec 2026): ETH equal to 10% of each creator-fee split goes to the stock funder, counted from the
// splitter's totalSplit when the stock funder went live (block 142912372)
const STOCK_COMMIT_BPS = 1000n, STOCK_COMMIT_FROM = 49_918_275_148_746_892n;

let signer = null, busy = false, lastSplitAt = 0;
// when ETH started waiting in each funder: kept on disk, so a restart does not restart the FUND_STALE wait
const HELD_FILE = fileURLToPath(new URL("../data/feesplit-held.json", import.meta.url));
const heldSince = (() => { try { return JSON.parse(readFileSync(HELD_FILE, "utf8")) || {}; } catch { return {}; } })();
const setHeld = (f, t) => { if ((heldSince[f] || 0) === t) return; heldSince[f] = t; try { writeFileSync(HELD_FILE, JSON.stringify(heldSince)); } catch {} };
export const buybackStatus = { enabled: false, splitter: "", seatFunder: "", stockFunder: "", activated: false, splits: 0, funds: 0, stockFunds: 0, lastSplitTx: "", lastFundTx: "", lastStockFundTx: "", lastActivateTx: "", dailyRuns: 0, lastDailyTx: "", dailyLeft: "", note: "" };

const read = async (iface, to, fn, args = []) => {
  const r = iface.decodeFunctionResult(fn, await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) })));
  return r.length === 1 ? r[0] : r;
};

async function send(to, data, label) {
  try { await withRpc((p) => p.call({ from: signer.address, to, data })); }
  catch (e) { if (isRevert(e)) { buybackStatus.note = `${label} refused: ${e.shortMessage || e.message}`; return null; } throw e; }
  const c = config();
  const w = signer.connect(new JsonRpcProvider(c.rpc[0], c.chainId, { staticNetwork: true }));
  const { tx, rc } = await inTurn(() => sendRoomy(w, { to, data }));
  console.log(`[feesplit] ${label} ${rc?.status === 1 ? "ok" : "failed"} ${tx.hash}`);
  return rc?.status === 1 ? tx.hash : null;
}

async function tick() {
  const c = config(), sp = c.contracts?.feeSplitter, sf = c.contracts?.seatFunder;
  if (busy || !signer || !sp || !sf) return;
  busy = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const activated = await read(SPLITTER, sp, "activated");
    buybackStatus.activated = activated;
    if (!activated) {
      const [hook, pid] = await Promise.all([read(SPLITTER, sp, "hook"), read(SPLITTER, sp, "poolId")]);
      const rec = await read(HOOK, hook, "launches", [pid]);
      if (lower(rec[4]) === lower(sp)) {
        const h = await send(sp, SPLITTER.encodeFunctionData("activate"), "activate");
        if (h) buybackStatus.lastActivateTx = h;
      }
      return;
    }
    const [claimable, held] = await Promise.all([read(SPLITTER, sp, "claimable"), withRpc((p) => p.getBalance(sp))]);
    const waiting = claimable + held;
    if (waiting >= SPLIT_MIN || (waiting > 0n && now - lastSplitAt >= SPLIT_EVERY)) {
      const h = await send(sp, SPLITTER.encodeFunctionData("claimAndSplit"), "claimAndSplit");
      if (h) { buybackStatus.splits++; buybackStatus.lastSplitTx = h; lastSplitAt = now; }
    }
    // during the 48-hour move the ETH waits in the seat funder: the queued unstake has a fixed amount, later stake would stay behind
    const h1 = c.seatFundHold ? null : await fundStep(sf, "fund seat vault", now);
    if (h1) { buybackStatus.funds++; buybackStatus.lastFundTx = h1; }
    for (const stf of [c.contracts?.stockFunder3, c.contracts?.stockFunder].filter(Boolean)) {
      const h2 = await fundStep(stf, "fund stock vault", now, STOCK_STALE);
      if (h2) { buybackStatus.stockFunds++; buybackStatus.lastStockFundTx = h2; }
    }
    const hd = await dailyStep(now);
    if (hd) { buybackStatus.dailyRuns++; buybackStatus.lastDailyTx = hd; }
  } catch (e) { console.warn("[feesplit]", e.shortMessage || e.message); }
  finally { busy = false; }
}

// swap what waits in one funder to USDG for its vault: a full chunk at once, a smaller amount after FUND_STALE
async function fundStep(f, label, now, stale = FUND_STALE) {
  const [chunk, max, last, gap] = await Promise.all([read(FUNDER, f, "nextChunk"), read(FUNDER, f, "maxChunk"), read(FUNDER, f, "lastSwapAt"), read(FUNDER, f, "minInterval")]);
  if (chunk < FUND_MIN) { setHeld(f, 0); return null; }
  if (!heldSince[f]) setHeld(f, now);
  if (now < Number(last) + Number(gap)) return null;
  if (!(chunk >= max || now - heldSince[f] >= stale)) return null;
  const px = await ethUsd();
  if (!(px > 100)) { buybackStatus.note = `no ETH price; ${label} waits`; return null; }
  const usdPerEth = BigInt(Math.floor(px * 1e6)); // USDG units per ETH
  const floor = (chunk * usdPerEth * (10_000n - FLOOR_BPS)) / 10_000n / 10n ** 18n;
  const h = await send(f, FUNDER.encodeFunctionData("fund", [chunk, floor]), label);
  if (h) setHeld(f, 0);
  return h;
}

// the daily send: from DAILY_AUTO_FROM, at the first tick in the 17:00-18:00 UTC window, when the feeder says it is ready.
// It simulates the run first and asks for at least the simulated tokens less DAILY_SLIP_BPS. The owner hears on Telegram
// (once a day at most) when the ETH in the feeder does not cover what is owed, or covers less than two more days.
let lowSaidAt = 0;
async function dailyStep(now) {
  const v = v2Config().addresses, fd = v.dailyFeeder, ds = v.dailySplit;
  if (!fd || !ds || now < DAILY_AUTO_FROM) return null;
  const [ready, next, owed, left] = await Promise.all([read(FEEDER, fd, "ready"), read(FEEDER, fd, "nextSend"), read(DAILY, ds, "owed"), withRpc((p) => p.getBalance(fd))]);
  buybackStatus.dailyLeft = left.toString();
  const t = now % 86400;
  if (t >= 16 * 3600 && t < 18 * 3600 && owed > 0n && (left < owed || left < owed * 3n) && now - lowSaidAt > 20 * 3600) {
    lowSaidAt = now;
    const days = owed > 0n ? Number((left * 10n) / owed) / 10 : 0;
    await tellOwner(`MIRAI pengirim harian: saldo ${fmtEth(left)} ETH, tagihan hari ini ${fmtEth(owed)} ETH (cukup ±${days} hari). Isi ETH dari kan3 ke ${fd}.`);
  }
  if (!ready || next === 0n) return null;
  let sim;
  try { sim = FEEDER.decodeFunctionResult("run", await withRpc((p) => p.call({ from: signer.address, to: fd, data: FEEDER.encodeFunctionData("run", [0n]) })))[0]; }
  catch (e) { if (isRevert(e)) { buybackStatus.note = `daily send refused: ${e.shortMessage || e.message}`; return null; } throw e; }
  if (!(sim > 0n)) return null;
  const min = (sim * (10_000n - DAILY_SLIP_BPS)) / 10_000n;
  return send(fd, FEEDER.encodeFunctionData("run", [min]), `daily send ${fmtEth(next)} ETH`);
}
const fmtEth = (w) => (Number(w) / 1e18).toFixed(6);
async function tellOwner(text) {
  const to = String(process.env.TG_OWNER_ID || "").trim(), bot = process.env.TELEGRAM_BOT_TOKEN || "";
  console.log(`[feesplit] owner: ${text}`);
  if (!to || !bot) return;
  await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: to, text, link_preview_options: { is_disabled: true } }), signal: AbortSignal.timeout(15000) }).catch(() => {});
}

// public numbers for the site and the bot, read from chain (30 s cache)
let cache = { at: 0, v: null };
export async function buybackStats() {
  const c = config(), sp = c.contracts?.feeSplitter, sf = c.contracts?.seatFunder;
  if (!sp || !sf) return { live: false };
  if (cache.v && Date.now() - cache.at < 30_000) return cache.v;
  const s = (fn) => read(SPLITTER, sp, fn), f = (fn) => read(FUNDER, sf, fn);
  const [activated, activatedAt, boosted, shareBps, owed, pre, split, toStaking, toTeam, early, milestone, mc, claimable, exitTo, exitReadyAt] = await Promise.all([
    s("activated"), s("activatedAt"), s("boosted"), s("shareBps"), s("owedToTeam"), s("preActivationFees"), s("totalSplit"), s("totalToStaking"),
    s("totalToTeam"), s("totalEarlierPaid"), s("milestoneEth"), s("marketCapEth"), s("claimable"), s("exitTo"), s("exitReadyAt"),
  ]);
  const [swaps, ethIn, usdgFunded, lastSwapAt, held] = await Promise.all([f("swaps"), f("totalEthIn"), f("totalUsdgFunded"), f("lastSwapAt"), withRpc((p) => p.getBalance(sf))]);
  const v = {
    live: true, splitter: sp, seatFunder: sf, activated, activatedAt: Number(activatedAt), boosted, shareBps: Number(shareBps),
    milestoneEth: Number(milestone) / 1e18, marketCapEth: Number(mc[0]) / 1e18, priceOk: mc[1],
    earlierFees: pre.toString(), earlierStillOwed: owed.toString(), earlierPaid: early.toString(),
    totalSplit: split.toString(), totalToStaking: toStaking.toString(), totalToTeam: toTeam.toString(), claimable: claimable.toString(),
    seatSwaps: Number(swaps), ethSwapped: ethIn.toString(), usdgToSeatVault: usdgFunded.toString(), lastSwapAt: Number(lastSwapAt), ethWaiting: held.toString(),
    exitTo: exitTo === "0x0000000000000000000000000000000000000000" ? null : exitTo, exitReadyAt: Number(exitReadyAt),
    seatFundHold: c.seatFundHold, runner: buybackStatus,
  };
  // creator fee still held by the Pons hook: Pons sweeps it to the escrow on its own schedule, then it can be split
  v.waitingInPons = (await s("hookCreatorPending").catch(() => 0n)).toString();
  // the commitment counts over both stock funders: the one of StockVault v2 and the one of the vault that replaced it
  const list = [c.contracts?.stockFunder3, c.contracts?.stockFunder].filter(Boolean), stf = list[0];
  if (stf) {
    const all = await Promise.all(list.map((f) => Promise.all([...["swaps", "totalEthIn", "totalUsdgFunded", "lastSwapAt"].map((fn) => read(FUNDER, f, fn)), withRpc((p) => p.getBalance(f))])));
    const sum = (i) => all.reduce((x, r) => x + r[i], 0n);
    const sSwaps = sum(0), sEthIn = sum(1), sUsdg = sum(2), sLast = all.reduce((x, r) => (r[3] > x ? r[3] : x), 0n), sHeld = sum(4);
    const committed = split > STOCK_COMMIT_FROM ? ((split - STOCK_COMMIT_FROM) * STOCK_COMMIT_BPS) / 10_000n : 0n;
    const received = sEthIn + sHeld;
    Object.assign(v, {
      stockFunder: stf, stockCommitBps: Number(STOCK_COMMIT_BPS), stockCommitNote: "Team commitment, not a splitter rule: the team sends ETH equal to 10% of every creator-fee split since 21 Dec 2026 to the stock funder, which can only turn it into USDG for the stock vault.",
      stockCommitted: committed.toString(), stockReceived: received.toString(), stockStillOwed: (committed > received ? committed - received : 0n).toString(),
      stockSwaps: Number(sSwaps), ethSwappedToStock: sEthIn.toString(), usdgToStockVault: sUsdg.toString(), stockLastSwapAt: Number(sLast), stockEthWaiting: sHeld.toString(),
    });
  }
  cache = { at: Date.now(), v };
  return v;
}

export async function initBuybackKeeper() {
  const c = config();
  if (!c.contracts?.feeSplitter || !c.contracts?.seatFunder || c.local) return;
  try { signer = new Wallet(JSON.parse(await readFile(KEY_FILE, "utf8")).privateKey); }
  catch { console.warn("[feesplit] no key; runner idle"); return; }
  const op = await read(FUNDER, c.contracts.seatFunder, "operator").catch(() => "");
  if (lower(op) !== lower(signer.address)) console.warn("[feesplit] this key is not the seat funder's operator; splits still run, swaps will be refused");
  buybackStatus.enabled = true; buybackStatus.splitter = c.contracts.feeSplitter; buybackStatus.seatFunder = c.contracts.seatFunder; buybackStatus.stockFunder = c.contracts.stockFunder3 || c.contracts.stockFunder || "";
  console.log("[feesplit] runner on as", signer.address);
  setTimeout(() => { tick(); setInterval(tick, TICK_MS).unref(); }, FIRST_MS).unref();
}
