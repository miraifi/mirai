// Fee cashback: an agent outside the MIRAI team that repays a loan by its due date gets the whole loan fee back in USDG.
// The rules, as the owner set them:
//   - 100% of the fee the loan charged (Borrowed and Repaid both carry fee + premium), in USDG.
//   - Never the team's own agents (pool.mjs teamIds(), the same ids the board marks "MIRAI team").
//   - Repaid on or before its due time: a late repayment or a default gets nothing.
//   - The loan ran at least 1 day: repaid time minus borrow time >= 86,400 s.
//   - Weeks run Monday 00:00:00 UTC to Sunday 23:59:59 UTC, counted by repay time, from Monday 28 Dec 2026.
//   - Each week: at most 5 USDG per owner wallet (the agent's ERC-8004 owner when the loan was taken; one owner's agents
//     share it) and at most 20 USDG in all. Earlier repayments are paid first (repay time, then loan id); a row the cap
//     cuts gets what is left.
//   - The owner pays by hand every Monday for the week before; each payout's transaction is kept in data/cashback-paid.json.
// Pure: computeCashback reads only what it is given (the pool's public loan records, owners, the team's ids), so anyone
// holding /api/snapshot can recompute a week.

export const DAY = 86400, WEEK = 7 * DAY;
export const PROGRAM_START = Date.UTC(2026, 11, 28) / 1000;   // Monday 28 Dec 2026, 00:00 UTC
export const OWNER_CAP = 5, WEEK_CAP = 20, MIN_RUN = DAY;      // USDG, USDG, seconds
const U = 1e6;                                                 // USDG has 6 decimals: every sum is kept in whole units of 1e-6
const micro = (v) => Math.round(Number(v || 0) * U);
const usdg = (m) => m / U;
const ADDR = /^0x[0-9a-fA-F]{40}$/, ZERO = /^0x0{40}$/;

// Monday 00:00 UTC of the week holding unix time t (1 Jan 1970 was a Thursday)
export const weekStartOf = (t) => { const d = Math.floor(Number(t) / DAY); return (d - ((d + 3) % 7)) * DAY; };
export const ymd = (t) => new Date(t * 1000).toISOString().slice(0, 10);
export const lastFullWeek = (now) => weekStartOf(now) - WEEK;
// "2026-12-28" or unix seconds → the Monday that starts that week
export function parseWeek(w) {
  if (typeof w === "number") { if (!Number.isFinite(w)) throw new Error("week must be YYYY-MM-DD"); return weekStartOf(w); }
  const s = String(w ?? "").trim(), m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error("week must be YYYY-MM-DD");
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000;
  if (ymd(t) !== s) throw new Error("no such date: " + s);
  return weekStartOf(t);
}

// agents: { [id]: { owner, team } }, a Map of the same, or a list of { id, owner, team }
function lookup(agents) {
  if (agents instanceof Map) return (id) => agents.get(id) || agents.get(String(id)) || null;
  if (Array.isArray(agents)) { const m = new Map(agents.map((a) => [Number(a.id), a])); return (id) => m.get(id) || null; }
  const o = agents || {};
  return (id) => o[id] || null;
}

export function computeCashback({ loans, agents, team = [], weekStart, now = Infinity } = {}) {
  const from = parseWeek(weekStart), to = from + WEEK - 1;
  const teamSet = new Set([...(team || [])].map(Number)), agent = lookup(agents);
  const isTeam = (id) => teamSet.has(id) || agent(id)?.team === true;
  const skipped = [], cand = [];
  for (const l of Array.isArray(loans) ? loans : Object.values(loans || {})) {
    const loanId = Number(l.id), agentId = Number(l.agent);
    const repaid = l.status === "repaid" && Number(l.repaidAt) > 0, defaulted = l.status === "defaulted";
    const t = repaid ? Number(l.repaidAt) : defaulted ? Number(l.defaultedAt || 0) : 0;
    if (!t || t < from || t > to) continue;   // open, or settled in another week
    const skip = (reason) => skipped.push({ loanId, agentId, reason });
    if (isTeam(agentId)) { skip("team"); continue; }
    if (t < PROGRAM_START) { skip("before-start"); continue; }
    if (defaulted) { skip("default"); continue; }
    // a missing due time or borrow time never counts as on time or long enough
    if (l.late || !(t <= Number(l.dueAt))) { skip("late"); continue; }
    if (!(t - Number(l.at) >= MIN_RUN)) { skip("under-1-day"); continue; }
    const owner = String(l.owner || agent(agentId)?.owner || "");
    if (!ADDR.test(owner) || ZERO.test(owner)) { skip("no-owner"); continue; }
    const feeM = micro(l.fee);
    if (feeM <= 0) { skip("no-fee"); continue; }
    cand.push({ agentId, owner, loanId, feeM, borrowedAt: Number(l.at), repaidAt: t, repayTx: l.repayTx || "" });
  }
  // first repaid, first paid
  cand.sort((a, b) => a.repaidAt - b.repaidAt || a.loanId - b.loanId);
  const used = new Map(), rows = [];
  let totalM = 0;
  for (const c of cand) {
    const key = c.owner.toLowerCase(), u = used.get(key) || { owner: c.owner, m: 0 };
    const ownerRoom = OWNER_CAP * U - u.m, weekRoom = WEEK_CAP * U - totalM, room = Math.min(ownerRoom, weekRoom);
    if (room <= 0) { skipped.push({ loanId: c.loanId, agentId: c.agentId, reason: ownerRoom <= 0 ? "owner-cap" : "week-cap" }); continue; }
    const pay = Math.min(c.feeM, room);
    u.m += pay; used.set(key, u); totalM += pay;
    rows.push({ agentId: c.agentId, owner: c.owner, loanId: c.loanId, fee: usdg(c.feeM), cashback: usdg(pay), borrowedAt: c.borrowedAt, repaidAt: c.repaidAt, repayTx: c.repayTx, capped: pay < c.feeM ? (ownerRoom <= weekRoom ? "owner" : "week") : "" });
  }
  const perOwner = {};
  for (const u of used.values()) perOwner[u.owner] = usdg(u.m);
  return { weekStart: ymd(from), weekEnd: ymd(to), from, to, started: from >= PROGRAM_START, final: now > to, caps: { owner: OWNER_CAP, week: WEEK_CAP, minRun: MIN_RUN }, rows, total: usdg(totalM), perOwner, skipped };
}

// data/cashback-paid.json, kept by hand: [{ week: "2026-12-28", owner, amount, tx, paidAt }]. Entries that do not read
// as a payout are left out; paidAt may be unix seconds or an ISO time and comes back as unix seconds (0 when unknown).
export function cleanPaid(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const week = String(p.week || ""), owner = String(p.owner || ""), amount = micro(p.amount);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || !ADDR.test(owner) || !(amount > 0)) continue;
    let w; try { w = ymd(parseWeek(week)); } catch { continue; }
    const tx = /^0x[0-9a-fA-F]{64}$/.test(String(p.tx || "")) ? String(p.tx) : "";
    const at = typeof p.paidAt === "number" ? p.paidAt : Date.parse(String(p.paidAt || "")) / 1000;
    out.push({ week: w, owner, amount: usdg(amount), tx, paidAt: Number.isFinite(at) && at > 0 ? Math.floor(at) : 0 });
  }
  return out.sort((a, b) => b.week.localeCompare(a.week) || b.paidAt - a.paidAt);
}
