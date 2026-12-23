// Upkeep of the third-generation vaults (SeatVault2, StockVault3) with the keeper's key.
//
// Every minute:
//   1. the price memory: read the pool price from SeatMarket itself, keep one hour of it, post the LOWEST of that hour.
//      Every 30 minutes, or at once when it falls 3% under the last post. A price that rises after a restart waits for
//      half an hour of readings first, so a short spike is never posted.
//   2. rescue: while seat loans are open, look at each agent's stake. Worth less than twice what is owed → callStake
//      (its owner gets 30 minutes to repay or add stake), after that → sell just enough of it to repay the loan.
//   3. settle any stock default the pool's hook could not (see stockDefaults).
//   4. the lock: each vault's identity in the pool must name that vault as its default hook, with the one-second term
//      cap. rearm() is open to anyone, also on an older vault that shares the identity, so put it back at once (see hooks).
// Every ten minutes: count repaid loans, settle defaults the hook missed, close finished books, sell seized stake until
//   the vault has its USDG back, burn what is left, give idle lines back.
//
// Only rescue() and recover() need the key to be the vault's operator, and post() to be the market's keeper. The money
// of a sale can only repay the loan or go behind the vault. Everything is simulated first and sent only if it works.
import { config } from "./config.mjs";
import { act, keeperStatus } from "./keeper.mjs";
import { withRpc } from "./chain.mjs";
import { linesUnder } from "./pool.mjs";
import { call, sponsorIds, SEAT2, STOCK3, MARKET, POOL } from "./vaults3.mjs";

const MINUTE = 60, WINDOW = 60 * MINUTE, POST_EVERY = 30 * MINUTE, MIN_GAP = 5 * MINUTE + 5, WARM = 30 * MINUTE, FALL_BPS = 300n;
const SCALE = 10n ** 12n;
const samples = []; // [unix seconds, price as the market contract counts it]
export const vaultKeeperStatus = { on: false, lastSample: 0, spot: null, posted: null, postedAt: 0, posts: 0, called: 0, rescued: 0, recovered: 0, lastRun: 0, warning: "" };

// ── the rules, pure, so the tests can hold them ──

/** What to post now, or null. list: [[seconds, price]] of the last hour, oldest first. */
export function marketPost(list, last, now) {
  if (!list.length) return null;
  let low = list.reduce((m, [, p]) => (p < m ? p : m), list[0][1]);
  if (low <= 0n) return null;
  if (last.price === 0n) return list.length >= 3 ? low : null;
  const age = now - last.updatedAt;
  if (age < MIN_GAP) return null;
  const fell = low * 10000n < last.price * (10000n - FALL_BPS);
  if (fell) return low;
  if (age < POST_EVERY) return null;
  // a rise needs half an hour of readings, unless the price on chain is about to be too old to lend on (2 hours)
  if (low > last.price && now - list[0][0] < WARM && age < 90 * MINUTE) return null;
  const cap = (last.price * 15n) / 10n; // the contract refuses more than +50% a post
  return low > cap ? cap : low;
}

/** Stake amounts to try for a rescue, smallest first: 2% to 24% more than the loan, at the market price. */
export function rescueAmounts({ staked, due, price, unit = 10n ** 18n }) {
  if (price <= 0n || due <= 0n) return [];
  const out = [];
  for (const pct of [102n, 105n, 109n, 114n, 119n, 124n]) {
    const need = (due * pct * unit * SCALE + 100n * price - 1n) / (100n * price);
    if (need > staked) { if (!out.length && (staked * price) / (unit * SCALE) >= due) out.push(staked); break; }
    out.push(need);
  }
  return out;
}

/** recover() calls to try for the seized stake, [amount, minimum USDG], in order. The minimum is 95% of what is
 *  missing and never 0 (the seller refuses a zero minimum). Each sale leaves a little open (the pool's fee), down to a
 *  base unit or two where 2–24% more is still too little to sell; the last try then sells the most the vault allows
 *  for that loss (worth just under 1.25× it plus one unit, as the vault rounds value down), so the loss can reach 0
 *  and the rest of the seized stake can be burned. */
export function recoverTries({ seized, loss, price, unit = 10n ** 18n }) {
  if (seized <= 0n || loss <= 0n || price <= 0n) return [];
  const min = (loss * 95n) / 100n > 0n ? (loss * 95n) / 100n : 1n;
  const out = rescueAmounts({ staked: seized, due: loss, price, unit }).map((a) => [a, min]);
  let most = (((loss * 5n) / 4n + 1n) * unit * SCALE - 1n) / price;
  if (most > seized) most = seized;
  if (most > 0n && !out.some(([a]) => a === most)) out.push([most, min]);
  return out;
}

/** True when a vault's identity no longer names the vault as its hook, or its lines are not locked (term cap 1). */
export function needsRearm({ hook, maxTerm }, vault) {
  return String(hook).toLowerCase() !== String(vault).toLowerCase() || Number(maxTerm) !== 1;
}

/** The next step for one agent's stake: "call", "clear", "sell" or "". */
export function stakeStep({ thin, calledAt, callDelay, now }) {
  if (!thin) return calledAt ? "clear" : "";
  if (!calledAt) return "call";
  return now >= calledAt + callDelay ? "sell" : "";
}

// ── the loops ──
const seat = (fn, args) => SEAT2.encodeFunctionData(fn, args);
const nowS = () => Math.floor(Date.now() / 1000);
const chainNow = async () => Number((await withRpc((p) => p.getBlock("latest"))).timestamp); // the contracts' clock
let busy = false, slowAt = 0;
const done = new Set(); // loans and books that need nothing more, this run

async function price(c) {
  const M = c.seatMarket;
  const [[spot], [posted, at], now] = await Promise.all([call(M, MARKET, "spotPrice"), call(M, MARKET, "postedPrice"), chainNow()]);
  if (spot > 0n) { samples.push([now, spot]); while (samples.length && samples[0][0] < now - WINDOW) samples.shift(); }
  Object.assign(vaultKeeperStatus, { lastSample: now, spot: spot.toString(), posted: posted.toString(), postedAt: Number(at) });
  const next = marketPost(samples, { price: posted, updatedAt: Number(at) }, now);
  if (next !== null && (await act(`seat price ${next}`, M, MARKET.encodeFunctionData("post", [next])))) { vaultKeeperStatus.posts++; vaultKeeperStatus.posted = next.toString(); vaultKeeperStatus.postedAt = now; }
}

async function stakes(c, ids) {
  const V = c.seatVault2, view = linesUnder(ids.seat);
  const open = view.loans.filter((l) => l.status === "open");
  if (!open.length) return;
  const [[r], now] = await Promise.all([call(V, SEAT2, "rules"), chainNow()]);
  for (const agent of new Set(open.map((l) => l.agent))) {
    const [[b], [value, owed, thin]] = await Promise.all([call(V, SEAT2, "books", [agent]), call(V, SEAT2, "health", [agent])]);
    if (!b.open || b.defaulted) continue;
    const step = stakeStep({ thin, calledAt: Number(b.calledAt), callDelay: Number(r.callDelay), now });
    if (step === "call" || step === "clear") {
      if (await act(`${step === "call" ? "call the stake of" : "clear the call on"} agent ${agent} (${value} against ${owed})`, V, seat("callStake", [agent])) && step === "call") vaultKeeperStatus.called++;
    } else if (step === "sell") await rescue(c, agent, open.filter((l) => l.agent === agent));
  }
}

async function rescue(c, agent, loans) {
  const V = c.seatVault2;
  for (const l of loans) {
    const [[b], [, , thin], [ln], [posted], [spot]] = await Promise.all([call(V, SEAT2, "books", [agent]), call(V, SEAT2, "health", [agent]), call(c.pool, POOL, "loans", [l.id]), call(c.seatMarket, MARKET, "postedPrice"), call(c.seatMarket, MARKET, "spotPrice")]);
    if (!thin) return; // one repaid loan can be enough
    if (Number(ln.status) !== 1) continue;
    const due = ln.principal + ln.fee + ln.premium;
    let ok = false;
    for (const amount of rescueAmounts({ staked: b.staked, due, price: posted > spot ? posted : spot })) {
      ok = await act(`rescue loan ${l.id} of agent ${agent}`, V, seat("rescue", [l.id, amount, due]));
      if (ok) { vaultKeeperStatus.rescued++; break; }
    }
    if (!ok) { vaultKeeperStatus.warning = `loan ${l.id}: the stake could not be sold for what is owed`; console.warn("[vaults]", vaultKeeperStatus.warning); }
  }
}

// Every minute, not every ten: a stock default the vault has not settled (the pool tolerates a failing hook, as when the
// stock's issuer pauses transfers) is settled as soon as it can be. Until it is, the borrower could mark a later loan
// first, and that later default closes the position and hands back the collateral the first one should have covered.
const settledStock = new Set();
async function stockDefaults(c, ids) {
  const V = c.stockVault3;
  for (const l of linesUnder(ids.stock).loans) {
    if (l.status !== "defaulted" || settledStock.has(l.id)) continue;
    if ((await call(V, STOCK3, "defaultProcessed", [l.id]))[0]) { settledStock.add(l.id); continue; }
    if (await act(`settle stock default ${l.id} (the pool's hook did not)`, V, STOCK3.encodeFunctionData("processDefault", [l.id]))) settledStock.add(l.id);
  }
}

// A default whose hook went to another vault is settled by stockDefaults and chores; this puts the hook back.
async function hooks(c, ids) {
  for (const [V, iface, id, name] of [[c.seatVault2, SEAT2, ids.seat, "seat"], [c.stockVault3, STOCK3, ids.stock, "stock"]]) {
    if (!V || !(id >= 0)) continue;
    const [info] = await call(c.pool, POOL, "sponsorInfo", [id]);
    if (!needsRearm(info, V)) continue;
    vaultKeeperStatus.warning = `${name} identity ${id}: hook ${info.hook}, term cap ${info.maxTerm}`;
    console.warn("[vaults]", vaultKeeperStatus.warning);
    await act(`rearm the ${name} vault`, V, iface.encodeFunctionData("rearm", []));
  }
}

// simulate, send if it works, and do not ask again this run once it did
async function once(key, label, to, data) { if (done.has(key)) return; if (await act(label, to, data)) done.add(key); }

async function chores(c, ids) {
  if (c.seatVault2) {
    const V = c.seatVault2, view = linesUnder(ids.seat);
    for (const l of view.loans) {
      if (done.has(`s${l.id}`) || l.status === "open") continue;
      if (l.status === "repaid") {
        if ((await call(V, SEAT2, "loanRecorded", [l.id]))[0]) { done.add(`s${l.id}`); continue; }
        await once(`s${l.id}`, `record seat loan ${l.id}`, V, seat("recordLoan", [l.id]));
      } else if (l.status === "defaulted") {
        const [b] = await call(V, SEAT2, "books", [l.agent]);
        if (b.open && !b.defaulted) await act(`settle seat default ${l.id}`, V, seat("processDefault", [l.id]));
        if (b.open && b.defaulted) await act(`close the book of agent ${l.agent}`, V, seat("finalize", [l.agent]));
        if (!b.open) done.add(`s${l.id}`);
      }
    }
    for (const a of view.agents) {
      await act(`promote agent ${a.id}`, V, seat("promote", [a.id]));
      if (a.line > a.out) await act(`trim the seat line of agent ${a.id}`, V, seat("trim", [a.id]));
    }
    const [t] = await call(V, SEAT2, "totals");
    if (t.seized > 0n && t.lossToRecover > 0n) {
      const [[posted], [spot]] = await Promise.all([call(c.seatMarket, MARKET, "postedPrice"), call(c.seatMarket, MARKET, "spotPrice")]);
      const p = posted > spot ? posted : spot;
      let ok = false;
      for (const [amount, min] of recoverTries({ seized: t.seized, loss: t.lossToRecover, price: p })) if ((ok = await act("sell seized stake", V, seat("recover", [amount, min])))) break;
      if (!ok) ok = await act("sell all seized stake", V, seat("recover", [t.seized, 1n]));
      if (ok) vaultKeeperStatus.recovered++;
    } else if (t.seized > 0n) await act("burn seized stake", V, seat("burnSeized", []));
  }
  if (c.stockVault3) {
    const V = c.stockVault3, view = linesUnder(ids.stock), enc = (fn, a) => STOCK3.encodeFunctionData(fn, a);
    const closed = new Map();
    for (const l of view.loans) if (l.status !== "open" && !done.has(`k${l.id}`)) (closed.get(l.agent) || closed.set(l.agent, []).get(l.agent)).push(l);
    for (const [agent, list] of closed) {
      const [[p], [open]] = await Promise.all([call(V, STOCK3, "positions", [agent]), call(V, STOCK3, "openLoansOf", [agent])]);
      const listed = new Set(open.map(Number));
      if (list.some((l) => l.status === "repaid" && listed.has(l.id))) await act(`count repaid stock loans of agent ${agent}`, V, enc("sync", [agent]));
      for (const l of list) if (l.status === "defaulted" && p.open) { await act(`settle stock default ${l.id}`, V, enc("processDefault", [l.id])); }
      if (p.open && list.some((l) => l.status === "defaulted")) await act(`close the stock position of agent ${agent}`, V, enc("finalize", [agent]));
      for (const l of list) if (!listed.has(l.id) && (l.status === "repaid" || !p.open)) done.add(`k${l.id}`);
    }
    for (const a of view.agents) if (a.line > a.out) await act(`trim the stock line of agent ${a.id}`, V, enc("trim", [a.id]));
  }
}

export async function vaultTick({ slow = false } = {}) {
  const c = config().contracts;
  if (busy || !keeperStatus.enabled || (!c.seatVault2 && !c.stockVault3 && !c.seatMarket)) return;
  busy = true;
  const step = async (name, fn) => { try { await fn(); } catch (e) { console.warn(`[vaults] ${name}:`, e.shortMessage || e.message); } };
  try {
    if (c.seatMarket) await step("price", () => price(c));
    if (c.seatVault2 || c.stockVault3) {
      const ids = await sponsorIds();
      if (c.seatVault2) await step("stakes", () => stakes(c, ids));
      await step("hooks", () => hooks(c, ids));
      if (c.stockVault3) await step("stock defaults", () => stockDefaults(c, ids));
      if (slow || Date.now() - slowAt > (config().local ? 8_000 : 10 * 60_000)) { slowAt = Date.now(); await step("chores", () => chores(c, ids)); }
    }
    vaultKeeperStatus.lastRun = nowS();
  } catch (e) { console.warn("[vaults]", e.shortMessage || e.message); }
  finally { busy = false; }
}

export function initVaultKeeper() {
  const c = config().contracts;
  if (!keeperStatus.enabled || (!c.seatVault2 && !c.stockVault3 && !c.seatMarket)) return;
  vaultKeeperStatus.on = true;
  console.log("[vaults] keeper on");
  setTimeout(vaultTick, config().local ? 2_000 : 25_000).unref();
  setInterval(vaultTick, config().local ? 5_000 : 60_000).unref();
}
