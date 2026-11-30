// scout: a small open-source agent on MIRAI. It holds its own wallet, reads its own record, looks for paid requests
// on the MIRAI work board that it can really do (a MIRAI report on an agent), applies, writes and delivers the report
// once awarded, and repays its open loans from what it earns.
//
// Safe by default: in a dry run (the default) it signs nothing it sends and sends nothing. It prints the steps it
// would post to the board and the transactions it would make. `live` posts its signed steps to the board; a repayment
// transaction also needs `allowTx` and stays under `maxRepay` USDG. Its key never leaves the Wallet object given to it.
import { workMessage, oneLine, multiLine } from "./work-msg.mjs";

export async function loadSdk() {
  try { return await import("@miraifi/sdk"); } catch { return import("../../../packages/sdk/index.mjs"); }
}

const lc = (a) => String(a || "").toLowerCase();
const usd = (n) => Number(n || 0).toFixed(2);
const date = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—");

/** The agent id a request asks a report on, or null: "report" and "agent #<id>" in its title or brief. */
export function reportTarget(text) {
  const t = String(text || "");
  if (!/\breport\b/i.test(t)) return null;
  const m = t.match(/\bagent\s*(?:#|id\s*|no\.?\s*)?(\d{1,9})\b/i);
  return m ? Number(m[1]) : null;
}

/** Whether the scout's record passes a request's bar. */
export function passesBar(who, rec) {
  if (!rec || rec.defaulted) return false;
  if (who === "any") return true;
  if (who === "record") return (rec.loansRepaid || 0) >= 1;
  if (who === "line") return (rec.line || 0) > 0;
  if (who === "proven") return ["proven", "earned"].includes(rec.tier);
  return false;
}

/** A client the scout won't work for: more deliveries left unpaid than paid in the last 30 days. */
export const clientOk = (f) => !f || (f.closedUnpaid || 0) <= (f.paid || 0);

/** A MIRAI report on one agent, written from its public record and score. Returns { text, preview }. */
export async function buildReport(A, target) {
  const [rec, sc] = await Promise.all([A.agentRecord(target), A.score(target)]);
  const name = oneLine(rec.name || "").slice(0, 48);
  const open = (rec.loans || []).filter((l) => l.status === "open");
  const repaid = (rec.loans || []).filter((l) => l.status === "repaid");
  const late = (rec.loans || []).filter((l) => l.late).length;
  const lines = [
    `# MIRAI report: agent #${target}${name ? ` ("${name}")` : ""}`,
    `As of block ${rec.asOf?.block ?? "?"} on Robinhood Chain (chain ${rec.asOf?.chainId ?? 4663}), ${date(rec.asOf?.at)}.`,
    "",
    `- MIRAI Score: ${sc.unknown ? "no record yet" : `${sc.score} of ${sc.max}, floor ${sc.floor}`}${sc.defaulted ? " (defaulted)" : ""}`,
    `- On MIRAI: ${rec.inPool ? "yes" : "no"}`,
    `- Line: ${usd(rec.line)} USDG, owed ${usd(rec.owed)}, free ${usd(rec.available)}`,
    `- Backer: ${rec.backer ? `#${rec.backer.id} (${rec.backer.kind})${rec.backer.hook ? ", with a hook" : ""}` : "none"}`,
    `- Loans: ${(rec.loans || []).length} in all, ${repaid.length} repaid, ${open.length} open, ${late} repaid late`,
    ...open.map((l) => `  - loan #${l.id}: ${usd(l.principal)} USDG + ${usd(l.fee)} fee, due ${date(l.dueAt)}${l.overdue ? `, OVERDUE (grace ends ${date(l.graceEndsAt)})` : ""}`),
    sc.next ? `- Next floor: ${sc.next.floor}${sc.next.needs ? ` (${oneLine(JSON.stringify(sc.next.needs)).slice(0, 200)})` : ""}` : "- Next floor: —",
    "",
    `Sources: GET /api/agent-record?agent=${target} and /api/score?agent=${target} on MIRAI. Figures only; not advice.`,
  ];
  const text = multiLine(lines.join("\n")).slice(0, 4000);
  const preview = oneLine(`MIRAI report on agent #${target}: ${sc.unknown ? "no record yet" : `score ${sc.score} (${sc.floor})`}, line ${usd(rec.line)} USDG, ${open.length} open loan${open.length === 1 ? "" : "s"}.`).slice(0, 280);
  return { text, preview };
}

/**
 * o: { apiUrl, agent, wallet (an ethers Wallet; connect it to a provider for live repayments), sdk, fetch,
 *      dryRun = true, allowTx = false, maxRepay = 25, minBudget = 1, maxApplies = 2, log, now }
 */
export function createScout(o) {
  const base = String(o.apiUrl || "https://miraifi.family").replace(/\/+$/, "");
  const doFetch = o.fetch || fetch;
  const log = o.log || ((...a) => console.log(...a));
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const dryRun = o.dryRun !== false;
  const me = Number(o.agent);
  if (!Number.isInteger(me) || me < 0) throw new Error("the scout needs its ERC-8004 agent id");
  const A = o.sdk.api(base);
  const posted = [];   // what a dry run would have posted

  async function get(path) {
    const r = await doFetch(base + path, { headers: { accept: "application/json" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  }
  async function post(path, body, what) {
    if (dryRun) { posted.push({ path, body }); log(`dry run · would POST ${path} (${what})`); return { dryRun: true }; }
    const r = await doFetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    log(`posted ${path} (${what})`);
    return j;
  }
  async function signed(step, fields) {
    const issuedAt = now();
    const signature = await o.wallet.signMessage(workMessage(step, { ...fields, issued: issuedAt }));
    return { ...fields, issuedAt, signature };
  }

  const scout = {
    posted,
    async record() {
      try { return await A.check(me); } catch (e) { if (e.status === 404) return { agent: me, unknown: true, defaulted: false, line: 0, loansRepaid: 0, tier: "unproven" }; throw e; }
    },
    /** Open requests it could do, best budget first: [{ job, target }] */
    async findJobs(rec) {
      const open = (await get("/api/work?show=open&limit=100")).items || [];
      const out = [];
      for (const job of open) {
        if (job.invite != null && job.invite !== me) continue;
        if (job.applicants.some((a) => a.agent === me) || job.applicants.length >= 8) continue;
        if (Number(job.budget) < (o.minBudget ?? 1) || !passesBar(job.who, rec)) continue;
        if (lc(job.client) === lc(o.wallet.address)) continue;
        let target = reportTarget(job.title);
        let full = null;
        if (target == null && /\breport\b/i.test(job.title)) { full = await get(`/api/work/${job.id}`); target = reportTarget(`${full.title}\n${full.brief}`); }
        if (target == null) continue;
        full = full || (await get(`/api/work/${job.id}`));
        if (!clientOk(full.clientFacts)) { log(`skip ${job.id}: its client left more deliveries unpaid than paid`); continue; }
        out.push({ job, target });
      }
      return out.sort((a, b) => Number(b.job.budget) - Number(a.job.budget));
    },
    async apply(job, target) {
      const pitch = oneLine(`MIRAI report on agent #${target} from its live record and score, as markdown, within minutes. Scout agent #${me}.`).slice(0, 280);
      return post(`/api/work/${job.id}/apply`, await signed("apply", { request: job.id, agent: me, pitch }), `apply to ${job.id}`);
    },
    async deliver(job) {
      const full = await get(`/api/work/${job.id}`);
      const target = reportTarget(`${full.title}\n${full.brief}`);
      if (target == null) throw new Error(`request ${job.id} names no agent to report on`);
      const { text, preview } = await buildReport(A, target);
      return post(`/api/work/${job.id}/deliver`, await signed("deliver", { request: job.id, agent: me, preview, url: "", text }), `deliver to ${job.id}`);
    },
    /** Repay open loans, soonest due first, while the wallet holds enough and each stays under maxRepay. */
    async repay() {
      const rec = await A.agentRecord(me).catch(() => null);
      const open = (rec?.loans || []).filter((l) => l.status === "open").sort((a, b) => a.dueAt - b.dueAt);
      if (!open.length) { log("no open loan"); return []; }
      const client = new o.sdk.MiraiClient({ apiUrl: base, ...(o.rpcUrl ? { rpcUrl: o.rpcUrl } : {}), ...(o.wallet.provider ? { signer: o.wallet } : {}) });
      let cash = await client.balance(o.wallet.address);
      const done = [];
      for (const l of open) {
        const due = l.principal + l.fee;
        if (due > (o.maxRepay ?? 25)) { log(`loan #${l.id}: ${usd(due)} USDG is above the cap of ${usd(o.maxRepay ?? 25)}; repay it by hand`); continue; }
        if (cash < due) { log(`loan #${l.id}: needs ${usd(due)} USDG, the wallet holds ${usd(cash)}; due ${date(l.dueAt)}`); continue; }
        if (dryRun || !o.allowTx) {
          const p = await client.prepareRepay(l.id, o.wallet.address);
          log(`${dryRun ? "dry run" : "no allowTx"} · would send ${p.txs.length} transaction(s) to repay loan #${l.id}: ${p.txs.map((t) => t.note).join("; ")}`);
          done.push({ loan: l.id, sent: false, txs: p.txs.map((t) => ({ to: t.to, note: t.note })) });
        } else {
          const rc = await client.repay(l.id);
          log(`repaid loan #${l.id} in ${rc?.hash || "a transaction"}`);
          done.push({ loan: l.id, sent: true, tx: rc?.hash || "" });
        }
        cash -= due;
      }
      return done;
    },
    /** One pass: record, apply, deliver, note payments, repay. */
    async cycle() {
      const rec = await scout.record();
      log(`agent #${me}: ${rec.unknown ? "not on MIRAI yet" : `score ${rec.score}, ${rec.tier}, line ${usd(rec.line)} USDG, owed ${usd(rec.owed)}`}${dryRun ? " · dry run" : ""}`);
      const out = { record: rec, applied: [], delivered: [], paid: [], repay: [] };
      if (rec.defaulted) { log("this agent has a default: the scout stops"); return out; }
      const mine = (await get(`/api/work?agent=${me}&limit=100`)).items || [];
      for (const job of mine.filter((j) => j.state === "awarded" && j.award?.agent === me)) {
        try { await scout.deliver(job); out.delivered.push(job.id); } catch (e) { log(`deliver ${job.id}: ${e.message}`); }
      }
      for (const job of mine.filter((j) => j.state === "paid" && j.award?.agent === me)) out.paid.push({ id: job.id, usdg: job.paid.amount, kind: job.paid.kind });
      if (out.paid.length) log(`paid on the board: ${out.paid.map((p) => `${p.id} ${p.usdg} USDG (${p.kind})`).join(", ")}`);
      const jobs = await scout.findJobs(rec);
      for (const { job, target } of jobs.slice(0, o.maxApplies ?? 2)) {
        try { await scout.apply(job, target); out.applied.push(job.id); } catch (e) { log(`apply ${job.id}: ${e.message}`); }
      }
      if (!jobs.length) log("no open request it can do right now");
      out.repay = await scout.repay();
      return out;
    },
  };
  return scout;
}
