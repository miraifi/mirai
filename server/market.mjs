// Market reads for $MIRAI and any other coin on Robinhood Chain: where a token trades (the Pons v2 curve, the Pons v3 pool,
// a Uniswap v4 pool), its price there, and ETH in dollars. Used by the price keeper, the fee pages and the buy bot.
//   BUYBOT_RPC, BUYBOT_LOGS_RPC: comma lists of RPCs to use instead of config rpc and logsRpc
import { AbiCoder, Interface, getAddress, keccak256, solidityPacked, ZeroAddress } from "ethers";
import { config } from "./config.mjs";

const OFFICIAL_RPC = "https://rpc.mainnet.chain.robinhood.com";
export const ADDR = {
  ponsFactory: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e",
  ponsHook: "0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044",
  ponsFactoryV3: "0x134216dE473810945cD63d6c874e7a5c42E64ced",   // Pons v3 (live 1 Dec 2026): launchTokenInstant, pool from block one
  ponsHookV3: "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc",
  poolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  ponsLocker: "0x267444D099b10fB5Ed7c3Cc7B7c767AdcA574952",
};
export const coder = AbiCoder.defaultAbiCoder();
export const lower = (a) => String(a || "").toLowerCase();
export const cfg = () => { try { return config(); } catch { return {}; } };

/* ---------- RPC: calls anywhere, logs never on dRPC ---------- */
const list = (v) => String(v || "").split(/[\s,]+/).filter(Boolean);
const callUrls = () => { const e = list(process.env.BUYBOT_RPC); if (e.length) return e; const c = cfg().rpc || []; return c.length ? c : ["https://robinhood-rpc.publicnode.com", OFFICIAL_RPC]; };
const logUrls = () => { const e = list(process.env.BUYBOT_LOGS_RPC); const b = e.length ? e : cfg().logsRpc?.length ? cfg().logsRpc : [OFFICIAL_RPC]; const ok = b.filter((u) => !/drpc\.org/i.test(u)); return ok.length ? ok : [OFFICIAL_RPC]; };
const failedAt = new Map();
// The official RPC turns away about half of all log reads at random, however far apart they are (measured 21 Dec 2026), so a
// refused read is tried again after a short wait, three times at most.
async function rpcVia(urls, method, params, timeoutMs) {
  for (let i = 0; ; i++) {
    try { return await rpcOnce(urls, method, params, timeoutMs); }
    catch (e) { if (i >= 3 || !/HTTP 429/.test(e.message)) throw e; await new Promise((x) => setTimeout(x, 400 * (i + 1))); }
  }
}
async function rpcOnce(urls, method, params, timeoutMs = 15000) {
  const sick = (u) => (failedAt.get(u) || 0) > Date.now() - 60_000;
  let last;
  for (const url of [...urls].sort((a, b) => sick(a) - sick(b))) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "mirai-buybot/1" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (j.error) { const e = new Error(j.error.message || "RPC error"); e.rpc = true; throw e; }
      return j.result;
    } catch (e) { last = e; if (e.rpc && method === "eth_call") throw e; failedAt.set(url, Date.now()); }
  }
  throw last || new Error("no RPC answered");
}
// io = { call(method, params), logs(filter) }: the replay tool passes its own (archive reads, short log windows)
// head() comes from the logs RPC itself: another RPC can be a few blocks ahead, and a log range past the logs RPC's own
// head is refused ("block range extends beyond current head block")
export const IO = { call: (m, p) => rpcVia(callUrls(), m, p), logs: (f) => rpcVia(logUrls(), "eth_getLogs", [f], 25000), head: () => rpcVia(logUrls(), "eth_blockNumber", []) };

/* ---------- contracts ---------- */
const FACTORY = new Interface(["function getLaunchedToken(address token) view returns (tuple(address token,address curve,address deployer,address creatorFeeRecipient,address pairToken,uint256 graduationThreshold,uint24 poolFee,int24 tickSpacing,uint16 creatorTaxBps,bool buybackEnabled,uint8 phase,uint256 sweptQuote,uint256 sweptTokens,uint256 sweptAt,bool exists))", "function hookOf(address token) view returns (address)"]);
const CURVE = new Interface(["function getReserves() view returns (uint256 quoteReserve,uint256 tokenReserve)", "function realQuoteReserve() view returns (uint256)", "function graduated() view returns (bool)"]);
export const ERC20 = new Interface(["function totalSupply() view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)", "function balanceOf(address) view returns (uint256)"]);
const PM = new Interface(["function extsload(bytes32 slot) view returns (bytes32)"]);
export async function ethCall(io, to, iface, fn, args = [], block = "latest") {
  const raw = await io.call("eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, block]);
  return iface.decodeFunctionResult(fn, raw);
}
// the pair tokens a buy can be paid in; anything else is named by its own symbol and has no dollar value here
const QUOTES = new Map([[ZeroAddress, { symbol: "ETH", decimals: 18, eth: true }], [lower(ADDR.weth), { symbol: "ETH", decimals: 18, eth: true }], [lower(ADDR.usdg), { symbol: "USDG", decimals: 6, usd: 1 }]]);
export const quoteOf = (a) => QUOTES.get(lower(a)) || null;
export const poolIdOf = (c0, c1, fee, ts, hooks) => keccak256(coder.encode(["address", "address", "uint24", "int24", "address"], [c0, c1, fee, ts, hooks])).toLowerCase();
// a v4 pool's current sqrtPriceX96 straight from the PoolManager's storage (StateLibrary.getSlot0: pools mapping at slot 6)
export async function poolSqrt(io, id, block = "latest") {
  const slot = keccak256(solidityPacked(["bytes32", "uint256"], [id, 6n]));
  const [word] = await ethCall(io, ADDR.poolManager, PM, "extsload", [slot], block);
  return BigInt(word) & ((1n << 160n) - 1n);
}

/* ---------- the token's market: curve, pools, supply ---------- */
// → { token, symbol, decimals, supply, pons: {v3, curve, hook, pair, quote, threshold, quoteReserve, tokenReserve, realQuote, graduated} | null, pools: Map }
// Pons v3 has no curve: pons.v3 is true, curve "" and graduated true (the coin is in its v4 pool from launch).
export async function readMarket(token, { io = IO, block = "latest", pools = [] } = {}) {
  const t = getAddress(token);
  const [lt] = await ethCall(io, ADDR.ponsFactory, FACTORY, "getLaunchedToken", [t], block).catch(() => [null]);
  const [l3] = lt?.exists ? [null] : await ethCall(io, ADDR.ponsFactoryV3, FACTORY, "getLaunchedToken", [t], block).catch(() => [null]);
  const [[supply], [dec], sym] = await Promise.all([ethCall(io, t, ERC20, "totalSupply", [], block), ethCall(io, t, ERC20, "decimals", [], block), ethCall(io, t, ERC20, "symbol", [], block).catch(() => ["MIRAI"])]);
  const m = { token: t, symbol: String(sym[0] || "MIRAI").replace(/[^\w.-]/g, "").slice(0, 16) || "MIRAI", decimals: Number(dec), supply: BigInt(supply), pons: null, pools: new Map() };
  if (lt?.exists) {
    const pair = getAddress(lt.pairToken), curve = getAddress(lt.curve);
    let quote = quoteOf(pair);
    if (!quote) { const [[d], [s]] = await Promise.all([ethCall(io, pair, ERC20, "decimals", [], block), ethCall(io, pair, ERC20, "symbol", [], block)]).catch(() => [[18], ["?"]]); quote = { symbol: String(s).slice(0, 10), decimals: Number(d) }; }
    const [res, real, grad] = await Promise.all([
      ethCall(io, curve, CURVE, "getReserves", [], block).catch(() => [0n, 0n]),
      ethCall(io, curve, CURVE, "realQuoteReserve", [], block).catch(() => [0n]),
      ethCall(io, curve, CURVE, "graduated", [], block).catch(() => [false]),
    ]);
    const graduated = Number(lt.phase) >= 2 || !!grad[0];
    m.pons = { v3: false, curve: lower(curve), hook: lower(ADDR.ponsHook), pair: lower(pair), quote, threshold: BigInt(lt.graduationThreshold), quoteReserve: BigInt(res[0]), tokenReserve: BigInt(res[1]), realQuote: BigInt(real[0]), graduated };
    // the graduation pool's key is fixed by the factory record: token and pair sorted, the Pons hook
    const [c0, c1] = lower(t) < lower(pair) ? [t, pair] : [pair, t];
    const id = poolIdOf(c0, c1, Number(lt.poolFee), Number(lt.tickSpacing), ADDR.ponsHook);
    m.pools.set(id, { id, tokenIs0: lower(c0) === lower(t), quote: lower(pair), pons: true });
  } else if (l3?.exists) {
    // Pons v3: the pool is keyed by the token's own hook (the factory's answer), the v3 hook if it has none
    const pair = getAddress(l3.pairToken);
    let quote = quoteOf(pair);
    if (!quote) { const [[d], [s]] = await Promise.all([ethCall(io, pair, ERC20, "decimals", [], block), ethCall(io, pair, ERC20, "symbol", [], block)]).catch(() => [[18], ["?"]]); quote = { symbol: String(s).slice(0, 10), decimals: Number(d) }; }
    const [h] = await ethCall(io, ADDR.ponsFactoryV3, FACTORY, "hookOf", [t], block).catch(() => [ZeroAddress]);
    const hook = h && lower(h) !== lower(ZeroAddress) ? getAddress(h) : ADDR.ponsHookV3;
    m.pons = { v3: true, curve: "", hook: lower(hook), pair: lower(pair), quote, threshold: 0n, quoteReserve: 0n, tokenReserve: 0n, realQuote: 0n, graduated: true };
    const [c0, c1] = lower(t) < lower(pair) ? [t, pair] : [pair, t];
    const id = poolIdOf(c0, c1, Number(l3.poolFee), Number(l3.tickSpacing), hook);
    m.pools.set(id, { id, tokenIs0: lower(c0) === lower(t), quote: lower(pair), pons: true });
  }
  for (const p of pools) if (p?.id && !m.pools.has(p.id)) m.pools.set(p.id, p);
  return m;
}

/* ---------- prices ---------- */
let ethPx = { at: 0, v: 0 };
export async function ethUsd() {
  if (ethPx.v && Date.now() - ethPx.at < 30_000) return ethPx.v;
  let v = 0;
  try { const j = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }), signal: AbortSignal.timeout(6000) }).then((r) => r.json()); v = Number(j?.ETH) || 0; } catch {}
  if (!v) { try { const j = await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot", { signal: AbortSignal.timeout(6000) }).then((r) => r.json()); v = Number(j?.data?.amount) || 0; } catch {} }
  if (v) ethPx = { at: Date.now(), v };
  return v || ethPx.v || 0;
}
export const usdPer = (q, ethUsdNow) => { const meta = quoteOf(q); return meta?.usd ? meta.usd : meta?.eth ? ethUsdNow || null : null; };
// price of one whole token in the pair token: the buy's own pool price when it went through a pool, else the curve's reserves
export function spotOf(m, b = null) {
  if (b?.sqrt && b.pool) return pxFromSqrt(m, b.pool, b.sqrt);
  if (m.pons && !m.pons.graduated && m.pons.tokenReserve > 0n) return { quote: m.pons.pair, px: Number(m.pons.quoteReserve) / Number(m.pons.tokenReserve) * 10 ** (m.decimals - m.pons.quote.decimals) };
  return null;
}
export function pxFromSqrt(m, pool, sqrt) {
  const r = (Number(sqrt) / 2 ** 96) ** 2;
  if (!(r > 0)) return null;
  const qd = (quoteOf(pool.quote) || m.pons?.quote || { decimals: 18 }).decimals;
  return { quote: pool.quote, px: (pool.tokenIs0 ? r : 1 / r) * 10 ** (m.decimals - qd) };
}
