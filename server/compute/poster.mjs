// Posts the board's prices to ComputeDesk (the contract sells only against a posted price younger than its
// maxPriceAge). Runs only when COMPUTE_POSTER_KEY_FILE names a key file ({ address, privateKey }) and the desk is
// deployed; the key needs a little ETH for gas and holds no funds. It posts each model's desk price (machine cost plus
// a buffer, see prices.mjs) when it moved by 2% or more, or when the posted one is older than 12 hours. The contract
// limits one post to maxMoveBps of the last price, so a bigger move is walked there over several posts, and every post
// is simulated first.
// Watchdog (22 Dec 2026, from the review: a stolen poster key could walk a price down, buy the cap cheap and dilute what
// swap-back pays). Every 5 minutes it checks two things and tells the owner privately on Telegram, at most once per kind and
// GPU every 6 hours: the poster key sent a transaction this server did not send (its nonce moved past ours), or a GPU's
// posted price fell by half or more within 24 hours. The guardian can then pause the desk at once, without the timelock.
import { roomy } from "../keeper-turn.mjs";
import { readFileSync } from "node:fs";
import { Contract, Wallet, parseUnits } from "ethers";
import { withRpc } from "../chain.mjs";
import { board, fresh } from "./prices.mjs";
import { deskState, refreshDesk } from "./desk.mjs";

const ABI = ["function postPrices(uint256[] gpuIds, uint256[] prices)", "function maxMoveBps() view returns (uint16)", "function poster() view returns (address)"];
export const posterStatus = { enabled: false, address: "", lastAt: 0, lastTx: "", lastError: "" };
let key = null;
const OWNER_TG = String(process.env.TG_OWNER_ID || "").trim(), BOT = process.env.TELEGRAM_BOT_TOKEN || "";
export const watch = { nonce: null, busy: false, seen: new Map(), said: new Map() };

// the highest price seen in the last 24 hours when `price` is half of it or less, else 0
export function bigDrop(seen, now, price) {
  let top = 0;
  for (const [t, p] of seen) if (now - t <= 24 * 3600 && p > top) top = p;
  return top > 0 && price <= top * 0.5 ? top : 0;
}
async function alarm(kind, text) {
  if (Date.now() - (watch.said.get(kind) || 0) < 6 * 3600_000) return;
  watch.said.set(kind, Date.now());
  console.warn(`[compute] WATCHDOG ${kind}: ${text.split("\n")[0]}`);
  if (!OWNER_TG || !BOT) return;
  await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: OWNER_TG, text, link_preview_options: { is_disabled: true } }), signal: AbortSignal.timeout(15000) })
    .catch((e) => console.warn("[compute] watchdog alert:", e.message));
}
async function guardTick() {
  const d = deskState();
  if (!key || !d.deployed) return;
  const now = Date.now() / 1000;
  for (const g of d.gpus) {
    if (!(g.price > 0)) continue;
    const seen = (watch.seen.get(g.id) || []).filter(([t]) => now - t <= 25 * 3600);
    seen.push([now, g.price]); watch.seen.set(g.id, seen);
    const top = bigDrop(seen, now, g.price);
    if (top) await alarm(`drop:${g.id}`, `PERINGATAN MIRAI: harga ${g.name} di kontrak GPU turun ${Math.round((1 - g.price / top) * 100)}% dalam 24 jam (${top} jadi ${g.price} USDG per jam).\nKalau harga mesin memang tidak turun sebanyak itu, kunci poster harga mungkin bocor. Minta tim menghentikan desk GPU sekarang lewat guardian (tanpa timelock).`);
  }
  if (watch.busy) return;
  const me = new Wallet(key.privateKey).address;
  await withRpc(async (p) => {
    const n = await p.getTransactionCount(me, "latest");
    if (watch.busy) return;
    if (watch.nonce == null || n < watch.nonce) { watch.nonce = n; return; }
    if (n > watch.nonce) {
      await alarm("nonce", `PERINGATAN MIRAI: kunci poster harga GPU (${me.slice(0, 6)}…${me.slice(-4)}) mengirim ${n - watch.nonce} transaksi yang BUKAN dari server MIRAI.\nKemungkinan kuncinya bocor. Minta tim menghentikan desk GPU sekarang lewat guardian (tanpa timelock), lalu ganti posternya.`);
      watch.nonce = n;
    }
  });
}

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
  return Math.abs(want - g.price) / g.price >= 0.02 || now - g.updatedAt > 12 * 3600;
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
        const want = rows.find((r) => r.key === g.key)?.desk;
        if (!due(g, want)) continue;
        const n = nextPrice(g.price, want, maxMove);
        if (n == null) continue;
        ids.push(g.id); prices.push(parseUnits(n.toFixed(6), 6));
      }
      if (!ids.length) return;
      await c.postPrices.staticCall(ids, prices);
      watch.busy = true;
      let tx;
      try {
        tx = await c.postPrices(ids, prices, { gasLimit: roomy(await c.postPrices.estimateGas(ids, prices)) });
        await tx.wait();
      } finally { if (tx) watch.nonce = Math.max(watch.nonce ?? 0, tx.nonce + 1); watch.busy = false; }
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
  setTimeout(() => guardTick().catch(() => {}), 60_000).unref();
  setInterval(() => guardTick().catch((e) => console.warn("[compute] watchdog:", e.shortMessage || e.message)), 5 * 60_000).unref();
}
export const postNow = tick;
export const watchNow = guardTick;
