// Posts the board's prices to ComputeDesk (the contract sells only against a posted price younger than its
// maxPriceAge). Runs only when COMPUTE_POSTER_KEY_FILE names a key file ({ address, privateKey }) and the desk is
// deployed; the key needs a little ETH for gas and holds no funds. A price is posted when it moved by 0.5% or more,
// or when the posted one is older than 12 hours. The contract limits one post to maxMoveBps of the last price, so a
// bigger move is walked there over several posts, and every post is simulated first.
import { roomy } from "../keeper-turn.mjs";
import { readFileSync } from "node:fs";
import { Contract, Wallet, parseUnits } from "ethers";
import { withRpc } from "../chain.mjs";
import { board, fresh } from "./prices.mjs";
import { deskState, refreshDesk } from "./desk.mjs";

const ABI = ["function postPrices(uint256[] gpuIds, uint256[] prices)", "function maxMoveBps() view returns (uint16)", "function poster() view returns (address)"];
export const posterStatus = { enabled: false, address: "", lastAt: 0, lastTx: "", lastError: "" };
let key = null;

// what to post for one GPU: the board price, walked at most `maxMoveBps` (less a small margin) from the posted one
export function nextPrice(posted, want, maxMoveBps) {
  if (!(want > 0)) return null;
  if (!(posted > 0)) return null;                         // the first price is the owner's to set
  const step = (maxMoveBps - 50) / 10000;
  const lo = posted * (1 - step), hi = posted * (1 + step);
  return Math.round(Math.min(hi, Math.max(lo, want)) * 1e6) / 1e6;
}
export function due(g, want, now = Date.now() / 1000) {
  if (!(g.price > 0) || !(want > 0)) return false;
  if (now - g.updatedAt < 3600 + 60) return false;       // the contract takes one post per GPU per hour from the poster
  return Math.abs(want - g.price) / g.price >= 0.005 || now - g.updatedAt > 12 * 3600;
}

async function tick() {
  const d = deskState();
  if (!key || !d.deployed || !fresh(36)) return;
  const rows = board().rows;
  try {
    await withRpc(async (p) => {
      const w = new Wallet(key.privateKey, p), c = new Contract(d.address, ABI, w);
      if ((await c.poster()).toLowerCase() !== w.address.toLowerCase()) { posterStatus.lastError = "this key is not the desk's poster"; return; }
      const maxMove = Number(await c.maxMoveBps());
      const ids = [], prices = [];
      for (const g of d.gpus) {
        if (!g.active) continue;
        const want = rows.find((r) => r.key === g.key)?.price;
        if (!due(g, want)) continue;
        const n = nextPrice(g.price, want, maxMove);
        if (n == null) continue;
        ids.push(g.id); prices.push(parseUnits(n.toFixed(6), 6));
      }
      if (!ids.length) return;
      await c.postPrices.staticCall(ids, prices);
      const tx = await c.postPrices(ids, prices, { gasLimit: roomy(await c.postPrices.estimateGas(ids, prices)) });
      await tx.wait();
      posterStatus.lastAt = Date.now(); posterStatus.lastTx = tx.hash; posterStatus.lastError = "";
      console.log(`[compute] posted ${ids.length} price${ids.length === 1 ? "" : "s"} · ${tx.hash}`);
      await refreshDesk();
    });
  } catch (e) { posterStatus.lastError = e.shortMessage || e.message; console.warn("[compute] poster:", posterStatus.lastError); }
}

export function initPoster() {
  const f = process.env.COMPUTE_POSTER_KEY_FILE;
  if (!f) return;
  try { key = JSON.parse(readFileSync(f, "utf8")); if (!key.privateKey) throw new Error("no privateKey"); }
  catch (e) { console.warn("[compute] poster key not usable:", e.message); key = null; return; }
  posterStatus.enabled = true; posterStatus.address = key.address || "";
  console.log(`[compute] price poster on as ${posterStatus.address}`);
  setTimeout(() => tick().catch(() => {}), 20_000).unref();
  setInterval(() => tick().catch(() => {}), 15 * 60_000).unref();
}
export const postNow = tick;
