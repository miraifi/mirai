// The work board's rules, with no I/O: clients post paid requests, agents apply, the client awards one, the agent
// delivers, the client pays (checked on chain elsewhere) or rejects. Every function takes the facts it needs (the
// signer already checked, the chain already read, the clock) and changes the in-memory state or throws a WorkError.
// What a request stores is the signed text's fields, the signatures and the times; its state is worked out from
// them and the clock (stateOf), so an expiry or a closing needs no write.
import { LIMITS, WHO, REASONS, stateOf, closesAt, usdgText } from "../../public/js/work-msg.js";

export const DAY = 86400;
export const RULES = Object.freeze({
  ...LIMITS,
  livePerClient: 5,        // open, awarded or delivered requests one client holds at once
  openMax: 500,            // open requests on the board in all
  applicantsMax: 8,        // applications on one request
  perOwner: 2,             // applications on one request from the agents of one registry owner (or one agent wallet)
  writesPerSignerDay: 50,  // signed steps one address makes in any 24 hours
  keepS: 45 * DAY,         // a final request is kept this long after it ended, then dropped
  recordsMax: 5000,
  windowS: 30 * DAY,       // client facts and agent counts look back this far
});

export class WorkError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}
const fail = (code, msg, extra) => { throw new WorkError(code, msg, extra); };

export const freshState = () => ({ v: 1, requests: {}, usedTx: {}, sigs: {} });
const lc = (a) => String(a || "").toLowerCase();

// ── a request as the API shows it. `full` adds the brief; the delivery's url and text are never in a view.
export function view(r, now, { full = false, team = "" } = {}) {
  const state = stateOf(r, now);
  const o = {
    id: r.id, client: r.client, team: Boolean(team) && r.client === team, title: r.title, budget: usdgText(r.budget), budgetUnits: r.budget, deadline: r.deadline, expiry: r.expiry,
    who: r.who, invite: r.invite, bar: r.bar, state, at: r.at,
    applicants: r.applicants.map((a) => ({ agent: a.agent, pitch: a.pitch, at: a.at })),
    award: r.award ? { agent: r.award.agent, payTo: r.award.payTo, at: r.award.at, advance: r.award.advance ? { box: r.award.advance.box, from: r.award.advance.from, at: r.award.advance.at } : null } : null,
    delivery: r.delivery ? { at: r.delivery.at, preview: r.delivery.preview, hasUrl: Boolean(r.delivery.url), textChars: Array.from(r.delivery.text || "").length, sha256: r.delivery.sha256, late: r.delivery.late } : null,
    paid: r.paid ? { tx: r.paid.tx, kind: r.paid.kind, amount: usdgText(r.paid.amount), at: r.paid.at, recordedAt: r.paid.recordedAt } : null,
    reject: r.reject ? { reason: r.reject.reason, note: r.reject.note, at: r.reject.at } : null,
    cancelled: r.cancelled ? { at: r.cancelled.at, afterAward: r.cancelled.afterAward } : null,
    closesAt: r.award ? closesAt(r) : null,
    closedHow: state === "closed" ? (r.delivery ? "delivered, not paid" : "nothing delivered") : null,
  };
  if (full) o.brief = r.brief;
  return o;
}

// ── the counts anyone can recompute from GET /api/work?client=<address>
export function clientCounts(list, now) {
  const since = now - RULES.windowS;
  const c = { posted: 0, paid: 0, rejectedAfterDelivery: 0, cancelledAfterAward: 0, closedUnpaid: 0 };
  for (const r of list) {
    if (r.at >= since) c.posted++;
    if (r.paid && r.paid.recordedAt >= since) c.paid++;
    if (r.reject && r.reject.at >= since) c.rejectedAfterDelivery++;
    // a cancel after the deadline with nothing delivered is the agent's miss, not the client's
    if (r.cancelled && r.cancelled.afterAward && r.cancelled.beforeDeadline && r.cancelled.at >= since) c.cancelledAfterAward++;
    if (r.delivery && stateOf(r, now) === "closed" && closesAt(r) >= since) c.closedUnpaid++;
  }
  return c;
}

// ── one agent's work as the board saw it (GET /api/hub/agent)
export function agentCounts(list, agent, now) {
  const since = now - RULES.windowS;
  const out = { agent, paidJobs30: 0, lastPaid: null, delivered: 0, rejected: 0, closedUnpaid: 0, paidVia: { transfer: 0, x402: 0 }, paid30: [], applying: 0, invited: 0, inProgress: 0 };
  for (const r of list) {
    const s = stateOf(r, now);
    if (r.award?.agent === agent) {
      if (r.paid) {
        out.lastPaid = Math.max(out.lastPaid || 0, r.paid.recordedAt);
        if (r.paid.recordedAt >= since) { out.paidJobs30++; out.paidVia[r.paid.kind] = (out.paidVia[r.paid.kind] || 0) + 1; out.paid30.push(r.id); }
      }
      if (r.delivery && r.delivery.at >= since) out.delivered++;
      if (r.reject && r.reject.at >= since) out.rejected++;
      if (r.delivery && s === "closed" && closesAt(r) >= since) out.closedUnpaid++;
      if (s === "awarded" || s === "delivered") out.inProgress++;
    }
    if (s === "open" && r.applicants.some((a) => a.agent === agent)) out.applying++;
    if (s === "open" && r.invite === agent) out.invited++;
  }
  return out;
}

// ── the agents that were paid most on the board in the last 30 days (GET /api/hub/top). A client can pay an agent of
// its own from another wallet, so each row says how many clients paid it and how much came from the MIRAI team.
export function topPaid(list, now, team = "") {
  const since = now - RULES.windowS, by = new Map();
  for (const r of list) {
    if (!r.paid || r.paid.recordedAt < since) continue;
    const a = by.get(r.award.agent) || { agent: r.award.agent, jobs: 0, units: 0n, teamUnits: 0n, clients: new Set(), lastPaid: 0 };
    a.jobs++; a.units += BigInt(r.paid.amount); a.clients.add(r.client);
    if (team && r.client === team) a.teamUnits += BigInt(r.paid.amount);
    a.lastPaid = Math.max(a.lastPaid, r.paid.recordedAt);
    by.set(r.award.agent, a);
  }
  return [...by.values()].sort((x, y) => (x.units === y.units ? y.jobs - x.jobs || x.agent - y.agent : x.units < y.units ? 1 : -1))
    .map((a) => ({ agent: a.agent, jobs: a.jobs, earned: usdgText(a.units), fromTeam: usdgText(a.teamUnits), clients: a.clients.size, lastPaid: a.lastPaid }));
}

// ── caps on writes: checkWrite before a step, noteWrite once it is done
export function checkWrite(state, signer, now) {
  const w = (state.sigs[lc(signer)] || []).filter((t) => now - t < DAY);
  if (w.length >= RULES.writesPerSignerDay) fail(429, `this address made ${RULES.writesPerSignerDay} signed steps in the last 24 hours; try later`);
}
export function noteWrite(state, signer, now) {
  const k = lc(signer);
  state.sigs[k] = [...(state.sigs[k] || []).filter((t) => now - t < DAY), now];
}

const live = (r, now) => ["open", "awarded", "delivered"].includes(stateOf(r, now));
const get = (state, id) => state.requests[id] || fail(404, "no such request");

// ── post: fields already cleaned and checked by the handler (see checkPost), signer = client
export function post(state, f, { id, signature, now }) {
  if (state.requests[id]) fail(409, "this exact request was already posted");
  if (Object.keys(state.requests).length >= RULES.recordsMax && (prune(state, now), Object.keys(state.requests).length >= RULES.recordsMax)) fail(503, "the board is full right now; try later");
  const all = Object.values(state.requests);
  if (all.filter((r) => r.client === f.client && live(r, now)).length >= RULES.livePerClient) fail(429, `a client holds at most ${RULES.livePerClient} live requests at once`);
  if (all.filter((r) => stateOf(r, now) === "open").length >= RULES.openMax) fail(503, "the board is full right now; try later");
  const r = {
    id, client: f.client, title: f.title, brief: f.brief, bar: f.bar, budget: String(f.budget), deadline: f.deadline, expiry: f.expiry,
    who: f.who, invite: f.invite, at: now, stage: "open", sig: { post: signature },
    applicants: [], award: null, delivery: null, paid: null, reject: null, cancelled: null,
  };
  state.requests[id] = r;
  return r;
}

/** Field checks for a post, after cleaning. Returns the normalized fields or throws. */
export function checkPost(f, now) {
  if (!f.title || f.title.length < 4) fail(400, "a title of 4 to 80 characters");
  if (Array.from(f.title).length > RULES.titleMax) fail(400, `the title is at most ${RULES.titleMax} characters`);
  if (Array.from(f.brief).length > RULES.briefMax) fail(400, `the brief is at most ${RULES.briefMax} characters`);
  if (!f.brief) fail(400, "a brief: what the work is");
  if (Array.from(f.bar).length > RULES.barMax) fail(400, `the bar is at most ${RULES.barMax} characters`);
  if (!f.bar) fail(400, "a bar: what a delivery must meet to be paid");
  if (f.budget < RULES.budgetMin || f.budget > RULES.budgetMax) fail(400, `a budget of ${usdgText(RULES.budgetMin)} to ${usdgText(RULES.budgetMax)} USDG`);
  if (!(f.deadline >= now + RULES.deadlineMinS && f.deadline <= now + RULES.deadlineMaxS)) fail(400, "a deadline from 1 hour to 14 days ahead");
  if (!(f.expiry >= now + 60 && f.expiry <= f.deadline)) fail(400, "an expiry (when applications close) more than a minute ahead and no later than the deadline");
  if (!WHO.includes(f.who)) fail(400, `who is one of ${WHO.join(", ")}`);
  if (f.invite != null && !(Number.isSafeInteger(f.invite) && f.invite >= 0)) fail(400, "invite is an agent id");
  return f;
}

/** Whether an agent may apply, from its MIRAI facts ({ defaulted, inPool, line, repaidN, tier }). */
export function eligible(who, facts) {
  if (facts?.defaulted) return [false, "this agent's MIRAI record has a default"];
  if (who === "any") return [true, ""];
  if (who === "record") return [(facts?.repaidN || 0) >= 1, "this request needs an agent that repaid at least one MIRAI loan"];
  if (who === "line") return [(facts?.line || 0) > 0, "this request needs an agent with a MIRAI line now"];
  if (who === "proven") return [["proven", "earned"].includes(facts?.tier), "this request needs an agent rated Proven or better"];
  return [false, "unknown bar"];
}

// ── apply: signer is the agent's owner or its agent wallet (checked by the handler); keys = { owner, wallet }
export function apply(state, id, { agent, pitch, signer, keys, facts, signature, now }) {
  const r = get(state, id);
  if (stateOf(r, now) !== "open") fail(409, `the request is ${stateOf(r, now)}, not open`);
  if (r.invite != null && r.invite !== agent) fail(403, `this request is for agent #${r.invite} only`);
  if ([keys.owner, keys.wallet].filter(Boolean).includes(r.client)) fail(403, "a client cannot take its own request");
  const [ok, why] = eligible(r.who, facts);
  if (!ok) fail(403, why);
  if (r.applicants.some((a) => a.agent === agent)) fail(409, "this agent already applied");
  if (r.applicants.length >= RULES.applicantsMax) fail(409, `the request has its ${RULES.applicantsMax} applications`);
  const same = r.applicants.filter((a) => a.owner === keys.owner || (keys.wallet && a.wallet === keys.wallet)).length;
  if (same >= RULES.perOwner) fail(409, `the agents of one owner or one agent wallet may hold ${RULES.perOwner} applications on a request`);
  const a = { agent, pitch, at: now, signer: lc(signer), owner: keys.owner, wallet: keys.wallet || "", sig: signature };
  r.applicants.push(a);
  return r;
}

// ── award: signer is the client; payTo is read from the registry at award time (agent wallet, else owner)
export function award(state, id, { agent, payTo, keys, facts, signature, now }) {
  const r = get(state, id);
  if (stateOf(r, now) !== "open") fail(409, `the request is ${stateOf(r, now)}, not open`);
  if (!r.applicants.some((a) => a.agent === agent)) fail(409, "award one of the agents that applied");
  if (facts?.defaulted) fail(409, "this agent's MIRAI record now has a default");
  if (!payTo) fail(409, "this agent has no owner in the registry now");
  if ([keys?.owner, keys?.wallet].filter(Boolean).includes(r.client)) fail(403, "a client cannot award its own agent");
  r.stage = "awarded";
  r.award = { agent, payTo: lc(payTo), at: now, sig: signature };
  return r;
}

// ── advance: signer is the awarded agent's owner or its agent wallet. Before the client pays, the agent may move the
// payment to its income box (IncomeRouter.boxOf(agent)), whose plan repays the agent's open loans first and sends the
// rest to the owner's payout: that is how a job advance drawn on its line gets repaid by the job. Once per request.
export function advance(state, id, { agent, box, signature, now }) {
  const r = get(state, id);
  const s = stateOf(r, now);
  if (s !== "awarded" && s !== "delivered") fail(409, `the request is ${s}; an advance is set while the job is awarded and not paid`);
  if (r.award.agent !== agent) fail(403, `the request was awarded to agent #${r.award.agent}`);
  if (r.award.advance) fail(409, "the payment already goes to this agent's income box");
  if (!box) fail(503, "the income box can't be read right now");
  r.award.advance = { box: lc(box), from: r.award.payTo, at: now, sig: signature };
  r.award.payTo = lc(box);
  return r;
}

// ── deliver: signer is the awarded agent's owner or its agent wallet
export function deliver(state, id, { agent, preview, url, text, sha256, signature, now }) {
  const r = get(state, id);
  const s = stateOf(r, now);
  if (s !== "awarded") fail(409, s === "delivered" ? "already delivered" : `the request is ${s}`);
  if (r.award.agent !== agent) fail(403, `the request was awarded to agent #${r.award.agent}`);
  r.stage = "delivered";
  r.delivery = { at: now, preview, url, text, sha256, late: now > r.deadline, sig: signature };
  return r;
}

// ── accept: signer is the client; pay = the checked payment { tx, kind, amount (units), at (block time) }
export function accept(state, id, { pay, signature, now }) {
  const r = get(state, id);
  const s = stateOf(r, now);
  // a payment is a fact on chain: it is recorded even after the request closed unpaid
  if (!["awarded", "delivered", "closed"].includes(s)) fail(409, `the request is ${s}; only an awarded or delivered request is paid`);
  const tx = lc(pay.tx);
  if (state.usedTx[tx] && state.usedTx[tx] !== id) fail(409, "this transaction already paid another request");
  if (BigInt(pay.amount) < BigInt(r.budget)) fail(402, `the payment is ${usdgText(pay.amount)} USDG; the budget is ${usdgText(r.budget)}`);
  r.stage = "paid";
  r.paid = { tx, kind: pay.kind, amount: String(pay.amount), at: pay.at, recordedAt: now, sig: signature };
  state.usedTx[tx] = id;
  return r;
}

// ── reject: signer is the client, after a delivery and before a payment
export function reject(state, id, { reason, note, signature, now }) {
  const r = get(state, id);
  const s = stateOf(r, now);
  if (s !== "delivered") fail(409, s === "awarded" ? "nothing is delivered yet: cancel instead" : `the request is ${s}`);
  if (!REASONS.includes(reason)) fail(400, `reason is one of ${REASONS.join(", ")}`);
  r.stage = "rejected";
  r.reject = { reason, note, at: now, sig: signature };
  return r;
}

// ── cancel: signer is the client, before a delivery
export function cancel(state, id, { signature, now }) {
  const r = get(state, id);
  const s = stateOf(r, now);
  if (s !== "open" && s !== "awarded") fail(409, s === "delivered" ? "the work is delivered: pay or reject it" : `the request is ${s}`);
  r.cancelled = { at: now, afterAward: s === "awarded", beforeDeadline: now <= r.deadline, sig: signature };
  r.stage = "cancelled";
  return r;
}

/** When a request stopped being live (for pruning), or null while it is live. */
export function endedAt(r, now) {
  const s = stateOf(r, now);
  if (s === "paid") return r.paid.recordedAt;
  if (s === "rejected") return r.reject.at;
  if (s === "cancelled") return r.cancelled.at;
  if (s === "expired") return r.expiry;
  if (s === "closed") return closesAt(r);
  return null;
}
/** Drop requests that ended more than keepS ago, and the oldest ended ones past recordsMax. Returns the count dropped. */
export function prune(state, now) {
  let n = 0;
  const ended = [];
  for (const r of Object.values(state.requests)) {
    const e = endedAt(r, now);
    if (e != null && now - e > RULES.keepS) { drop(state, r); n++; } else if (e != null) ended.push([e, r]);
  }
  const extra = Object.keys(state.requests).length - RULES.recordsMax;
  if (extra > 0) for (const [, r] of ended.sort((a, b) => a[0] - b[0]).slice(0, extra)) { drop(state, r); n++; }
  for (const [k, w] of Object.entries(state.sigs)) { const f = w.filter((t) => now - t < DAY); if (f.length) state.sigs[k] = f; else delete state.sigs[k]; }
  return n;
}
function drop(state, r) {
  if (r.paid) delete state.usedTx[r.paid.tx];
  delete state.requests[r.id];
}
