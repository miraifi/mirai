// GPU providers behind MIRAI Compute sessions. One small interface, so the provider can be swapped without touching
// the session service:
//
//   launch({ gpu, name, sshKey, stopAt, idem }) → { id, costPerHour, gpuType }     rent one machine with that GPU
//   get(id)       → { status: "starting" | "running" | "ended" | "gone", ssh: { host, port, user, command } | null, costPerHour, startedAt }
//   terminate(id) → true once the machine is released (also true when it is already gone)
//   balance()     → USD left on the provider account, or null when the provider does not say
//
// COMPUTE_PROVIDER picks one: "runpod" (needs COMPUTE_PROVIDER_KEY_FILE, a file holding the API key; never in the
// repo or the browser) or "mock" (local test chain only: no machine, no cost).
import { readFileSync } from "node:fs";

export class ProviderError extends Error {
  constructor(message, { retry = false, capacity = false, funds = false, price = false, status = 0 } = {}) { super(message); this.retry = retry; this.capacity = capacity; this.funds = funds; this.price = price; this.status = status; }
}

// ── RunPod (REST v2, https://api.runpod.io/v2). GPU type ids as RunPod lists them; tried in this order.
const RUNPOD_GPUS = {
  rtx4090: ["NVIDIA GeForce RTX 4090"],
  a100: ["NVIDIA A100 80GB PCIe", "NVIDIA A100-SXM4-80GB"],
  h100: ["NVIDIA H100 80GB HBM3", "NVIDIA H100 PCIe", "NVIDIA H100 NVL"],
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function runpod({ apiKey, image, cloud = "AUTO", disk = 40, base = "https://api.runpod.io/v2", fetchFn = fetch } = {}) {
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
        out.push({ type: id, cloud: tier, price: g ? Number(g.price[k]) : 0 });
      }
      return out.sort((a, b) => a.price - b.price);
    },
    async launch({ gpu, name, sshKey, stopAt, idem, maxCost = 0 }) {
      if (!RUNPOD_GPUS[gpu]) throw new ProviderError("this GPU model is not offered by the provider");
      const all = await this.offers(gpu);
      const tries = maxCost > 0 ? all.filter((o) => o.price <= maxCost) : all;
      if (all.length && !tries.length) throw new ProviderError(`every ${gpu} machine costs more than the limit right now`, { price: true });
      let last;
      for (let i = 0; i < tries.length; i++) {
        const o = tries[i];
        const body = {
          name, image, cloud: o.cloud, disk, startSsh: true, ports: ["22/tcp", "8888/http"],
          gpu: { id: o.type, count: 1 },
          // the user's own key: the provider starts sshd with the key in PUBLIC_KEY when the request sets one
          env: { PUBLIC_KEY: sshKey, SSH_PUBLIC_KEY: sshKey },
          ...(stopAt ? { stopAt: new Date(stopAt).toISOString() } : {}),
        };
        try {
          const p = await call("POST", "/pods", body, idem ? { "idempotency-key": `${idem}-${o.type}-${o.cloud}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 128) } : {});
          if (!p?.id) throw new ProviderError("the provider returned no machine id");
          return { id: p.id, costPerHour: Number(p.cost) || o.price, gpuType: o.type, cloud: o.cloud };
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
export function mock({ startMs = 3000, costPerHour = 0 } = {}) {
  const pods = new Map();
  let n = 0;
  return {
    name: "mock", gpus: ["rtx4090", "a100", "h100"], pods,
    async launch({ gpu, stopAt }) {
      if (process.env.COMPUTE_MOCK_FAIL === gpu) throw new ProviderError(`no ${gpu} machine is free at the provider right now`, { capacity: true, status: 400 });
      const id = `mock-${++n}-${Date.now().toString(36)}`;
      pods.set(id, { gpu, createdAt: Date.now(), stopAt: stopAt || 0, gone: false });
      return { id, costPerHour, gpuType: `mock ${gpu}` };
    },
    async get(id) {
      const p = pods.get(id);
      if (!p || p.gone) return { status: "gone", ssh: null, costPerHour: 0, startedAt: 0, raw: "gone" };
      if (p.stopAt && Date.now() >= p.stopAt) return { status: "ended", ssh: null, costPerHour, startedAt: p.createdAt + startMs, raw: "EXITED" };
      const up = Date.now() - p.createdAt >= startMs;
      return { status: up ? "running" : "starting", ssh: up ? { host: "127.0.0.1", port: 2222, user: "root", command: "ssh root@127.0.0.1 -p 2222", kind: "direct" } : null, costPerHour, startedAt: up ? p.createdAt + startMs : 0, raw: up ? "RUNNING" : "STARTING" };
    },
    async terminate(id) { const p = pods.get(id); if (p) p.gone = true; return true; },
    async balance() { return 1000; },
  };
}

// the provider named by the environment, or null (sessions stay off)
export function providerFromEnv({ local = false } = {}) {
  const which = String(process.env.COMPUTE_PROVIDER || "").toLowerCase();
  if (!which) return null;
  if (which === "mock") { if (!local) { console.warn("[compute] the mock provider runs on the local test chain only"); return null; } return mock({ startMs: Number(process.env.COMPUTE_MOCK_START_MS || 3000) }); }
  if (which === "runpod") {
    const f = process.env.COMPUTE_PROVIDER_KEY_FILE;
    if (!f) { console.warn("[compute] COMPUTE_PROVIDER=runpod needs COMPUTE_PROVIDER_KEY_FILE"); return null; }
    let apiKey = "";
    try { const t = readFileSync(f, "utf8").trim(); apiKey = t.startsWith("{") ? JSON.parse(t).apiKey || "" : t; } catch (e) { console.warn("[compute] provider key not readable:", e.message); return null; }
    if (!apiKey) { console.warn("[compute] provider key file is empty"); return null; }
    return runpod({ apiKey, image: process.env.COMPUTE_IMAGE || "runpod/pytorch:3.1.0-cu1320-torch280-ubuntu2404", cloud: ["SECURE", "COMMUNITY"].includes(process.env.COMPUTE_CLOUD) ? process.env.COMPUTE_CLOUD : "AUTO", disk: Number(process.env.COMPUTE_DISK_GB || 40) });
  }
  console.warn(`[compute] unknown COMPUTE_PROVIDER "${which}"`);
  return null;
}
