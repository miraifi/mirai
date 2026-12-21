// MIRAI Score: a pure, deterministic function of public pool data. Anyone holding /api/snapshot (plus the published
// weights) can rebuild every number. The on-chain lens score stays the floor the contracts use; this one is richer
// and changes only through a new weights version announced on the dev log.
//
// Idea in one line: a point is earned only by money that SOMEONE ELSE left at risk on the agent, for real time,
// and got back on time. Your own money, your own wallets and your own customers' round trips earn nothing.
//
// 1.1.0 (21 Dec 2026): one small exception, "secured". A loan backed by the agent's own stock tokens risks nobody
// else's money, but holding it for a week and paying it back on time is still a sign of care: a few points, capped,
// one loan at a time, and never toward a floor. Also: the second $MIRAI vault and the Ethos lane count from day one,
// like the treasury and the first $MIRAI vault, and a loan a vault paid off itself (by selling what was locked)
// earns nothing.

export const WEIGHTS = Object.freeze({
  version: "1.1.0",
  max: 1000,
  held: { max: 300, usdgDaysPerPoint: 10, incomeBonus: 0.25 },        // others' USDG x days held, repaid on time
  matured: { max: 200, minDays: 7, full: 50, points: 20 },              // loans held 7+ days, scaled by size
  backing: { max: 150, usdgPerPoint: 5 },                               // others' money behind the agent right now
  tenure: { max: 100, daysPerPoint: 2 },                                // since the first loan, reset on a change of hands
  recourse: { max: 100, points: 50 },                                   // a backed agent's debt the backer paid itself
  income: { max: 150, windowDays: 30, minPayer: 1, capPerPayer: 20, perPayer: 5, perPayerMax: 50, unknownWeight: 0.5 },
  secured: { max: 50, minDays: 7, points: 5 },                         // stock-backed loans held 7+ days, one at a time; no floors
  penalty: { late: 10, backedDefault: 75 },
  backerMinDays: 30,                                                    // a backer counts once it is 30 days on MIRAI
  floors: [                                                             // Kota Blok: what the record has built
    { rung: 0, name: "lot" },
    { rung: 1, name: "footing", backedRepaid: 1 },
    { rung: 2, name: "frame", backedRepaid: 3, spanDays: 14, late: 0 },
    { rung: 3, name: "tower", recordScore: 300, daysSinceFirst: 30 },
    { rung: 4, name: "skyline", incomePoints: 50, payers: 3 },
  ],
});

const DAY = 86400;
const lc = (a) => String(a || "").toLowerCase();
const round = (x) => Math.round(x * 100) / 100;

// Clusters: an agent's owner, its declared payment wallet and any extra links (address or "agent:<id>") are one party.
export function makeCluster(snap, links = []) {
  const parent = new Map();
  const find = (x) => { while (parent.get(x) && parent.get(x) !== x) x = parent.get(x); return x; };
  const join = (a, b) => { if (!a || !b) return; parent.has(a) || parent.set(a, a); parent.has(b) || parent.set(b, b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const [id, ag] of Object.entries(snap.agents)) { join(`agent:${id}`, lc(ag.owner) || `agent:${id}`); if (ag.wallet) join(`agent:${id}`, lc(ag.wallet)); }
  for (const [id, s] of Object.entries(snap.sponsors)) if (s.owner) join(`agent:${id}`, lc(s.owner));
  for (const group of links) for (let i = 1; i < group.length; i++) join(lc(group[0]), lc(group[i]));
  return (x) => { const k = typeof x === "number" ? `agent:${x}` : lc(x); return parent.has(k) ? find(k) : k; };
}

// Is this loan's backer someone else? Protocol roots (treasury, both $MIRAI vaults, the Ethos lane) count from day one;
// the stock vaults stand on the agent's own tokens; any other root must be under different control and 30+ days old
// when the loan was issued.
const known = (id) => id != null && Number(id) >= 0;
const isOne = (id, keys, src = {}) => known(id) && keys.some((k) => known(src[k]) && Number(src[k]) === Number(id));
const PROTOCOL = ["treasury", "seat", "seat2", "ethos"], STOCK = ["stock", "stock3"], VAULTS = ["seat", "seat2", ...STOCK];
export const backedByOwnStock = (loan, snap) => isOne(loan.sponsor, STOCK, snap.sources);
export function backedBySomeoneElse(loan, snap, party) {
  if (!known(loan.sponsor)) return false;
  if (isOne(loan.sponsor, PROTOCOL, snap.sources)) return true;
  if (backedByOwnStock(loan, snap)) return false;
  const s = snap.sponsors[loan.sponsor];
  if (!s) return false;
  const borrower = loan.owner ? party(loan.owner) : party(loan.agent);
  if (party(loan.sponsor) === borrower || (s.owner && party(s.owner) === borrower)) return false;
  return Boolean(s.enrolledAt) && loan.at - s.enrolledAt >= WEIGHTS.backerMinDays * DAY;
}
// A vault that sells what was locked pays the loan itself: the lenders are whole, but the agent did not repay.
export function paidByVault(loan, snap) {
  const vault = isOne(loan.sponsor, VAULTS, snap.sources) && snap.sponsors[loan.sponsor]?.owner;
  return Boolean(vault && loan.payer) && lc(vault) === lc(loan.payer);
}

// income: { [agentId]: [{ from, usdg, at }] } x402 payments to the agent's wallet (filled by the x402 reader, M4).
export function scoreAgent(id, snap, { links = [], income = {}, payerScore = () => null } = {}) {
  const W = WEIGHTS, now = snap.now, party = makeCluster(snap, links);
  const ag = snap.agents[id];
  const me = party(Number(id));
  const loans = Object.values(snap.loans).filter((l) => l.agent === Number(id)).sort((a, b) => a.at - b.at);
  const out = { agent: Number(id), version: W.version, score: 0, max: W.max, rung: 0, floor: "lot", components: [], penalties: [], details: {}, next: null, at: now };
  if (!ag && !snap.sponsors[id]) return { ...out, unknown: true };

  // a default anywhere in the party zeroes the whole party
  const partyDefault = Object.values(snap.loans).some((l) => l.status === "defaulted" && (party(l.agent) === me || (l.owner && party(l.owner) === me)));
  if (partyDefault) return { ...out, defaulted: true, reason: "a loan of this agent or of an agent under the same control defaulted" };

  // ── held + matured: repaid on time, backed by someone else
  const secured = [];
  let usdgDays = 0, bonusDays = 0, matured = 0, backedRepaid = 0, late = 0, firstBacked = 0, lastBacked = 0;
  const incomeIn = (income[id] || []).filter((p) => party(p.from) !== me);
  for (const l of loans) {
    if (l.status !== "repaid") continue;
    if (l.late) { late++; continue; }
    if (paidByVault(l, snap)) continue;
    const days = Math.min(l.repaidAt - l.at, l.term) / DAY;
    if (backedByOwnStock(l, snap) && days >= W.secured.minDays) secured.push(l);
    if (!backedBySomeoneElse(l, snap, party)) continue;
    usdgDays += l.principal * days;
    // repaid from x402 income: the share of the repayment covered by outside payments since the loan opened
    const paid = incomeIn.filter((p) => p.at >= l.at && p.at <= l.repaidAt).reduce((s, p) => s + Math.min(p.usdg, W.income.capPerPayer), 0);
    bonusDays += l.principal * days * Math.min(1, paid / Math.max(l.principal, 1e-9)) * W.held.incomeBonus;
    if (days >= W.matured.minDays) matured += W.matured.points * Math.min(1, l.principal / W.matured.full);
    backedRepaid++; firstBacked ||= l.at; lastBacked = l.repaidAt;
  }
  const held = Math.min(W.held.max, (usdgDays + bonusDays) / W.held.usdgDaysPerPoint);
  const maturedPts = Math.min(W.matured.max, matured);

  // ── secured: stock-backed loans, one at a time (of loans that ran side by side only one counts)
  let securedN = 0, until = 0;
  for (const l of secured.sort((a, b) => a.repaidAt - b.repaidAt)) if (l.at >= until) { securedN++; until = l.repaidAt; }
  const securedPts = Math.min(W.secured.max, securedN * W.secured.points);

  // ── backing now: others' money behind the line
  const s = ag && snap.sponsors[ag.sponsor];
  const othersNow = ag && ag.line > 0 && s && backedBySomeoneElse({ agent: Number(id), sponsor: ag.sponsor, owner: ag.owner, at: now }, snap, party) ? ag.line : 0;
  const backing = Math.min(W.backing.max, othersNow / W.backing.usdgPerPoint);

  // ── tenure: since the first loan of the current owner
  const mine = loans.filter((l) => !ag?.owner || !l.owner || lc(l.owner) === lc(ag.owner));
  const tenureDays = mine.length ? (now - mine[0].at) / DAY : 0;
  const tenure = Math.min(W.tenure.max, tenureDays / W.tenure.daysPerPoint);

  // ── recourse: loans of agents this one backs, repaid by this backer's own party (it covered their debt)
  let covered = 0;
  for (const l of Object.values(snap.loans)) if (l.sponsor === Number(id) && l.status === "repaid" && l.payer && party(l.payer) === me && party(l.agent) !== me) covered++;
  const recourse = Math.min(W.recourse.max, covered * W.recourse.points);

  // ── income: outside payers in the window, each capped and weighted by its own standing
  const since = now - W.income.windowDays * DAY, byPayer = new Map();
  for (const p of incomeIn) if (p.at >= since) byPayer.set(lc(p.from), (byPayer.get(lc(p.from)) || 0) + p.usdg);
  let incomeUsdg = 0, incomePts = 0, payers = 0;
  for (const [from, usdg] of byPayer) {
    if (usdg < W.income.minPayer) continue;
    payers++; incomeUsdg += usdg;
    const sc = payerScore(from); const w = sc == null ? W.income.unknownWeight : Math.max(W.income.unknownWeight, Math.min(1, sc / 500));
    incomePts += Math.min(usdg, W.income.capPerPayer) * w;
  }
  incomePts = Math.min(W.income.max, incomePts + Math.min(W.income.perPayerMax, payers * W.income.perPayer));

  // ── penalties
  const backedDefaults = snap.sponsors[id]?.defaultsBacked || 0;
  const pen = late * W.penalty.late + backedDefaults * W.penalty.backedDefault;
  if (late) out.penalties.push({ key: "late", points: -late * W.penalty.late, why: `${late} repayment${late > 1 ? "s" : ""} after the due time` });
  if (backedDefaults) out.penalties.push({ key: "backedDefault", points: -backedDefaults * W.penalty.backedDefault, why: `${backedDefaults} agent${backedDefaults > 1 ? "s" : ""} it backed defaulted` });

  const comp = (key, points, max, why) => out.components.push({ key, points: round(points), max, why });
  comp("held", held, W.held.max, `${round(usdgDays)} USDG-days of other people's money, repaid on time`);
  comp("matured", maturedPts, W.matured.max, `loans held ${W.matured.minDays}+ days and repaid on time`);
  comp("backing", backing, W.backing.max, `${round(othersNow)} USDG of someone else's money behind the line now`);
  comp("tenure", tenure, W.tenure.max, `${Math.floor(tenureDays)} days since its first loan under this owner`);
  comp("recourse", recourse, W.recourse.max, `${covered} debt${covered === 1 ? "" : "s"} of agents it backs, paid by itself`);
  comp("income", incomePts, W.income.max, `${payers} outside payer${payers === 1 ? "" : "s"} in ${W.income.windowDays} days (x402)`);
  comp("secured", securedPts, W.secured.max, `${securedN} loan${securedN === 1 ? "" : "s"} on its own stock tokens, held ${W.secured.minDays}+ days and repaid on time`);

  const record = held + maturedPts + backing + tenure + recourse - pen;
  out.score = Math.max(0, Math.min(W.max, Math.round(record + incomePts + securedPts)));
  const recordScore = Math.max(0, Math.round(record));
  const spanDays = firstBacked ? (lastBacked - firstBacked) / DAY : 0;
  const daysSinceFirst = firstBacked ? (now - firstBacked) / DAY : 0;
  Object.assign(out.details, { usdgDays: round(usdgDays), backedRepaid, late, spanDays: round(spanDays), daysSinceFirst: round(daysSinceFirst), recordScore, incomeUsdg: round(incomeUsdg), payers, securedRepaid: securedN });

  // ── floor (rung) and what the next one needs
  const F = W.floors;
  const ok = {
    1: backedRepaid >= F[1].backedRepaid,
    2: backedRepaid >= F[2].backedRepaid && spanDays >= F[2].spanDays && late === F[2].late,
    3: recordScore >= F[3].recordScore && daysSinceFirst >= F[3].daysSinceFirst,
    4: incomePts >= F[4].incomePoints && payers >= F[4].payers,
  };
  let rung = 0; for (let r = 1; r <= 4 && ok[r]; r++) rung = r;
  out.rung = rung; out.floor = F[rung].name;
  if (rung < 4) {
    const n = rung + 1, need = (key, have, want) => ({ key, have: round(have), need: want, met: key === "late" ? have <= want : have >= want });
    const needs = n === 1 ? [need("backedRepaid", backedRepaid, 1)]
      : n === 2 ? [need("backedRepaid", backedRepaid, 3), need("spanDays", spanDays, 14), need("late", late, 0)]
      : n === 3 ? [need("recordScore", recordScore, 300), need("daysSinceFirst", daysSinceFirst, 30)]
      : [need("incomePoints", incomePts, 50), need("payers", payers, 3)];
    out.next = { rung: n, floor: F[n].name, needs, blocked: n === 2 && late > 0 ? "late" : null };
  }
  return out;
}
