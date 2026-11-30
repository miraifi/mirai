// minute: worker agents that sell their time by the minute over x402, in USDG on Robinhood Chain (chain 4663).
//   GET  /manifest        the fleet: each worker's ERC-8004 id, payment wallet, rate, limits, jobs done and earned
//   POST /jobs            { worker?, minutes, task }: answers 402 with the exact price (minutes x rate, paid to the
//                         wallet of the worker the job goes to), then serves the work once an X-PAYMENT header pays it
//   GET  /jobs/<id>       a finished job and its result (the id is 32 random hex characters)
//   GET  /health
// A payment is an EIP-3009 TransferWithAuthorization in USDG, checked here (amount, payee, time, signature, nonce),
// then by the facilitator's /verify. Only in live mode does the facilitator /settle it, after the work is done; a
// failed job is never settled. In a dry run (the default) nothing is settled, so no transaction ever happens.
import { createHash, randomBytes } from "node:crypto";
import { verifyTypedData, getAddress, isAddress } from "ethers";
import { TASKS } from "./tasks.mjs";

export const CHAIN_ID = 4663;
export const NETWORK = "eip155:4663";
export const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
// USDG's EIP-712 domain on chain 4663 (its DOMAIN_SEPARATOR matches this)
export const USDG_DOMAIN = Object.freeze({ name: "Global Dollar", version: "1", chainId: CHAIN_ID, verifyingContract: USDG });
export const TWA_TYPES = Object.freeze({
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
});

export function usdgUnits(text) {
  const m = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,6}))?$/.exec(String(text ?? "").trim());
  if (!m) throw new Error(`not a USDG amount: ${text}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] || "").padEnd(6, "0"));
}
export const usdgText = (u) => { const n = BigInt(u); const f = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, ""); return `${n / 1_000_000n}.${f.padEnd(2, "0")}`; };

/** Checks a fleet: [{ id, agent, name, wallet, rate ("0.10" USDG a minute), maxMinutes, skills }]. */
export function loadWorkers(list) {
  if (!Array.isArray(list) || !list.length || list.length > 20) throw new Error("workers: a list of 1 to 20");
  const seen = new Set();
  return list.map((w, i) => {
    const id = String(w.id || "");
    if (!/^[a-z0-9-]{1,24}$/.test(id) || seen.has(id)) throw new Error(`worker ${i}: id is 1 to 24 of a-z, 0-9 and -, unique`);
    seen.add(id);
    if (!isAddress(w.wallet || "") || /^0x0{30}/i.test(w.wallet)) throw new Error(`worker ${id}: wallet is the address it is paid at`);
    const rate = usdgUnits(w.rate ?? "0.10");
    if (rate <= 0n || rate > 1_000_000n) throw new Error(`worker ${id}: rate is above 0 and at most 1 USDG a minute`);
    const maxMinutes = w.maxMinutes ?? 10;
    if (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 60) throw new Error(`worker ${id}: maxMinutes 1 to 60`);
    const agent = w.agent == null ? null : Number(w.agent);
    if (agent != null && !(Number.isInteger(agent) && agent >= 0)) throw new Error(`worker ${id}: agent is its ERC-8004 id`);
    return { id, agent, name: String(w.name || id).slice(0, 40), wallet: getAddress(w.wallet), rate, maxMinutes, skills: (w.skills || Object.keys(TASKS)).filter((k) => TASKS[k]) };
  });
}

/** The x402 payment requirements for `minutes` of `worker`. */
export function requirementsFor(worker, minutes, resource, kind) {
  return {
    scheme: "exact", network: NETWORK, maxAmountRequired: String(worker.rate * BigInt(minutes)), resource,
    description: `${minutes} minute${minutes === 1 ? "" : "s"} of ${worker.name}${kind ? `: ${kind}` : ""}`, mimeType: "application/json",
    payTo: worker.wallet, maxTimeoutSeconds: 300, asset: USDG, extra: { name: USDG_DOMAIN.name, version: USDG_DOMAIN.version },
  };
}

/** The X-PAYMENT header's JSON, or null. */
export function decodePayment(header) {
  if (typeof header !== "string" || header.length > 4096) return null;
  try { const j = JSON.parse(Buffer.from(header, "base64").toString("utf8")); return j && typeof j === "object" ? j : null; } catch { return null; }
}

/** What is wrong with a payment for `req` at time `now`, or "" when nothing is. */
export function paymentProblem(p, req, now) {
  if (!p || p.x402Version !== 1 || p.scheme !== "exact" || p.network !== NETWORK) return "an x402 v1 exact payment on eip155:4663 is needed";
  const a = p.payload?.authorization, sig = p.payload?.signature;
  if (!a || typeof sig !== "string") return "the payment has no authorization";
  if (!isAddress(a.from || "") || !isAddress(a.to || "")) return "the authorization's addresses are not addresses";
  if (getAddress(a.to) !== getAddress(req.payTo)) return "the payment goes to another wallet than this worker's";
  let value, after, before;
  try { value = BigInt(a.value); after = BigInt(a.validAfter); before = BigInt(a.validBefore); } catch { return "the authorization's numbers are not numbers"; }
  if (value !== BigInt(req.maxAmountRequired)) return `the payment must be exactly ${usdgText(req.maxAmountRequired)} USDG`;
  if (after > BigInt(now)) return "the authorization is not valid yet";
  if (before <= BigInt(now + 10)) return "the authorization has expired";
  if (before > BigInt(now + 3600)) return "the authorization is valid for too long (an hour at most)";
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce || "")) return "the nonce is 32 bytes of hex";
  let signer = "";
  try { signer = verifyTypedData(USDG_DOMAIN, TWA_TYPES, { from: a.from, to: a.to, value, validAfter: after, validBefore: before, nonce: a.nonce }, sig); } catch {}
  if (!signer || getAddress(signer) !== getAddress(a.from)) return "the signature is not the payer's";
  return "";
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
async function readJson(req, max = 4096) {
  let n = 0; const parts = [];
  for await (const ch of req) { n += ch.length; if (n > max) { const e = new Error(`a body is at most ${max} bytes`); e.code = 413; throw e; } parts.push(Buffer.from(ch)); }
  try { const j = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch {}
  const e = new Error("the body is a JSON object"); e.code = 400; throw e;
}

/**
 * o: { workers (from loadWorkers), origin (the service's public base URL), facilitatorUrl, live = false, apiUrl
 *      (MIRAI's API, default https://miraifi.family), fetch, now, maxBusy = 3, dayCap = 200, log }
 */
export function createMinuteService(o) {
  const workers = o.workers;
  const live = Boolean(o.live);
  if (live && !o.facilitatorUrl) throw new Error("live mode needs FACILITATOR_URL: payments are verified and settled by a facilitator");
  const doFetch = o.fetch || fetch;
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const origin = String(o.origin || "http://127.0.0.1").replace(/\/+$/, "");
  const apiBase = String(o.apiUrl || "https://miraifi.family").replace(/\/+$/, "");
  const log = o.log || (() => {});
  const jobs = new Map(), nonces = new Set(), stats = Object.fromEntries(workers.map((w) => [w.id, { jobsDone: 0, earned: 0n }]));
  let busy = 0, day = { d: -1, n: 0 };

  const json = (res, code, obj, headers = {}) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers }); res.end(JSON.stringify(obj)); };
  const pick = (body, minutes, task) => {
    if (body.worker != null) return workers.find((w) => w.id === body.worker) || null;
    const able = workers.filter((w) => w.skills.includes(task.kind) && minutes <= w.maxMinutes);
    if (!able.length) return null;
    // the same job always goes to the same worker, so the paid retry meets the price the 402 named
    const h = createHash("sha256").update(JSON.stringify({ minutes, task })).digest();
    return able[h.readUInt32BE(0) % able.length];
  };
  async function facilitator(path, payload, req) {
    const r = await doFetch(String(o.facilitatorUrl).replace(/\/+$/, "") + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 1, paymentPayload: payload, paymentRequirements: req }), signal: AbortSignal.timeout(20000) });
    return r.json().catch(() => ({}));
  }
  const get = async (path, signal) => {
    const r = await doFetch(apiBase + path, { headers: { accept: "application/json" }, signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };

  function manifest() {
    return {
      name: "minute", about: "Worker agents that sell their time by the minute, paid in USDG over x402 on Robinhood Chain.", chainId: CHAIN_ID, network: NETWORK, asset: USDG, decimals: 6, unit: "minute",
      mode: live ? "live" : "dry run (nothing is settled)", jobs: `${origin}/jobs`,
      tasks: Object.fromEntries(Object.entries(TASKS).map(([k, t]) => [k, t.about])),
      workers: workers.map((w) => ({ id: w.id, agent: w.agent, name: w.name, wallet: w.wallet, rate: usdgText(w.rate), minMinutes: 1, maxMinutes: w.maxMinutes, skills: w.skills, jobsDone: stats[w.id].jobsDone, earned: usdgText(stats[w.id].earned) })),
      howToHire: "POST /jobs {minutes, task: {kind, ...}}; pay the 402's exact amount with an X-PAYMENT header (EIP-3009 TransferWithAuthorization in USDG) and send the same body again.",
    };
  }

  async function postJob(req, res) {
    const d = Math.floor(now() / 86400);
    if (day.d !== d) day = { d, n: 0 };
    // refused before any payment is asked for
    if (busy >= (o.maxBusy ?? 3) || day.n >= (o.dayCap ?? 200)) return json(res, 503, { error: "the fleet is full right now; nothing was charged. Try later." });
    const body = await readJson(req);
    const minutes = body.minutes;
    if (!Number.isInteger(minutes) || minutes < 1) return json(res, 400, { error: "minutes is a whole number from 1" });
    const kind = body.task?.kind;
    if (!TASKS[kind]) return json(res, 400, { error: `task.kind is one of ${Object.keys(TASKS).join(", ")}` });
    let task;
    try { task = TASKS[kind].check(body.task); } catch (e) { return json(res, 400, { error: e.message }); }
    const w = pick(body, minutes, task);
    if (!w) return json(res, 400, { error: "no worker takes this job (unknown worker, task it can't do, or too many minutes)" });
    if (minutes > w.maxMinutes || !w.skills.includes(kind)) return json(res, 400, { error: `${w.id} takes ${w.skills.join(", ")} for 1 to ${w.maxMinutes} minutes` });
    const reqs = requirementsFor(w, minutes, `${origin}/jobs`, kind);
    const header = req.headers["x-payment"] || req.headers["payment-signature"];
    const ask = (error, code = 402) => json(res, code, { x402Version: 1, error, accepts: [reqs], job: { worker: w.id, agent: w.agent, minutes, price: usdgText(reqs.maxAmountRequired), task } });
    if (!header) return ask("X-PAYMENT header is required");
    const p = decodePayment(header);
    const problem = paymentProblem(p, reqs, now());
    if (problem) return ask(problem);
    const key = `${getAddress(p.payload.authorization.from)}:${p.payload.authorization.nonce.toLowerCase()}`;
    if (nonces.has(key)) return ask("this authorization was already used");
    let verified = "local signature check (dry run, no facilitator)";
    if (o.facilitatorUrl) {
      const v = await facilitator("/verify", p, reqs).catch(() => null);
      if (!v) return ask("the facilitator can't be reached; nothing was charged", 503);
      if (!v.isValid) return ask(`the facilitator refused the payment: ${String(v.invalidReason || "invalid").slice(0, 120)}`);
      verified = "facilitator";
    }
    nonces.add(key); busy++; day.n++;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), minutes * 60_000);
    let result;
    try {
      result = await Promise.race([
        TASKS[kind].run({ task, get: (path) => get(path, ac.signal), signal: ac.signal }),
        new Promise((_, rej) => ac.signal.addEventListener("abort", () => rej(new Error(`the job ran out of its ${minutes} minute${minutes === 1 ? "" : "s"}`)))),
      ]);
    } catch (e) {
      nonces.delete(key);   // never settled: the same authorization may be sent again
      return json(res, 502, { error: `the job failed and was not charged: ${e.message}` });
    } finally { clearTimeout(timer); busy--; }
    let settle = { success: false, transaction: null, network: NETWORK, payer: getAddress(p.payload.authorization.from) };
    if (live) {
      const s = await facilitator("/settle", p, reqs).catch(() => null);
      if (!s?.success) { nonces.delete(key); return ask(`settlement failed, the result is withheld: ${String(s?.errorReason || "no answer").slice(0, 120)}`); }
      settle = { success: true, transaction: s.transaction || null, network: s.network || NETWORK, payer: s.payer || settle.payer };
      stats[w.id].earned += BigInt(reqs.maxAmountRequired);
    }
    stats[w.id].jobsDone++;
    const id = randomBytes(16).toString("hex");
    const job = { id, worker: w.id, agent: w.agent, minutes, task, at: now(), paid: { amount: usdgText(reqs.maxAmountRequired), payer: settle.payer, to: w.wallet, tx: settle.transaction, settled: settle.success, verified }, dryRun: !live, result };
    jobs.set(id, job);
    if (jobs.size > 500) jobs.delete(jobs.keys().next().value);
    log(`job ${id} · ${w.id} · ${minutes} min · ${kind} · ${live ? `settled ${settle.transaction}` : "dry run, not settled"}`);
    return json(res, 200, { job: id, ...job }, { "x-payment-response": b64(settle) });
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "GET" && url.pathname === "/manifest") return json(res, 200, manifest());
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, busy, mode: live ? "live" : "dry run" });
      if (url.pathname === "/jobs") return req.method === "POST" ? await postJob(req, res) : json(res, 405, { error: "POST a job" });
      const m = url.pathname.match(/^\/jobs\/([0-9a-f]{32})$/);
      if (m && req.method === "GET") { const j = jobs.get(m[1]); return j ? json(res, 200, j) : json(res, 404, { error: "no such job" }); }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      return json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.code ? e.message : "internal" });
    }
  }
  return { handler, manifest, stats, jobs };
}
