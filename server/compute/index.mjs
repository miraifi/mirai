// MIRAI Compute: prepaid GPU hours in USDG. This module serves the price board (two open datasets, see prices.mjs),
// the desk's state read from the chain once the ComputeDesk contract is deployed (desk.mjs), and quotes.
//
//   GET /api/compute            what is live, the terms, the board (no history), the series and reserves
//   GET /api/compute/prices     the board with 30 days of daily history per model
//   GET /api/compute/quote      ?gpu=h100&hours=50&days=90 → the locked price and the cost in USDG
//   GET /api/compute/hours      ?addr=0x… → that wallet's hour tokens and open sessions (once the desk is live)
//   GET /api/compute/credit-plan ?agent=&gpu=&hours=&days=&term=&wallet= → lock hours with money from the agent's line
//                               (unsigned borrow → approve → buy, the borrow dry-run first; credit.mjs)
//   /api/compute/session…       renting the machine for an open session (sessions.mjs)
//
// Honest by construction: `live` flags say which parts work today. Until the desk is deployed the terms below are the
// ones the contract will start with and every quote is marked `indicative`.
import { isAddress, getAddress } from "ethers";
import { config } from "../config.mjs";
import { initPrices, board, priceOf, fresh, GPUS, SOURCES, setCostReader } from "./prices.mjs";
import { providerFromEnv } from "./providers.mjs";
import { initDesk, deskState, hoursOf } from "./desk.mjs";
import { initPoster, posterStatus } from "./poster.mjs";
import { initSessions, handleSessions, sessionsStatus, sessionPublic } from "./sessions.mjs";
import { creditPlan } from "./credit.mjs";

// the terms the desk starts with (read from the contract instead once it is deployed)
export const DEFAULT_TERMS = { markupBps: 500, swapFeeBps: 500, maxPriceAgeHours: 36, swapWindowDays: 180, terms: [{ days: 30, premiumBps: 200 }, { days: 90, premiumBps: 600 }, { days: 180, premiumBps: 1200 }] };

export async function initCompute(dataDir) {
  // one set of GPU providers: the sessions rent from it, and the desk's price follows what its machines cost
  const provider = providerFromEnv({ local: config().local });
  if (provider?.offers) setCostReader((gpu) => ((provider.gpus || []).includes(gpu) ? provider.offers(gpu) : []));
  await initPrices(dataDir);
  await initDesk(dataDir);
  initPoster();
  await initSessions(dataDir, { provider });
}

function terms() {
  const d = deskState();
  return d.deployed && d.terms ? d.terms : DEFAULT_TERMS;
}
// what works today, said plainly
function live() {
  const d = deskState();
  return {
    prices: board().updatedAt > 0,
    pricesFresh: fresh(terms().maxPriceAgeHours),
    desk: d.deployed,                                   // hour tokens can be bought
    sessions: d.deployed && sessionsStatus.enabled,     // a GPU provider and the operator are connected: hours can be spent
  };
}
export function quote(key, hours, days) {
  const t = terms();
  const term = t.terms.find((x) => x.days === days);
  const g = GPUS.find((x) => x.key === key);
  const d = deskState();
  // once the desk is live a buyer pays against the price posted on-chain, so the quote uses that one
  const posted = d.deployed ? d.gpus.find((x) => x.key === key) : null;
  const market = posted?.price > 0 ? posted.price : priceOf(key);
  if (!g) return { error: "unknown gpu" };
  if (!g.lock) return { error: "this model is tracked only, it cannot be locked yet" };
  if (!term) return { error: `days must be one of ${t.terms.map((x) => x.days).join(", ")}` };
  if (!(hours > 0) || hours > 100000) return { error: "hours" };
  if (market == null) return { error: "no price reading for this model right now" };
  const perHour = market * (10000 + t.markupBps + term.premiumBps) / 10000;
  const series = d.deployed ? d.series.find((s) => s.gpu === key && s.days === days && s.open) || null : null;
  return {
    gpu: key, name: g.name, hours, days, market, markupBps: t.markupBps, premiumBps: term.premiumBps,
    pricePerHour: Math.round(perHour * 1e6) / 1e6, cost: Math.ceil(perHour * hours * 1e6) / 1e6, currency: "USDG",
    indicative: !series,                                // true: no open series on-chain for this yet
    series: series ? { id: series.id, token: series.token, symbol: series.symbol, expiry: series.expiry } : null,
    priceAt: posted?.price > 0 ? posted.updatedAt * 1000 : board().updatedAt, priceFrom: posted?.price > 0 ? "posted on-chain" : "price board",
  };
}

export function computeSummary() {
  const b = board(), d = deskState(), c = config();
  return {
    live: live(), chainId: c.chainId, desk: d.address || "", terms: terms(),
    updatedAt: b.updatedAt, sourceAt: b.sourceAt, unit: b.unit, sources: SOURCES,
    gpus: b.rows.map(({ history, ...r }) => r),
    series: d.series || [], totals: d.totals || null, paused: Boolean(d.paused),
    posted: (d.gpus || []).map((g) => ({ gpu: g.key, price: g.price, updatedAt: g.updatedAt, fresh: g.fresh })),
    poster: { on: posterStatus.enabled, lastAt: posterStatus.lastAt },
  };
}

export async function handleCompute(req, res, url, send) {
  const p = url.pathname;
  if (!p.startsWith("/api/compute")) return false;
  if (await handleSessions(req, res, url, send)) return true;
  const q = url.searchParams;
  if (p === "/api/compute") { send(res, 200, computeSummary(), "public, max-age=20"); return true; }
  if (p === "/api/compute/prices") { const b = board(); send(res, 200, { ...b, sources: SOURCES, terms: terms() }, "public, max-age=60"); return true; }
  if (p === "/api/compute/quote") {
    const r = quote(String(q.get("gpu") || "").toLowerCase(), Number(q.get("hours")), Number(q.get("days") || 90));
    send(res, r.error ? 400 : 200, r);
    return true;
  }
  if (p === "/api/compute/credit-plan") {
    const { status, ...r } = await creditPlan(Object.fromEntries(q));
    send(res, status, r, "no-store");
    return true;
  }
  if (p === "/api/compute/hours") {
    const a = q.get("addr") || "";
    if (!isAddress(a)) { send(res, 400, { error: "addr" }); return true; }
    const h = await hoursOf(getAddress(a));
    for (const x of h.sessions) Object.assign(x, { service: sessionPublic(x.id) });   // what the session service is doing with it, if anything
    send(res, 200, h);
    return true;
  }
  send(res, 404, { error: "not found" });
  return true;
}
