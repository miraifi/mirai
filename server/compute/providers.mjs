// GPU providers behind MIRAI Compute sessions. One small interface, so the provider can be swapped without touching
// the session service:
//
//   launch({ gpu, name, sshKey, stopAt, idem, avoid, jupyter }) → { id, costPerHour, gpuType, key }     rent one machine with that GPU;
//                 `avoid` lists the keys of offers that already gave a bad machine
//   get(id)       → { status: "starting" | "running" | "ended" | "gone", ssh: { host, port, user, command } | null, costPerHour, startedAt }
//   check(id, gpu) → { ok, why } once the machine's GPU has done a short job (gpucheck.mjs), null while it has not
//   terminate(id) → true once the machine is released (also true when it is already gone)
//   balance()     → USD left on the provider account, or null when the provider does not say
//
// COMPUTE_PROVIDER picks one or more: "runpod" (needs COMPUTE_PROVIDER_KEY_FILE, a file holding the API key; never in
// the repo or the browser), or "mock" (local test chain only: no machine, no cost). Several names with commas between
// them work as one: each launch takes the cheapest machine on offer across them, and moves on when one has none.
import { readFileSync } from "node:fs";
import { CHECK_PY, readCheck } from "./gpucheck.mjs";

export class ProviderError extends Error {
  constructor(message, { retry = false, capacity = false, funds = false, price = false, status = 0 } = {}) { super(message); this.retry = retry; this.capacity = capacity; this.funds = funds; this.price = price; this.status = status; }
}

// ── RunPod (REST v2, https://api.runpod.io/v2). GPU type ids as RunPod lists them; tried in this order.
const RUNPOD_GPUS = {
  rtx4090: ["NVIDIA GeForce RTX 4090"],
  a100: ["NVIDIA A100 80GB PCIe", "NVIDIA A100-SXM4-80GB"],
  h100: ["NVIDIA H100 80GB HBM3", "NVIDIA H100 PCIe", "NVIDIA H100 NVL"],
  // listed on the desk by the queued batches of 22 Dec (runnable 24 Dec); a session needs the model on the desk first
  l40s: ["NVIDIA L40S"],
  h200: ["NVIDIA H200", "NVIDIA H200 NVL"],
  // rtx5090 is not here: its machines failed the GPU test twice on 22 Dec with this image (CUDA unknown error), while the
  // second provider's passed; it rents there only until a test here passes
  b200: ["NVIDIA B200"],
  pro6000: ["NVIDIA RTX PRO 6000 Blackwell Server Edition", "NVIDIA RTX PRO 6000 Blackwell Workstation Edition", "NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition"],
  a6000: ["NVIDIA RTX A6000"],
  rtx3090: ["NVIDIA GeForce RTX 3090"],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function runpod({ apiKey, image, cloud = "AUTO", disk = 40, minCuda = "", base = "https://api.runpod.io/v2", fetchFn = fetch } = {}) {
  if (!apiKey) throw new Error("runpod: no API key");
  async function call(method, path, body, headers = {}) {
    for (let attempt = 0; ; attempt++) {
      let r;
      try {
        r = await fetchFn(base + path, { method, headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
      } catch (e) { if (attempt < 2) { await sleep(1500 * (attempt + 1)); continue; } throw new ProviderError("the GPU provider did not answer", { retry: true }); }
      if (r.status === 429 && attempt < 3) { await sleep(Math.min(20, Number(r.headers.get("retry-after")) || 2) * 1000); continue; }
      if (r.status >= 500 && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
      if (r.status === 204) return null;
      const text = await r.text();
      let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
      if (r.ok) return j;
      const detail = String(j?.detail || j?.title || text || "").slice(0, 300);
      throw new ProviderError(`provider ${r.status}: ${detail}`, { status: r.status, retry: r.status >= 500 || r.status === 429, capacity: r.status === 400 || r.status === 409, funds: r.status === 402 });
    }
  }
  // Only the direct endpoint (the machine's own sshd on its published port) accepts the holder's key; the provider's
  // SSH proxy checks keys registered on the provider account instead. So a machine counts as running, and its
  // minutes start, only once the direct endpoint is there. Until then it is still starting.
  const view = (p) => {
    const st = String(p?.status || "");
    const d = p?.ssh?.direct;
    const ssh = d?.host && d?.port ? { host: d.host, port: Number(d.port), user: d.username || "root", command: d.command || `ssh ${d.username || "root"}@${d.host} -p ${d.port}`, kind: "direct" } : null;
    const up = st === "RUNNING" && !!ssh;
    return {
      status: up ? "running" : st === "RUNNING" || st === "PROVISIONING" || st === "STARTING" ? "starting" : st === "TERMINATED" ? "gone" : "ended",
      ssh: up ? ssh : null, costPerHour: Number(p?.cost) || 0, startedAt: p?.startedAt ? Date.parse(p.startedAt) : 0, raw: st,
    };
  };
  const cat = { at: 0, gpus: null };
  return {
    name: "runpod",
    gpus: Object.keys(RUNPOD_GPUS),
    // every way to rent this model (GPU type x cloud tier), cheapest first, from the provider's own price list
    async offers(gpu) {
      const types = RUNPOD_GPUS[gpu] || [];
      const tiers = cloud === "AUTO" ? ["COMMUNITY", "SECURE"] : [cloud];
      let list = null;
      try {
        if (!cat.at || Date.now() - cat.at > 10 * 60_000) { const j = await call("GET", "/catalog/gpus"); if (Array.isArray(j?.gpus)) { cat.gpus = j.gpus; cat.at = Date.now(); } }
        list = cat.gpus;
      } catch {}
      const out = [];
      for (const id of types) for (const tier of tiers) {
        const g = list?.find((x) => x.id === id), k = tier.toLowerCase();
        if (list && !(g && g[k] && Number(g.price?.[k]) > 0)) continue;       // not sold on this tier
        out.push({ type: id, cloud: tier, price: g ? Number(g.price[k]) : 0, key: `${id}|${tier}` });
      }
      return out.sort((a, b) => a.price - b.price);
    },
    async launch({ gpu, name, sshKey, stopAt, idem, maxCost = 0, avoid = [], jupyter = "" }) {
      if (!RUNPOD_GPUS[gpu]) throw new ProviderError("this GPU model is not offered by the provider");
      const all = await this.offers(gpu);
      const fits = maxCost > 0 ? all.filter((o) => o.price <= maxCost) : all;
      // a type and tier that gave a bad machine goes last, not out: the next machine of that kind is usually a good one
      const tries = [...fits.filter((o) => !avoid.includes(o.key)), ...fits.filter((o) => avoid.includes(o.key))];
      if (all.length && !tries.length) throw new ProviderError(`every ${gpu} machine costs more than the limit right now`, { price: true });
      let last;
      for (let i = 0; i < tries.length; i++) {
        const o = tries[i];
        const body = {
          // only SSH is exposed: Jupyter (port 8888, started by the image when JUPYTER_PASSWORD is set) is reached through an SSH tunnel
          name, image, cloud: o.cloud, disk, startSsh: true, ports: ["22/tcp"],
          gpu: { id: o.type, count: 1, ...(minCuda ? { minCudaVersion: minCuda } : {}) },   // the image needs a driver at least this new
          // the user's own key: the provider starts sshd with the key in PUBLIC_KEY when the request sets one
          env: { PUBLIC_KEY: sshKey, SSH_PUBLIC_KEY: sshKey, ...(jupyter ? { JUPYTER_PASSWORD: jupyter } : {}) },
          ...(stopAt ? { stopAt: new Date(stopAt).toISOString() } : {}),
        };
        try {
          const p = await call("POST", "/pods", body, idem ? { "idempotency-key": `${idem}-${o.type}-${o.cloud}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128) } : {});
          if (!p?.id) throw new ProviderError("the provider returned no machine id");
          return { id: p.id, costPerHour: Number(p.cost) || o.price, gpuType: o.type, cloud: o.cloud, key: o.key };
        } catch (e) {
          last = e;
          if (e.funds || !(e.capacity || e.status === 403)) throw e;   // no capacity for this offer: try the next one
        }
      }
      throw new ProviderError(`no ${gpu} machine is free at the provider right now${last ? ` (${last.message})` : ""}`, { capacity: true, status: last?.status || 400 });
    },
    async get(id) {
      try { return view(await call("GET", `/pods/${encodeURIComponent(id)}`)); }
      catch (e) { if (e.status === 404) return { status: "gone", ssh: null, costPerHour: 0, startedAt: 0, raw: "404" }; throw e; }
    },
    // runs the GPU job inside the machine through the provider; needs no SSH key
    async check(id, gpu) {
      let r;
      try { r = await call("POST", `/pods/${encodeURIComponent(id)}/exec`, { command: ["python3", "-c", CHECK_PY], timeoutSeconds: 25 }); }
      catch { return null; }                                               // the container is still coming up: asked again
      if (r?.timedOut) return null;
      return readCheck(r?.stdout, gpu) || { ok: false, name: "", why: String(r?.stderr || "").trim().split("\n").pop().slice(0, 160) || "the GPU job failed" };
    },
    async terminate(id) {
      try { await call("DELETE", `/pods/${encodeURIComponent(id)}`); return true; }
      catch (e) { if (e.status === 404) return true; throw e; }
    },
    async balance() {
      try { const b = await call("GET", "/billing/balance"); return b?.billingMode === "POSTPAID" ? null : Number(b?.balanceAmount); } catch { return null; }
    },
  };
}

// ── mock: a pretend machine for the local test chain. It is "starting" for a moment, then "running".
export function mock({ startMs = 3000, costPerHour = 0, bad = 0 } = {}) {   // bad: this many machines fail the GPU test first
  const pods = new Map();
  let n = 0;
  return {
    name: "mock", gpus: ["rtx4090", "a100", "h100"], pods,
    async launch({ gpu, stopAt }) {
      if (process.env.COMPUTE_MOCK_FAIL === gpu) throw new ProviderError(`no ${gpu} machine is free at the provider right now`, { capacity: true, status: 400 });
      const id = `mock-${++n}-${Date.now().toString(36)}`;
      pods.set(id, { gpu, createdAt: Date.now(), stopAt: stopAt || 0, gone: false, bad: n <= bad });
      return { id, costPerHour, gpuType: `mock ${gpu}`, key: `mock-${n}` };
    },
    async get(id) {
      const p = pods.get(id);
      if (!p || p.gone) return { status: "gone", ssh: null, costPerHour: 0, startedAt: 0, raw: "gone" };
      if (p.stopAt && Date.now() >= p.stopAt) return { status: "ended", ssh: null, costPerHour, startedAt: p.createdAt + startMs, raw: "EXITED" };
      const up = Date.now() - p.createdAt >= startMs;
      return { status: up ? "running" : "starting", ssh: up ? { host: "127.0.0.1", port: 2222, user: "root", command: "ssh root@127.0.0.1 -p 2222", kind: "direct" } : null, costPerHour, startedAt: up ? p.createdAt + startMs : 0, raw: up ? "RUNNING" : "STARTING" };
    },
    async check(id) { const p = pods.get(id); return !p || p.gone ? null : p.bad ? { ok: false, name: "", why: "the GPU did not compute" } : { ok: true, name: p.gpu, why: "" }; },
    async terminate(id) { const p = pods.get(id); if (p) p.gone = true; return true; },
    async balance() { return 1000; },
  };
}

// ── several providers as one. A launch asks every provider for offers, tries them cheapest first (skipping a provider
// whose account is under the minimum balance), and moves to the next when one has no machine. Machine ids carry the
// provider's name ("name:123"); an id without a known prefix belongs to the first provider (sessions opened before).
export function multi(list, { minBalance = 5 } = {}) {
  const by = new Map(list.map((p) => [p.name, p]));
  const split = (id) => { const s = String(id), i = s.indexOf(":"); const p = i > 0 ? by.get(s.slice(0, i)) : null; return p ? [p, s.slice(i + 1)] : [list[0], s]; };
  const bal = new Map();                                    // name → { v, at }, read at most once a minute
  const balanceOf = async (p) => { const c = bal.get(p.name); if (c && Date.now() - c.at < 60_000) return c.v; const v = await p.balance().catch(() => null); bal.set(p.name, { v, at: Date.now() }); return v; };
  return {
    name: list.map((p) => p.name).join("+"),
    gpus: [...new Set(list.flatMap((p) => p.gpus))],
    providers: list,
    async offers(gpu) {
      const all = await Promise.all(list.filter((p) => p.gpus.includes(gpu) && p.offers).map(async (p) => (await p.offers(gpu).catch(() => [])).map((o) => ({ ...o, provider: p.name }))));
      return all.flat().sort((a, b) => a.price - b.price);
    },
    async launch(o) {
      const able = [];
      for (const p of list.filter((x) => x.gpus.includes(o.gpu))) { const b = await balanceOf(p); if (b == null || b >= minBalance) able.push(p); }
      if (!able.length) throw new ProviderError("no provider can rent a machine right now", { funds: true });
      // cheapest provider first, by its cheapest offer under the limit; a provider that lists no prices goes last
      // or only offers that already gave a bad machine
      const avoidOf = (p) => (o.avoid || []).filter((k) => k.startsWith(p.name + ":")).map((k) => k.slice(p.name.length + 1));
      const best = await Promise.all(able.map(async (p) => { const offs = p.offers ? await p.offers(o.gpu).catch(() => []) : [], no = avoidOf(p); const ok = offs.filter((x) => !(o.maxCost > 0) || x.price <= o.maxCost), fresh = ok.find((x) => !no.includes(x.key)); return { p, price: fresh ? fresh.price : offs.length && !ok.length ? Infinity : 1e9 }; }));
      best.sort((a, b) => a.price - b.price);
      let last;
      for (const { p, price } of best) {
        if (price === Infinity) { last = new ProviderError(`every ${o.gpu} machine at ${p.name} costs more than the limit`, { price: true }); continue; }
        try { const m = await p.launch({ ...o, avoid: avoidOf(p) }); return { ...m, id: `${p.name}:${m.id}`, key: `${p.name}:${m.key || ""}`, provider: p.name }; }
        catch (e) { last = e; if (!(e.capacity || e.price || e.funds || e.status === 403)) throw e; }
      }
      throw last || new ProviderError(`no ${o.gpu} machine is free at any provider right now`, { capacity: true });
    },
    async get(id) { const [p, x] = split(id); return p.get(x); },
    async check(id, gpu) { const [p, x] = split(id); return p.check ? p.check(x, gpu) : { ok: true, name: "", why: "" }; },
    async terminate(id) { const [p, x] = split(id); return p.terminate(x); },
    async balance() { const v = (await Promise.all(list.map(balanceOf))).filter((x) => x != null); return v.length ? Math.max(...v) : null; },
  };
}

function keyFrom(file, name) {
  if (!file) { console.warn(`[compute] ${name} needs its key file`); return ""; }
  try { const t = readFileSync(file, "utf8").trim(); const k = t.startsWith("{") ? JSON.parse(t).apiKey || "" : t; if (!k) console.warn(`[compute] ${name} key file is empty`); return k; }
  catch (e) { console.warn(`[compute] ${name} key not readable:`, e.message); return ""; }
}

// the provider named by the environment, or null (sessions stay off)
export function providerFromEnv({ local = false } = {}) {
  const which = String(process.env.COMPUTE_PROVIDER || "").toLowerCase();
  if (!which) return null;
  if (which.includes(",")) {
    const list = which.split(",").map((w) => w.trim()).filter(Boolean).map((w) => one(w, local)).filter(Boolean);
    if (!list.length) return null;
    return list.length === 1 ? list[0] : multi(list, { minBalance: Number(process.env.COMPUTE_MIN_BALANCE) || 5 });
  }
  return one(which, local);
}
function one(which, local) {
  if (which === "mock") { if (!local) { console.warn("[compute] the mock provider runs on the local test chain only"); return null; } return mock({ startMs: Number(process.env.COMPUTE_MOCK_START_MS || 3000), bad: Number(process.env.COMPUTE_MOCK_BAD || 0) }); }
  if (which === "runpod") {
    const f = process.env.COMPUTE_PROVIDER_KEY_FILE;
    if (!f) { console.warn("[compute] COMPUTE_PROVIDER=runpod needs COMPUTE_PROVIDER_KEY_FILE"); return null; }
    let apiKey = "";
    try { const t = readFileSync(f, "utf8").trim(); apiKey = t.startsWith("{") ? JSON.parse(t).apiKey || "" : t; } catch (e) { console.warn("[compute] provider key not readable:", e.message); return null; }
    if (!apiKey) { console.warn("[compute] provider key file is empty"); return null; }
    return runpod({ apiKey, image: process.env.COMPUTE_IMAGE || "runpod/pytorch:3.1.0-cu1320-torch280-ubuntu2404", cloud: ["SECURE", "COMMUNITY"].includes(process.env.COMPUTE_CLOUD) ? process.env.COMPUTE_CLOUD : "AUTO", disk: Number(process.env.COMPUTE_DISK_GB || 40), minCuda: process.env.COMPUTE_MIN_CUDA || (process.env.COMPUTE_IMAGE ? "" : "12.9") });
  }
  console.warn(`[compute] unknown COMPUTE_PROVIDER "${which}"`);
  return null;
}
