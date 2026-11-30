// What each job reads and delivers. Everything comes from MIRAI's public API (no key) and, for an address, one
// public eth_call to the pool's ownerDefaults. Pure functions over an injected fetch, so they run in tests and in
// the dry run exactly as in the provider.
import { checkWords, scoreWords, usdg } from "./words.mjs";

export const CHAIN_ID = 4663;
export const DEFAULTS = Object.freeze({
  api: "https://miraifi.family",
  rpc: "https://rpc.mainnet.chain.robinhood.com",
  pool: "0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1",
});
const OWNER_DEFAULTS = "0x2176181c";   // ownerDefaults(address)
const NOTE = "A record shows how an agent repaid money someone else put at risk on MIRAI; it does not say whether its service is good.";

export class BadRequest extends Error {}

/** The buyer's requirement as an object: JSON text or an object; anything else is refused. */
export function parseRequirement(content) {
  if (content && typeof content === "object") return content;
  try {
    const v = JSON.parse(String(content ?? ""));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch { /* below */ }
  throw new BadRequest("the requirement must be a JSON object such as {\"agentId\": 25754}");
}

/** The subject a job is about, checked: { agentId } or { address }. */
export function subjectOf(offeringName, req) {
  const hasId = req.agentId !== undefined && req.agentId !== null && req.agentId !== "";
  const hasAddr = req.address !== undefined && req.address !== null && req.address !== "";
  const id = Number(req.agentId);
  if (hasId && (!Number.isSafeInteger(id) || id < 0)) throw new BadRequest("agentId must be a whole number (an ERC-8004 agent id)");
  if (hasAddr && !/^0x[0-9a-fA-F]{40}$/.test(String(req.address))) throw new BadRequest("address must be 0x followed by 40 hex characters");
  if (offeringName === "mirai_score_report") {
    if (!hasId) throw new BadRequest("mirai_score_report needs agentId");
    return { type: "agent", agentId: id };
  }
  if (hasId && hasAddr) throw new BadRequest("give agentId or address, not both");
  if (hasId) return { type: "agent", agentId: id };
  if (hasAddr) return { type: "address", address: String(req.address) };
  throw new BadRequest("give agentId (an ERC-8004 agent on Robinhood Chain) or address");
}

/** A reader of the public MIRAI API and the one public eth_call, over `fetchImpl`. */
export function reader({ api = DEFAULTS.api, rpc = DEFAULTS.rpc, pool = DEFAULTS.pool, fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  const base = String(api).replace(/\/+$/, "");
  const get = async (path) => {
    const r = await fetchImpl(base + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`MIRAI API answered HTTP ${r.status} for ${path}`);
    return j;
  };
  return {
    base,
    check: (id) => get(`/api/check?agent=${id}`),
    score: (id) => get(`/api/score?agent=${id}`),
    record: (id) => get(`/api/agent-record?agent=${id}`),
    owned: (addr) => get(`/api/owned?addr=${addr}`),
    ownerDefaults: async (addr) => {
      const data = OWNER_DEFAULTS + String(addr).slice(2).toLowerCase().padStart(64, "0");
      const r = await fetchImpl(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: pool, data }, "latest"] }), signal: AbortSignal.timeout(timeoutMs) });
      const j = await r.json();
      if (j.error || typeof j.result !== "string") throw new Error(j.error?.message || "no result");
      return Number(BigInt(j.result));
    },
  };
}

/** Whether the job can be done for this subject, before any price is asked: an unknown agent is declined. */
export async function precheck(rd, subject) {
  if (subject.type !== "agent") return null;
  const c = await rd.check(subject.agentId);
  return c ? null : `agent #${subject.agentId} has no ERC-8004 identity or MIRAI record on Robinhood Chain`;
}

const verdictOf = ({ defaulted, repaid }) => (defaulted ? "defaulted" : repaid > 0 ? "repaid" : "clean");

/** mirai_credit_check's deliverable. */
export async function creditCheck(rd, subject, now = Date.now()) {
  const at = Math.floor(now / 1000);
  if (subject.type === "agent") {
    const [c, r] = await Promise.all([rd.check(subject.agentId), rd.record(subject.agentId)]);
    if (!c) throw new BadRequest(`agent #${subject.agentId} has no ERC-8004 identity or MIRAI record on Robinhood Chain`);
    const overdue = (r?.loans || []).filter((l) => l.overdue).map((l) => ({ loanId: l.id, principal: l.principal, dueAt: l.dueAt, graceEndsAt: l.graceEndsAt }));
    const verdict = verdictOf({ defaulted: c.defaulted, repaid: c.loansRepaid });
    return {
      service: "mirai_credit_check", version: 1, subject, verdict,
      summary: checkWords(c, rd.base).split("\n").slice(0, 2).join(" ") + (overdue.length ? ` ${overdue.length} loan(s) overdue now.` : ""),
      details: { name: String(c.name || "").slice(0, 120), owner: c.owner, inPool: c.inPool, loansRepaid: c.loansRepaid, repaidUsdg: c.repaidUsdg, lateRepayments: c.late, defaulted: c.defaulted, line: c.line, owed: c.owed, overdue, onchainScore: c.score, tier: c.tier },
      page: `${rd.base}/agent/${subject.agentId}`,
      asOf: { chainId: CHAIN_ID, block: c.block ?? r?.asOf?.block ?? null, at },
      sources: [`${rd.base}/api/check?agent=${subject.agentId}`, `${rd.base}/api/agent-record?agent=${subject.agentId}`],
      note: NOTE,
    };
  }
  const [owned, marked] = await Promise.all([
    rd.owned(subject.address),
    rd.ownerDefaults(subject.address).then((n) => ({ ok: true, n }), (e) => ({ ok: false, error: String(e?.message || e).slice(0, 120) })),
  ]);
  const agents = (owned?.items || []).map((a) => ({ agentId: a.id, name: String(a.name || "").slice(0, 120), inPool: a.inPool, loansRepaid: a.repaidN ?? 0, repaidUsdg: a.repaid ?? 0, lateRepayments: a.late ?? 0, defaulted: Boolean(a.defaulted), owed: a.out ?? 0, tier: a.tier }));
  const repaid = agents.reduce((s, a) => s + a.loansRepaid, 0);
  const defaulted = agents.some((a) => a.defaulted) || (marked.ok && marked.n > 0);
  const verdict = verdictOf({ defaulted, repaid });
  const summary = verdict === "defaulted"
    ? `${subject.address} has a default on MIRAI${marked.ok && marked.n > 0 ? ` (the pool marks it as an owner in default: ${marked.n})` : ""}. A default is permanent.`
    : verdict === "repaid"
      ? `${subject.address} owns ${agents.length} MIRAI agent(s) that repaid ${repaid} loan(s) (${usdg(agents.reduce((s, a) => s + a.repaidUsdg, 0))} USDG) with no default.`
      : `${subject.address} has no MIRAI default and no repaid loan${agents.length ? ` (it owns ${agents.length} agent(s) with no repayment yet)` : " (it owns no agent known to MIRAI)"}.`;
  return {
    service: "mirai_credit_check", version: 1, subject, verdict, summary,
    details: { agents, ownerDefaults: marked.ok ? marked.n : null, ...(marked.ok ? {} : { ownerDefaultsUnread: marked.error }) },
    asOf: { chainId: CHAIN_ID, at },
    sources: [`${rd.base}/api/owned?addr=${subject.address}`, `eth_call ownerDefaults(${subject.address}) on ${DEFAULTS.pool}`],
    note: NOTE,
  };
}

/** mirai_score_report's deliverable. */
export async function scoreReport(rd, subject, now = Date.now()) {
  const id = subject.agentId;
  const [s, c, r] = await Promise.all([rd.score(id), rd.check(id), rd.record(id)]);
  if (!c || !s || s.unknown) throw new BadRequest(`agent #${id} has no ERC-8004 identity or MIRAI record on Robinhood Chain`);
  return {
    service: "mirai_score_report", version: 1, agentId: id,
    summary: scoreWords(s),
    score: s,
    check: { verdict: verdictOf({ defaulted: c.defaulted, repaid: c.loansRepaid }), loansRepaid: c.loansRepaid, repaidUsdg: c.repaidUsdg, lateRepayments: c.late, defaulted: c.defaulted, onchainScore: c.score, tier: c.tier },
    record: r ? { line: r.line, owed: r.owed, available: r.available, backer: r.backer ? { id: r.backer.id, kind: r.backer.kind, hook: r.backer.hook } : null, loans: (r.loans || []).map((l) => ({ id: l.id, principal: l.principal, fee: l.fee, termDays: l.termDays, takenAt: l.takenAt, dueAt: l.dueAt, status: l.status, repaidAt: l.repaidAt, late: l.late, ...(l.overdue ? { overdue: true, graceEndsAt: l.graceEndsAt } : {}) })) } : null,
    page: `${rd.base}/agent/${id}`, badge: `${rd.base}/api/badge/${id}.svg`, weights: `${rd.base}/api/score/weights`,
    asOf: { chainId: CHAIN_ID, block: r?.asOf?.block ?? c.block ?? null, at: Math.floor(now / 1000) },
    note: NOTE,
  };
}

/** The deliverable of an offering for a parsed requirement. */
export async function deliverableFor(rd, offeringName, req, now) {
  if (offeringName !== "mirai_credit_check" && offeringName !== "mirai_score_report") {
    throw new BadRequest(`MIRAI sells mirai_credit_check and mirai_score_report, not ${String(offeringName).slice(0, 60)}`);
  }
  const subject = subjectOf(offeringName, req);
  return offeringName === "mirai_credit_check" ? creditCheck(rd, subject, now) : scoreReport(rd, subject, now);
}
