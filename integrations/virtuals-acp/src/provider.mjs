// The provider's job loop over ACP SDK v2 sessions (@virtuals-protocol/acp-node-v2): a requirement arrives on an
// open job → check it and ask the job's fixed price (setBudget), or decline it (reject); the buyer funds it →
// read MIRAI and submit the JSON deliverable once. Nothing here holds a key: the SDK's agent signs.
import { parseRequirement, subjectOf, precheck, deliverableFor, BadRequest } from "./jobs.mjs";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const key = (session) => `${session.chainId}:${session.jobId}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Jobs priced and delivered, kept in memory and, with a state directory, in a small JSON file across restarts. */
export function ledgerAt(dir) {
  const file = dir ? join(dir, "acp-jobs.json") : null;
  let data = { priced: {}, delivered: {} };
  if (file) { try { data = { priced: {}, delivered: {}, ...JSON.parse(readFileSync(file, "utf8")) }; } catch { /* first run */ } }
  const save = () => {
    if (!file) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  return {
    priced: (k) => Boolean(data.priced[k]),
    delivered: (k) => Boolean(data.delivered[k]),
    markPriced: (k, v) => { data.priced[k] = v; save(); },
    markDelivered: (k, v) => { data.delivered[k] = v; save(); },
  };
}

/**
 * The entry handler for `agent.on("entry", handler)`.
 * deps: { offerings, rd (jobs.reader), AssetToken, chainIds, ledger, log, now, retries, retryMs, priceOf? }
 */
export function createProvider(deps) {
  const { offerings, rd, AssetToken, chainIds, ledger = ledgerAt(null), log = () => {}, now = () => Date.now(), retries = 3, retryMs = 15_000 } = deps;
  const priceOf = deps.priceOf || ((name) => offerings[name]?.priceUsd);
  const requirements = new Map();   // job key → { offering, req }
  const busy = new Set();

  const isProvider = (session) => Array.isArray(session.roles) && session.roles.includes("provider");
  async function jobOf(session) { return session.job || (await session.fetchJob()); }
  function requirementFrom(session) {
    const m = [...(session.entries || [])].reverse().find((e) => e.kind === "message" && e.contentType === "requirement");
    return m ? m.content : undefined;
  }
  async function decline(session, reason) {
    log("decline", key(session), reason);
    try { await session.reject(`MIRAI declined this job: ${reason}.`); } catch (e) { log("reject failed", key(session), String(e?.message || e)); }
  }

  async function onRequirement(session, content) {
    const k = key(session);
    if (ledger.priced(k) || busy.has(k)) return;
    busy.add(k);
    try {
      if (!chainIds.includes(Number(session.chainId))) return decline(session, `this provider takes jobs on chain ${chainIds.join(" or ")}, not ${session.chainId}`);
      const job = await jobOf(session);
      const offering = offerings[job?.description];
      if (!offering) return decline(session, `MIRAI sells ${Object.keys(offerings).join(" and ")}`);
      let req, subject;
      try { req = parseRequirement(content); subject = subjectOf(offering.name, req); } catch (e) {
        if (e instanceof BadRequest) return decline(session, e.message);
        throw e;
      }
      const why = await precheck(rd, subject);
      if (why) return decline(session, why);
      requirements.set(k, { offering: offering.name, req });
      const price = priceOf(offering.name);
      await session.setBudget(AssetToken.usdc(price, Number(session.chainId)));
      ledger.markPriced(k, { offering: offering.name, price, at: Math.floor(now() / 1000) });
      log("priced", k, offering.name, price);
    } finally {
      busy.delete(k);
    }
  }

  async function onFunded(session) {
    const k = key(session);
    if (ledger.delivered(k) || busy.has(k)) return;
    busy.add(k);
    try {
      let r = requirements.get(k);
      if (!r) {
        const job = await jobOf(session);
        const content = requirementFrom(session);
        if (!offerings[job?.description] || content === undefined) { log("funded job without a requirement", k); return; }
        r = { offering: job.description, req: parseRequirement(content) };
      }
      let deliverable, lastError;
      for (let i = 0; i < retries && !deliverable; i++) {
        try { deliverable = await deliverableFor(rd, r.offering, r.req, now()); } catch (e) {
          if (e instanceof BadRequest) { lastError = e; break; }
          lastError = e;
          if (i + 1 < retries) await sleep(retryMs);
        }
      }
      if (!deliverable) {
        // nothing false is delivered: the escrow returns the buyer's funds when the job expires
        log("not delivered", k, String(lastError?.message || lastError));
        return;
      }
      if (session.status && session.status !== "funded") { log("skip submit", k, session.status); return; }
      await session.submit(JSON.stringify(deliverable));
      ledger.markDelivered(k, { offering: r.offering, at: Math.floor(now() / 1000) });
      requirements.delete(k);
      log("delivered", k, r.offering, deliverable.verdict || deliverable.score?.score);
    } finally {
      busy.delete(k);
    }
  }

  async function onEntry(session, entry) {
    try {
      if (!isProvider(session)) return;
      if (entry.kind === "message" && entry.contentType === "requirement" && session.status === "open") return await onRequirement(session, entry.content);
      if (entry.kind === "system" && entry.event?.type === "job.funded") return await onFunded(session);
      if (entry.kind === "system" && ["job.completed", "job.rejected", "job.expired"].includes(entry.event?.type)) {
        requirements.delete(key(session));
        log(entry.event.type, key(session));
      }
    } catch (e) {
      log("error", key(session), String(e?.message || e).slice(0, 300));
    }
  }

  /** After start(): price open jobs that already carry a requirement and deliver funded ones (a restart resumes). */
  async function resume(sessions = []) {
    for (const s of sessions) {
      if (!isProvider(s)) continue;
      if (s.status === "open") { const c = requirementFrom(s); if (c !== undefined) await onEntry(s, { kind: "message", contentType: "requirement", content: c }); }
      else if (s.status === "funded") await onEntry(s, { kind: "system", event: { type: "job.funded" } });
    }
  }

  return { onEntry, resume };
}
