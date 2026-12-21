// Directory of every ERC-8004 agent on the chain, read straight from the identity registry (ids are sequential).
// Owners + agentURI come in multicall batches; registration files (name, description, x402) are fetched slowly in the
// background and cached in data/registry.json. Nothing here is invented: an agent we could not read shows its id only.
import { Interface } from "ethers";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.mjs";
import { multicall, withRpc, isRevert } from "./chain.mjs";

const REG = new Interface([
  "function ownerOf(uint256) view returns (address)",
  "function tokenURI(uint256) view returns (string)",
  "function getAgentWallet(uint256) view returns (address)",
]);
let FILE = "";
const S = { count: 0, scannedAt: 0, agents: {}, block: 0 };
let busy = false, dirty = false;

export async function initRegistry(dataDir) {
  FILE = join(dataDir, `registry-${config().chainId}.json`);
  try { Object.assign(S, JSON.parse(await readFile(FILE, "utf8"))); } catch {}
  // a rehearsal on a copy of the chain reads only the agents it asks for: the full scan would ask the public node 28,000 times
  if (config().local && process.env.REGISTRY_SCAN === "0") { S.count ||= 1_000_000; return; }
  loop();
  setInterval(loop, 60_000).unref();
  setInterval(fetchMeta, 4_000).unref();
  setInterval(save, 20_000).unref();
}

async function save() {
  if (!dirty || !FILE) return;
  dirty = false;
  await writeFile(FILE + ".tmp", JSON.stringify(S)).then(() => rename(FILE + ".tmp", FILE)).catch((e) => console.warn("[registry] could not save:", e.message));
}

async function exists(id) {
  const reg = config().contracts.registry;
  try { await withRpc((p) => p.call({ to: reg, data: REG.encodeFunctionData("ownerOf", [id]) })); return true; }
  catch (e) { if (isRevert(e)) return false; throw e; }
}

async function findCount() {
  let lo = S.count || 0;
  if (lo && !(await exists(lo))) lo = 0;
  let step = 64, hi = lo + step;
  while (await exists(hi)) { lo = hi; step *= 2; hi = lo + step; if (step > 1 << 20) break; }
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (await exists(m)) lo = m; else hi = m; }
  return lo;
}

// An agent registered a moment ago, read at once instead of at the next pass, so its owner sees it right away.
const askedAt = new Map();
export async function readNew(ids) {
  const now = Date.now(), reg = config().contracts.registry;
  const todo = ids.filter((id) => Number.isInteger(id) && id > 0 && id <= S.count + 5000 && !S.agents[id] && now - (askedAt.get(id) || 0) > 2500).slice(0, 3);
  if (!todo.length || !reg) return;
  if (askedAt.size > 500) askedAt.clear();
  todo.forEach((id) => askedAt.set(id, now));
  try {
    const res = await multicall(todo.flatMap((id) => [{ target: reg, iface: REG, fn: "ownerOf", args: [id] }, { target: reg, iface: REG, fn: "tokenURI", args: [id] }]));
    todo.forEach((id, j) => { if (!res[2 * j]?.ok) return; add(id, res[2 * j].value[0], res[2 * j + 1]?.ok ? String(res[2 * j + 1].value[0]) : ""); S.count = Math.max(S.count, id); });
  } catch (e) { console.warn("[registry] new agent", e.shortMessage || e.message); }
}
function add(id, owner, uri) {
  S.agents[id] = { o: owner, u: uri.length > 4096 && uri.startsWith("data:") ? uri.slice(0, 4096) : uri, src: originOf(uri) };
  if (uri.startsWith("data:")) applyMeta(id, parseData(uri));
  dirty = true;
}

async function loop() {
  const c = config();
  if (busy || !c.contracts.registry) return;
  busy = true;
  try {
    const n = await findCount();
    const todo = [];
    for (let id = n; id >= 0; id--) if (!S.agents[id]) todo.push(id);
    // newest first, 60 ids (120 calls) per batch
    for (let i = 0; i < todo.length; i += 60) {
      const ids = todo.slice(i, i + 60);
      const res = await multicall(ids.flatMap((id) => [
        { target: c.contracts.registry, iface: REG, fn: "ownerOf", args: [id] },
        { target: c.contracts.registry, iface: REG, fn: "tokenURI", args: [id] },
      ]), 120);
      ids.forEach((id, j) => {
        const o = res[2 * j], u = res[2 * j + 1];
        if (!o?.ok) return;
        add(id, o.value[0], u?.ok ? String(u.value[0]) : "");
      });
      S.count = Math.max(S.count, ...ids);
      dirty = true;
    }
    S.count = n;
    S.scannedAt = Date.now();
    // refresh owners of the newest 2,000 every pass (transfers happen; old ones refresh slowly)
    const ref = [];
    for (let id = n; id >= Math.max(0, n - 2000); id--) ref.push(id);
    const off = Math.floor((Date.now() / 60000) % Math.ceil(n / 2000)) * 2000;
    for (let id = Math.max(0, n - 2000 - off); id >= Math.max(0, n - 4000 - off); id--) ref.push(id);
    const ow = await multicall(ref.map((id) => ({ target: c.contracts.registry, iface: REG, fn: "ownerOf", args: [id] })), 400);
    ref.forEach((id, j) => { if (ow[j]?.ok && S.agents[id] && S.agents[id].o !== ow[j].value[0]) { S.agents[id].o = ow[j].value[0]; dirty = true; } });
  } catch (e) { console.warn("[registry]", e.shortMessage || e.message); }
  finally { busy = false; }
}

function originOf(uri) {
  if (!uri) return "";
  if (uri.startsWith("data:")) return "on-chain";
  if (uri.startsWith("ipfs://")) return "ipfs";
  try { return new URL(uri).hostname.replace(/^www\./, ""); } catch { return "other"; }
}
function parseData(uri) {
  try {
    const i = uri.indexOf(",");
    const head = uri.slice(5, i), body = uri.slice(i + 1);
    const txt = head.includes("base64") ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
    return JSON.parse(txt);
  } catch { return null; }
}
const clean = (s, n) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n) : "");
function applyMeta(id, j) {
  const a = S.agents[id];
  if (!a) return;
  a.m = Date.now();
  if (!j || typeof j !== "object") { a.mf = 1; return; }
  a.n = clean(j.name, 48);
  a.d = clean(j.description, 220);
  const svc = Array.isArray(j.services) ? j.services : Array.isArray(j.endpoints) ? j.endpoints : [];
  a.s = svc.map((x) => clean(x?.name || x?.type, 24)).filter(Boolean).slice(0, 6);
  a.x = Boolean(j.x402Support || j.x402support || j.x402);
  dirty = true;
}

let inflight = 0;
async function fetchMeta() {
  const ids = Object.keys(S.agents).map(Number).sort((a, b) => b - a);
  const now = Date.now();
  for (const id of ids) {
    if (inflight >= 6) return;
    const a = S.agents[id];
    if (!a.u || a.u.startsWith("data:")) continue;
    if (a.m && (!a.mf || now - a.m < 86_400_000)) continue;
    if (a.busy) continue;
    a.busy = true; inflight++;
    const url = a.u.startsWith("ipfs://") ? "https://ipfs.io/ipfs/" + a.u.slice(7) : a.u;
    get(url).then((j) => applyMeta(id, j)).catch(() => { a.m = Date.now(); a.mf = 1; dirty = true; }).finally(() => { delete a.busy; inflight--; });
  }
}
async function get(url) {
  if (!/^https:\/\//.test(url)) throw new Error("scheme");
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ac.signal, redirect: "follow", headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 262144) throw new Error("big");
    return JSON.parse(buf.toString("utf8"));
  } finally { clearTimeout(t); }
}

// ── views ──
export function registryStats() {
  const origins = {};
  let named = 0, x402 = 0;
  for (const a of Object.values(S.agents)) { const k = a.src || "none"; origins[k] = (origins[k] || 0) + 1; if (a.n) named++; if (a.x) x402++; }
  const top = Object.entries(origins).sort((a, b) => b[1] - a[1]);
  return { count: S.agents[0] ? S.count + 1 : S.count, lastId: S.count, indexed: Object.keys(S.agents).length, named, x402, scannedAt: S.scannedAt, origins: top.slice(0, 18), otherOrigins: top.slice(18).reduce((s, [, n]) => s + n, 0) };
}
export const agentInfo = (id) => {
  const a = S.agents[id];
  return a ? { id: +id, owner: a.o, uri: a.u?.startsWith("data:") ? "data:" : a.u, origin: a.src, name: a.n || "", description: a.d || "", services: a.s || [], x402: Boolean(a.x) } : null;
};
export function directory({ q = "", origin = "", x402 = false, owner = "", offset = 0, limit = 48 } = {}) {
  const ql = q.toLowerCase().trim();
  const own = owner.toLowerCase();
  const out = [];
  for (let id = S.count; id >= 0; id--) {
    const a = S.agents[id];
    if (!a) continue;
    if (origin && (a.src || "none") !== origin) continue;
    if (x402 && !a.x) continue;
    if (own && a.o.toLowerCase() !== own) continue;
    if (ql && !(String(id) === ql || (a.n || "").toLowerCase().includes(ql) || (a.src || "").includes(ql) || a.o.toLowerCase() === ql)) continue;
    out.push(id);
  }
  return { total: out.length, items: out.slice(offset, offset + limit).map(agentInfo) };
}
export const ownedBy = (addr) => directory({ owner: addr, limit: 200 }).items;
