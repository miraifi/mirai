// Robinhood stock tokens with an on-chain Chainlink price (list verified on-chain by tools/verify-feeds.mjs).
// Prices are read every minute in one multicall. LTV is MIRAI's own policy per token (steadier → lends more).
import { Interface } from "ethers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { multicall } from "./chain.mjs";
import { config } from "./config.mjs";

// STOCK_FEEDS_FILE: another list with the same fields, for a local test chain
const LIST = JSON.parse(readFileSync(process.env.STOCK_FEEDS_FILE || fileURLToPath(new URL("./data/stock-feeds.json", import.meta.url)), "utf8")).stocks;
const LTV = { SGOV: 70, SPY: 60, QQQ: 60, AAPL: 50, AMZN: 50, ASML: 50, GOOGL: 50, META: 50, MSFT: 50, NVDA: 50, ORCL: 50, TSM: 50, SLV: 50, EWY: 50,
  AMD: 40, BABA: 40, COIN: 40, DELL: 40, GME: 40, INTC: 40, MSTR: 40, MU: 40, PLTR: 40, SPCX: 40, TSLA: 40, USO: 40,
  CRCL: 30, CRWV: 30, NBIS: 30, RKLB: 30, SNDK: 30, USAR: 30, IONQ: 25, CLSK: 25, RGTI: 25 };
const FEED = new Interface(["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);
const V3 = new Interface(["function canOpen(address) view returns (bool)"]);
const S = { at: 0, rows: [] };
const hist = new Map(); // symbol → [{t, p}]

async function read() {
  try {
    const vault = config().contracts.stockVault3; // the vault that checks every loan also says which tokens it takes now
    const all = await multicall([...LIST.map((s) => ({ target: s.feed, iface: FEED, fn: "latestRoundData" })), ...(vault ? LIST.map((s) => ({ target: vault, iface: V3, fn: "canOpen", args: [s.token] })) : [])]);
    const res = all.slice(0, LIST.length), can = all.slice(LIST.length);
    const now = Date.now() / 1000;
    S.rows = LIST.map((s, i) => {
      const r = res[i];
      if (!r?.ok) return { symbol: s.symbol, name: s.name, token: s.token, ltv: LTV[s.symbol] || 25, price: null, updatedAt: 0, status: "hold", reason: "no price reading" };
      const price = Number(r.value[1]) / 10 ** s.feedDecimals, updatedAt = Number(r.value[3]);
      const h = hist.get(s.symbol) || [];
      if (!h.length || now - h[h.length - 1].t > 600) h.push({ t: now, p: price });
      while (h.length && now - h[0].t > 90000) h.shift();
      hist.set(s.symbol, h);
      const ref = h.find((x) => now - x.t >= 3600 * 20);
      const move = ref ? (price - ref.p) / ref.p : null;
      let status = "open", reason = "";
      if (now - updatedAt > s.heartbeat + 7200) { status = "hold"; reason = "price reading is stale"; }
      else if (move !== null && Math.abs(move) > 0.12) { status = "hold"; reason = "the price moved sharply"; }
      else if (vault && can[i]?.ok && !can[i].value) { status = "hold"; reason = "the vault waits for a steady price"; }
      return { symbol: s.symbol, name: s.name, token: s.token, decimals: s.decimals, feed: s.feed, ltv: LTV[s.symbol] || 25, price, updatedAt, move, status, reason };
    });
    S.at = Date.now();
  } catch (e) { console.warn("[stocks]", e.shortMessage || e.message); }
}
export function initStocks() { read(); setInterval(read, 60_000).unref(); }
export const stocks = () => ({ updatedAt: S.at, maxLine: 500, feeBps30d: 100, rows: S.rows });
