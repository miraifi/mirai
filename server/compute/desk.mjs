// The ComputeDesk contract, read for the site: its terms, the GPUs with their posted prices, every series with its
// reserve and coverage, and a wallet's hours and open sessions. Refreshed every 30 seconds. Until the contract's
// address is in config/deployments.json (key computeDesk) this reports "not deployed" and nothing else.
import { Contract, formatUnits, decodeBytes32String } from "ethers";
import { config } from "../config.mjs";
import { withRpc } from "../chain.mjs";
import { DESK_ABI, HOUR_ABI } from "../../public/js/compute-abi.js";

const S = { deployed: false, address: "", terms: null, gpus: [], series: [], totals: null, at: 0, paused: false };
const h = (v) => Number(formatUnits(v, 18));      // hours
const u = (v) => Number(formatUnits(v, 6));       // USDG / USD
const key = (b) => { try { return decodeBytes32String(b); } catch { return String(b); } };
const MAX = (1n << 256n) - 1n;
const TERMS = [7, 30, 90, 180];   // days; a term shows only while a series of it is open

async function read() {
  const addr = config().contracts.computeDesk || "";
  S.address = addr;
  if (!addr) { S.deployed = false; S.series = []; S.gpus = []; S.totals = null; S.terms = null; return; }
  try {
    await withRpc(async (p) => {
      const d = new Contract(addr, DESK_ABI, p);
      const [markup, swapFee, maxAge, timeout, paused, total, gN, sN, sweep] = await Promise.all([d.markupBps(), d.swapFeeBps(), d.maxPriceAge(), d.sessionTimeout(), d.paused(), d.totalReserve(), d.gpuCount(), d.seriesCount(), d.sweepDelay()]);
      const gpus = await Promise.all(Array.from({ length: Number(gN) }, (_, i) => d.gpuInfo(i)));
      const infos = await Promise.all(Array.from({ length: Number(sN) }, (_, i) => d.seriesInfo(i)));
      const extra = await Promise.all(infos.map((s, i) => Promise.all([new Contract(s.token, HOUR_ABI, p).symbol(), d.coverageBps(i)])));
      const now = Number((await p.getBlock("latest"))?.timestamp || Date.now() / 1000);   // the chain's clock decides what has expired
      S.gpus = gpus.map((g, id) => ({ id, key: key(g.key), name: g.name, symbol: g.symbol, active: g.active, price: u(g.price), updatedAt: Number(g.updatedAt), fresh: g.fresh }));
      S.series = infos.map((s, id) => {
        const g = S.gpus[Number(s.gpuId)], cov = extra[id][1];
        const days = Math.max(0, Math.round((Number(s.expiry) - now) / 86400));
        return {
          id, token: s.token, symbol: extra[id][0], gpu: g?.key || "", gpuName: g?.name || "", expiry: Number(s.expiry), daysLeft: days, premiumBps: Number(s.premiumBps),
          // the term it is offered under: the nearest one at or above what is left
          days: TERMS.find((t) => days <= t) || 180,
          cap: h(s.capHours), sold: h(s.soldHours), outstanding: h(s.outstanding), escrowed: h(s.escrowed), reserve: u(s.reserve),
          open: s.open && Number(s.expiry) > now && !paused, expired: Number(s.expiry) <= now, sweepAt: Number(s.sweepAt), swept: Number(s.sweepAt) <= now, coverageBps: cov === MAX ? null : Number(cov),
        };
      });
      const premiums = TERMS.map((t) => { const s = S.series.find((x) => x.days === t && x.open); return s ? { days: t, premiumBps: s.premiumBps } : null; }).filter(Boolean);
      S.terms = { markupBps: Number(markup), swapFeeBps: Number(swapFee), maxPriceAgeHours: Math.round(Number(maxAge) / 3600), sessionTimeoutHours: Math.round(Number(timeout) / 3600), swapWindowDays: Math.round(Number(sweep) / 86400), terms: premiums.length ? premiums : [{ days: 30, premiumBps: 200 }, { days: 90, premiumBps: 600 }, { days: 180, premiumBps: 1200 }] };
      S.totals = { reserve: u(total), outstanding: S.series.reduce((a, s) => a + s.outstanding, 0), sold: S.series.reduce((a, s) => a + s.sold, 0) };
      S.paused = paused; S.deployed = true; S.at = Date.now();
    });
  } catch (e) { console.warn("[compute] desk:", e.shortMessage || e.message); }
}

export async function initDesk() {
  await read();
  if (process.env.COMPUTE_PRICES === "0") return;
  setInterval(() => read().catch(() => {}), 30_000).unref();
}
export const deskState = () => S;
export const refreshDesk = read;

// a wallet's hour tokens (per series) and its open sessions
export async function hoursOf(addr) {
  if (!S.deployed) return { addr, deployed: false, tokens: [], sessions: [] };
  return withRpc(async (p) => {
    const d = new Contract(S.address, DESK_ABI, p);
    const [bals, ids] = await Promise.all([Promise.all(S.series.map((s) => new Contract(s.token, HOUR_ABI, p).balanceOf(addr))), d.sessionsOf(addr)]);
    const sess = await Promise.all(ids.map((id) => d.sessionInfo(id)));
    return {
      addr, deployed: true,
      tokens: S.series.map((s, i) => ({ series: s.id, symbol: s.symbol, gpu: s.gpu, gpuName: s.gpuName, token: s.token, expiry: s.expiry, expired: s.expired, sweepAt: s.sweepAt, swept: s.swept, hours: h(bals[i]), raw: bals[i].toString() })).filter((t) => t.raw !== "0"),
      sessions: sess.map((x, i) => ({ id: Number(ids[i]), series: Number(x.seriesId), symbol: S.series[Number(x.seriesId)]?.symbol || "", gpuName: S.series[Number(x.seriesId)]?.gpuName || "", hours: h(x.hoursWad), startedAt: Number(x.startedAt), reclaimAt: Number(x.reclaimAt) })),
    };
  });
}
