// The fee engine: RevenueRouter splits protocol revenue in USDG (treasury, buy, pool reserve) and BuyAndBack spends its
// part on $MIRAI in small steps and burns what it buys. Both are off here until config "v2" names their addresses.
//
//   GET /api/fee-engine      what arrived, how it was split, what was bought and burned, and what is in the pool reserve
//
// The keeper presses distribute() when a dollar or more is waiting: it only sends money to the three places fixed in the
// contract. Buying is a second switch (FEE_ENGINE_BUY=1); without it anyone can still press buy() from the fees page.
import { Interface } from "ethers";
import { config } from "./config.mjs";
import { v2Config } from "./v2config.mjs";
import { act, keeperStatus } from "./keeper.mjs";
import { call } from "./vaults3.mjs";

export const ROUTER = new Interface([
  "function treasuryBps() view returns (uint16)", "function buyBps() view returns (uint16)", "function reserveBps() view returns (uint16)",
  "function owedTreasury() view returns (uint256)", "function owedBuy() view returns (uint256)", "function owedReserve() view returns (uint256)",
  "function paidTreasury() view returns (uint256)", "function paidBuy() view returns (uint256)", "function paidReserve() view returns (uint256)",
  "function totalSplit() view returns (uint256)", "function unsplit() view returns (uint256)", "function paused() view returns (bool)",
  "function distribute() returns (uint256,uint256,uint256)",
]);
export const BUYER = new Interface([
  "function maxBuyNow() view returns (uint256)", "function lastBuyAt() view returns (uint64)", "function totalSpent() view returns (uint256)", "function totalBought() view returns (uint256)",
  "function recipient() view returns (address)", "function paused() view returns (bool)", "function quoteFloor(uint256) view returns (uint256 price, uint256 floorOut)",
  "function buyParams() view returns ((uint64 chunkMax, uint32 gap, uint32 maxPriceAge, uint16 maxSlippageBps, uint8 budgetDivisor))",
  "function buy(uint256 amountIn, uint256 minOut) returns (uint256)",
]);
const POOL = new Interface(["function reserve() view returns (uint256)", "function getParams() view returns ((uint64 minLoan, uint64 maxLoan, uint32 minTerm, uint32 maxTerm, uint32 grace, uint16 feeBps, uint16 sponsorFeeBps, uint16 protocolFeeBps, uint64 minStake, uint16 maxUtilizationBps, uint64 keeperBounty, uint32 minScoreTerm, uint16 earlyExitBps, uint32 earlyExitWindow, uint64 reserveFloor))"]);
const TOKEN = new Interface(["function balanceOf(address) view returns (uint256)"]);
const DOLLAR = 1_000_000n;
export const GAS = { distribute: 1_500_000n, buy: 900_000n };  // the router refuses a call that starves one of its legs

/** What the keeper should press now: "distribute", "buy" or "". Pure, for the tests. */
export function nextStep({ waiting, paused, buying, buyerPaused, maxBuy }) {
  if (!paused && waiting >= DOLLAR) return "distribute";
  if (buying && !buyerPaused && maxBuy >= DOLLAR) return "buy";
  return "";
}

const addrs = () => { const a = v2Config().addresses; return { router: a.revenueRouter, buyer: a.buyAndBack }; };
const one = async (to, iface, fn, args) => (await call(to, iface, fn, args))[0];
let cache = { at: 0, v: null };

export async function feeEngine() {
  if (cache.v && Date.now() - cache.at < 30_000) return cache.v;
  const c = config().contracts || {}, { router, buyer } = addrs();
  const pool = c.pool ? await Promise.all([one(c.pool, POOL, "reserve"), one(c.pool, POOL, "getParams")]).then(([r, p]) => ({ reserve: r.toString(), floor: p.reserveFloor.toString() })) : null;
  let v = { live: false, pool };
  if (router && buyer) {
    const R = (f) => one(router, ROUTER, f), B = (f) => one(buyer, BUYER, f);
    const [t, b, r, ot, ob, or, pt, pb, pr, total, waiting, rp] = await Promise.all(["treasuryBps", "buyBps", "reserveBps", "owedTreasury", "owedBuy", "owedReserve", "paidTreasury", "paidBuy", "paidReserve", "totalSplit", "unsplit", "paused"].map(R));
    const [max, last, spent, bought, to, bp, p] = await Promise.all(["maxBuyNow", "lastBuyAt", "totalSpent", "totalBought", "recipient", "paused", "buyParams"].map(B));
    const held = await one(c.usdg, TOKEN, "balanceOf", [buyer]);
    v = {
      live: true, pool, addresses: { router, buyer }, split: { treasuryBps: Number(t), buyBps: Number(b), reserveBps: Number(r) },
      waiting: (waiting + ot + ob + or).toString(), totalSplit: total.toString(), paid: { treasury: pt.toString(), buy: pb.toString(), reserve: pr.toString() }, paused: rp,
      buyer: { held: held.toString(), maxBuyNow: max.toString(), lastBuyAt: Number(last), spent: spent.toString(), bought: bought.toString(), burnedTo: to, paused: bp, chunkMax: p.chunkMax.toString(), gap: Number(p.gap), maxSlippageBps: Number(p.maxSlippageBps), budgetDivisor: Number(p.budgetDivisor) },
    };
  }
  cache = { at: Date.now(), v };
  return v;
}

export async function handleFeeEngine(req, res, url, send) {
  if (url.pathname !== "/api/fee-engine") return false;
  try { send(res, 200, await feeEngine(), "public, max-age=20"); } catch { send(res, 502, { error: "chain read failed" }); }
  return true;
}

let busy = false;
export async function feeTick() {
  const { router, buyer } = addrs();
  if (busy || !keeperStatus.enabled || !router || !buyer) return "";
  busy = true;
  try {
    const [waiting, ot, ob, or, paused, buyerPaused, maxBuy] = await Promise.all([one(router, ROUTER, "unsplit"), one(router, ROUTER, "owedTreasury"), one(router, ROUTER, "owedBuy"), one(router, ROUTER, "owedReserve"), one(router, ROUTER, "paused"), one(buyer, BUYER, "paused"), one(buyer, BUYER, "maxBuyNow")]);
    const step = nextStep({ waiting: waiting + ot + ob + or, paused, buying: process.env.FEE_ENGINE_BUY === "1", buyerPaused, maxBuy });
    let ok = false;
    if (step === "distribute") ok = await act("split protocol revenue", router, ROUTER.encodeFunctionData("distribute"), GAS.distribute);
    else if (step === "buy") ok = await act(`buy with ${maxBuy} USDG units`, buyer, BUYER.encodeFunctionData("buy", [maxBuy, 0n]), GAS.buy);
    if (ok) cache.at = 0;
    return ok ? step : "";
  } catch (e) { console.warn("[fee-engine]", e.shortMessage || e.message); return ""; }
  finally { busy = false; }
}

export function initFeeEngine() {
  const { router, buyer } = addrs();
  if (!router || !buyer) return;
  console.log(`[fee-engine] on, buys ${process.env.FEE_ENGINE_BUY === "1" ? "by the keeper" : "by hand"}`);
  setTimeout(feeTick, config().local ? 3_000 : 45_000).unref();
  setInterval(feeTick, config().local ? 5_000 : 5 * 60_000).unref();
}
