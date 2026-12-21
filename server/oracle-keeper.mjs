// Seat-line price poster. The seat vault values a $MIRAI stake through MiraiPushOracle, and that oracle only knows
// what this loop posts. The rule is to be conservative, never fast:
//   - read the token's pool price every 5 minutes and keep one hour of samples
//   - post the LOWEST price of that hour, in whole USDG micro-units per token (the oracle's unit), every 30 minutes
//     (the vault treats a price older than 45 minutes as stale and asks for 3x cover instead of 2x)
//   - post at once when the hour's low drops under the price on chain
//   - flag "volatile" (3x cover) when the hour's high is more than 25% above its low, when the price had to be
//     capped by the oracle's +50% step limit, or when there is less than half an hour of samples (after a restart)
// The same key as the keeper sends it (KEEPER_KEY_FILE). No key, no oracle address or no token → idle.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Wallet, Interface, JsonRpcProvider } from "ethers";
import { config } from "./config.mjs";
import { withRpc, isRevert } from "./chain.mjs";
import { inTurn } from "./keeper-turn.mjs";
import { IO, readMarket, poolSqrt, pxFromSqrt, ethUsd, ADDR } from "./market.mjs";

const KEY_FILE = process.env.KEEPER_KEY_FILE || join(homedir(), ".config", "mirai", "keeper.json");
const ORACLE = new Interface([
  "function post(uint256 price, bool isVolatile)",
  "function price() view returns (uint256)", "function updatedAt() view returns (uint256)", "function volatile_() view returns (bool)",
  "function keeper() view returns (address)", "function token() view returns (address)",
]);
const SAMPLE_MS = 5 * 60_000, WINDOW_MS = 60 * 60_000, POST_EVERY = 30 * 60, MIN_GAP = 5 * 60 + 15, MIN_SAMPLES = 6;
const lower = (s) => String(s || "").toLowerCase();

let signer = null, busy = false, market = { at: 0, m: null };
const samples = []; // [ms, usd per whole token]
export const oracleStatus = { enabled: false, oracle: "", lastSample: 0, lastUsd: null, posted: 0, lastPost: 0, lastPrice: null, volatile: null, lastTx: "", note: "" };

// the pure rule, exported for the test: samples + the price on chain → what to post (or null)
export function decide(list, onchain, nowSec) {
  if (!list.length) return null;
  const vals = list.map((s) => s[1]);
  const low = Math.min(...vals), high = Math.max(...vals);
  let price = BigInt(Math.floor(low * 1e6 + 1e-9));
  let vol = list.length < MIN_SAMPLES || high > low * 1.25;
  let note = "";
  if (price < 1n) { price = 1n; vol = true; note = "price under the oracle's smallest unit; posted 1 with the volatile flag"; }
  const last = onchain.price;
  if (last > 0n) {
    const cap = (last * 15n) / 10n;
    if (price > cap) { price = cap; vol = true; }
    if (nowSec - onchain.updatedAt < MIN_GAP) return null;
  }
  const age = nowSec - onchain.updatedAt;
  const due = last === 0n || age >= POST_EVERY || price < last || (vol && !onchain.volatile);
  return due ? { price, volatile: vol, note } : null;
}

async function sample() {
  const c = config();
  if (!market.m || Date.now() - market.at > 6 * 3600_000) market = { at: Date.now(), m: await readMarket(c.ca) };
  const m = market.m;
  const pool = [...m.pools.values()].find((p) => p.pons) || [...m.pools.values()][0];
  if (!pool) return null;
  const sq = await poolSqrt(IO, pool.id);
  const px = sq > 0n ? pxFromSqrt(m, pool, sq) : null;
  if (!px) return null;
  const q = lower(px.quote);
  const usdQuote = q === lower(ADDR.usdg) ? 1 : await ethUsd();
  const usd = px.px * usdQuote;
  if (!(usd > 0) || !Number.isFinite(usd)) return null;
  const now = Date.now();
  samples.push([now, usd]);
  while (samples.length && samples[0][0] < now - WINDOW_MS) samples.shift();
  oracleStatus.lastSample = Math.floor(now / 1000); oracleStatus.lastUsd = usd;
  return usd;
}

async function tick() {
  const c = config(), oracle = c.contracts?.seatOracle;
  if (busy || !signer || !oracle || !c.ca) return;
  busy = true;
  try {
    if (!(await sample())) return;
    const read = async (fn) => ORACLE.decodeFunctionResult(fn, await withRpc((p) => p.call({ to: oracle, data: ORACLE.encodeFunctionData(fn) })))[0];
    const [price, updatedAt, vol] = await Promise.all([read("price"), read("updatedAt"), read("volatile_")]);
    oracleStatus.lastPrice = Number(price); oracleStatus.volatile = !!vol; oracleStatus.lastPost = Number(updatedAt);
    const d = decide(samples, { price: BigInt(price), updatedAt: Number(updatedAt), volatile: !!vol }, Math.floor(Date.now() / 1000));
    if (!d) return;
    const data = ORACLE.encodeFunctionData("post", [d.price, d.volatile]);
    try { await withRpc((p) => p.call({ from: signer.address, to: oracle, data })); }
    catch (e) { if (isRevert(e)) { console.warn("[oracle] post would revert:", e.shortMessage || e.message); return; } throw e; }
    const w = signer.connect(new JsonRpcProvider(c.rpc[0], c.chainId, { staticNetwork: true }));
    const { tx, rc } = await inTurn(async () => { const t = await w.sendTransaction({ to: oracle, data }); return { tx: t, rc: await t.wait(1, 120_000) }; });
    if (rc?.status === 1) { oracleStatus.posted++; oracleStatus.lastTx = tx.hash; oracleStatus.lastPrice = Number(d.price); oracleStatus.volatile = d.volatile; oracleStatus.lastPost = Math.floor(Date.now() / 1000); oracleStatus.note = d.note; }
    console.log(`[oracle] post ${d.price}${d.volatile ? " volatile" : ""} ${rc?.status === 1 ? "ok" : "failed"} ${tx.hash}${d.note ? " (" + d.note + ")" : ""}`);
  } catch (e) { console.warn("[oracle]", e.shortMessage || e.message); }
  finally { busy = false; }
}

export async function initOracleKeeper() {
  const c = config();
  if (!c.contracts?.seatOracle || !c.ca || c.local) return;
  try { signer = new Wallet(JSON.parse(await readFile(KEY_FILE, "utf8")).privateKey); }
  catch { console.warn("[oracle] no key; price poster idle"); return; }
  const k = await withRpc((p) => p.call({ to: c.contracts.seatOracle, data: ORACLE.encodeFunctionData("keeper") })).then((r) => ORACLE.decodeFunctionResult("keeper", r)[0]).catch(() => "");
  if (lower(k) !== lower(signer.address)) { console.warn("[oracle] this key is not the oracle's keeper; price poster idle"); signer = null; return; }
  oracleStatus.enabled = true; oracleStatus.oracle = c.contracts.seatOracle;
  console.log("[oracle] price poster on as", signer.address);
  setTimeout(tick, 30_000).unref();
  setInterval(tick, SAMPLE_MS).unref();
}
