// GPU rental prices for MIRAI Compute, read from two open datasets (both CC BY 4.0):
//   · GPUPerHour's Cloud GPU Price Index, daily medians per GPU model   https://gpuperhour.com/gpu-price-index
//   · GetDeploying's GPU rental price history, weekly on-demand medians https://getdeploying.com/dataset
// The board's price of a model (`price`) is the middle of the two readings (with one source down, the other alone, and
// the row says so). Nothing here is made up: a model with no reading shows no price. The last good reading is kept on
// disk so a restart or a source outage shows the last real numbers, with their age.
//
// The desk's price (`desk`: what the poster posts on-chain, what a buyer pays before markup and premium, and what a
// session's machine is held to) follows what renting one machine of the model costs right now at the GPU providers the
// sessions use, plus a buffer for the minutes a session does not count (the machine starting and its GPU test) and for
// machines that fail that test: COMPUTE_COST_BUFFER_BPS, 10% by default. One cost reading is the third-cheapest machine
// on offer across the providers (the dearest when fewer are on offer), so one cheap machine that may be gone in a
// minute does not set it; the desk uses the median of the readings of the last six hours, so it does not jitter. With
// no cost reading in the last three hours the desk falls back to the board's market price.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

// key: MIRAI's short name. gph: GPUPerHour slugs that are this model (their daily medians are averaged by offer
// count). gd: GetDeploying slug. lock: the desk sells hours for it (the others are tracked on the board only). next: models queued to open (no date shown), shown as "soon".
export const GPUS = [
  { key: "rtx4090", name: "RTX 4090", symbol: "c4090", gph: ["rtx-4090"], gd: "nvidia-rtx-4090", lock: true },
  { key: "a100", name: "A100 80GB", symbol: "cA100", gph: ["a100-sxm-80gb", "a100-pcie-80gb"], gd: "nvidia-a100", lock: true },
  { key: "h100", name: "H100", symbol: "cH100", gph: ["h100-sxm-80gb", "h100-pcie-80gb"], gd: "nvidia-h100", lock: true },
  { key: "h200", name: "H200", symbol: "cH200", gph: ["h200-sxm"], gd: "nvidia-h200", lock: false, next: true },
  { key: "b200", name: "B200", symbol: "cB200", gph: ["b200-sxm"], gd: "nvidia-b200", lock: false, next: true },
  { key: "l40s", name: "L40S", symbol: "cL40S", gph: ["l40s"], gd: "nvidia-l40s", lock: false, next: true },
  { key: "rtx5090", name: "RTX 5090", symbol: "c5090", gph: ["rtx-5090"], gd: "nvidia-rtx-5090", lock: false, next: true },
  { key: "pro6000", name: "RTX PRO 6000", symbol: "cPRO6000", gph: ["rtx-pro-6000-blackwell"], gd: "nvidia-rtx-pro-6000", lock: false, next: true },
  { key: "a6000", name: "RTX A6000", symbol: "cA6000", gph: ["rtx-a6000"], gd: "nvidia-a6000", lock: false, next: true },
  { key: "rtx3090", name: "RTX 3090", symbol: "c3090", gph: ["rtx-3090"], gd: "nvidia-rtx-3090", lock: false, next: true },
  { key: "mi300x", name: "MI300X", symbol: "cMI300X", gph: ["mi300x"], gd: "amd-mi300x", lock: false },
];
export const SOURCES = [
  { id: "gpuperhour", name: "GPUPerHour", url: "https://gpuperhour.com/gpu-price-index", license: "CC BY 4.0", cadence: "daily" },
  { id: "getdeploying", name: "GetDeploying", url: "https://getdeploying.com/dataset", license: "CC BY 4.0", cadence: "weekly" },
];
const GPH_CSV = "https://api.gpuperhour.com/api/price-index/export.csv?days=30";
const GD_CSV = "https://getdeploying.com/dataset/gpu-prices/weekly.csv";
const UA = "mirai-compute-prices/1.0";
const HOUR = 3600_000;
export const COST_MAX_AGE = 3 * HOUR, COST_WINDOW = 6 * HOUR;
const bufferBps = () => { const v = Number(process.env.COMPUTE_COST_BUFFER_BPS); return process.env.COMPUTE_COST_BUFFER_BPS && Number.isFinite(v) && v >= 0 && v <= 5000 ? v : 1000; };

// one cost reading from a list of offers ({ price } per machine-hour): the third-cheapest, or the dearest of fewer
export function costOf(offers) {
  const p = (offers || []).map((o) => Number(o?.price)).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  return p.length ? p[Math.min(2, p.length - 1)] : null;
}
// the cost the desk uses: the median of the readings of the last six hours, if the newest is under three hours old
export function costNow(readings, now = Date.now()) {
  const r = (readings || []).filter((x) => x && x.price > 0 && now - x.at < COST_WINDOW);
  if (!r.length || now - Math.max(...r.map((x) => x.at)) >= COST_MAX_AGE) return null;
  const p = r.map((x) => x.price).sort((a, b) => a - b), m = p.length >> 1;
  return p.length % 2 ? p[m] : (p[m - 1] + p[m]) / 2;
}

// small CSV reader (quoted fields, doubled quotes)
export function parseCsv(text) {
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else if (ch !== "\r") cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  if (!rows.length) return [];
  const head = rows[0];
  return rows.slice(1).filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const round = (n, d = 4) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

// GPUPerHour: per model, one reading per day = the slugs' medians weighted by how many offers each had that day
export function fromGph(rows) {
  const out = {};
  for (const g of GPUS) {
    const days = new Map();
    for (const r of rows) {
      if (!g.gph.includes(r.gpu_slug)) continue;
      const p = num(r.median_price_per_gpu); if (p == null) continue;
      const w = Math.max(1, Number(r.offer_count) || 1);
      const d = days.get(r.snapshot_date) || { sum: 0, w: 0, providers: 0 };
      d.sum += p * w; d.w += w; d.providers += Number(r.provider_count) || 0;
      days.set(r.snapshot_date, d);
    }
    const series = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, d]) => ({ date, price: round(d.sum / d.w), providers: d.providers }));
    if (series.length) out[g.key] = series;
  }
  return out;
}
// GetDeploying: the latest on-demand weekly median per model
export function fromGd(rows) {
  const out = {};
  for (const g of GPUS) {
    let best = null;
    for (const r of rows) {
      if (r.gpu_slug !== g.gd || r.billing_type !== "ON_DEMAND") continue;
      const p = num(r.median_price); if (p == null) continue;
      if (!best || r.date > best.date) best = { date: r.date, price: round(p), providers: Number(r.provider_count) || 0 };
    }
    if (best) out[g.key] = best;
  }
  return out;
}
// the board: one row per model
export function build({ gph = {}, gd = {}, gphAt = 0, gdAt = 0, cost = {}, buffer = 1000, now = Date.now() }) {
  const rows = GPUS.map((g, id) => {
    const hist = gph[g.key] || [], a = hist.length ? hist[hist.length - 1] : null, b = gd[g.key] || null;
    const readings = [a?.price, b?.price].filter((x) => x != null);
    const price = readings.length ? round(readings.reduce((s, x) => s + x, 0) / readings.length) : null;
    const first = hist[0]?.price ?? null;
    const c = costNow(cost[g.key], now), desk = c != null ? round(c * (10000 + buffer) / 10000) : price;
    const prices = [...hist.map((h) => h.price), ...(price != null && hist.length ? [price] : [])]; // the price shown now belongs to its own 30-day range
    return {
      id, key: g.key, name: g.name, symbol: g.symbol, lock: g.lock, ...(g.next && !g.lock ? { next: true } : {}), price,
      desk, deskFrom: desk == null ? null : c != null ? "machine cost" : "market",
      sources: { gpuperhour: a ? { price: a.price, date: a.date } : null, getdeploying: b ? { price: b.price, date: b.date } : null },
      readings: readings.length,
      providers: Math.max(a?.providers || 0, b?.providers || 0),
      change30d: a && first ? round((a.price - first) / first) : null,
      low30d: prices.length ? Math.min(...prices) : null, high30d: prices.length ? Math.max(...prices) : null,
      history: hist.map((h) => ({ date: h.date, price: h.price })),
    };
  });
  return { updatedAt: Math.max(gphAt, gdAt), sourceAt: { gpuperhour: gphAt, getdeploying: gdAt }, unit: "USD per GPU-hour, on-demand median", rows };
}

const S = { gph: {}, gd: {}, gphAt: 0, gdAt: 0, cost: {}, costAt: 0, board: build({}), file: "" };
const rebuild = () => { S.board = build({ ...S, buffer: bufferBps() }); };
// reads machine offers for one model ({ price } each); set by index.mjs from the sessions' GPU providers
let costReader = null;
export function setCostReader(fn) { costReader = typeof fn === "function" ? fn : null; }
async function get(url) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "text/csv,*/*" }, signal: AbortSignal.timeout(45_000) });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.text();
}
async function save() {
  if (!S.file) return;
  try { await writeFile(S.file, JSON.stringify({ gph: S.gph, gd: S.gd, gphAt: S.gphAt, gdAt: S.gdAt, cost: S.cost, costAt: S.costAt })); } catch (e) { console.warn("[compute] could not save prices:", e.message); }
}
async function readGph() {
  try { const m = fromGph(parseCsv(await get(GPH_CSV))); if (Object.keys(m).length) { S.gph = m; S.gphAt = Date.now(); } }
  catch (e) { console.warn("[compute] GPUPerHour:", e.message); }
}
async function readGd() {
  try { const m = fromGd(parseCsv(await get(GD_CSV))); if (Object.keys(m).length) { S.gd = m; S.gdAt = Date.now(); } }
  catch (e) { console.warn("[compute] GetDeploying:", e.message); }
}
async function readCosts() {
  if (!costReader) return;
  S.costAt = Date.now();
  for (const g of GPUS) {
    try {
      const c = costOf(await costReader(g.key));
      const keep = (S.cost[g.key] || []).filter((x) => Date.now() - x.at < COST_WINDOW);
      if (c != null) keep.push({ price: round(c), at: Date.now() });
      if (keep.length) S.cost[g.key] = keep; else delete S.cost[g.key];
    } catch (e) { console.warn(`[compute] machine cost ${g.key}:`, e.message); }
  }
}
async function refresh(force) {
  const now = Date.now(), jobs = [];
  if (force || now - S.gphAt > HOUR) jobs.push(readGph());
  if (force || now - S.gdAt > 6 * HOUR) jobs.push(readGd());
  if (force || now - S.costAt > 15 * 60_000) jobs.push(readCosts());
  if (!jobs.length) return;
  await Promise.all(jobs);
  rebuild();
  await save();
}

export async function initPrices(dataDir) {
  await mkdir(dataDir, { recursive: true }).catch(() => {});
  S.file = join(dataDir, "compute-prices.json");
  try { Object.assign(S, JSON.parse(await readFile(S.file, "utf8"))); S.cost ||= {}; rebuild(); } catch {}
  if (process.env.COMPUTE_PRICES === "0") return;          // tests: no network
  refresh().catch(() => {});
  setInterval(() => refresh().catch(() => {}), 10 * 60_000).unref();
}
export const board = () => S.board;
// the desk's price before markup (machine cost plus the buffer, else the market price): what a buyer pays against and
// what a session's machine is held to
export const priceOf = (key) => { const r = S.board.rows.find((x) => x.key === key); return r?.desk ?? r?.price ?? null; };
// a reading older than this is too old to sell against (the contract enforces its own limit on the posted price)
export const fresh = (maxHours = 36) => S.board.updatedAt > 0 && Date.now() - S.board.updatedAt < maxHours * HOUR;
