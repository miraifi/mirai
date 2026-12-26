// JSON API. Everything is read from the chain (registry, Chainlink feeds, MIRAI contracts) — no sample data.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isAddress, getAddress } from "ethers";
import { config } from "./config.mjs";
import { blockNumber } from "./chain.mjs";
import { initRegistry, registryStats, directory, agentInfo, ownedBy, readNew } from "./registry.mjs";
import { initStocks, stocks } from "./stocks.mjs";
import { initPool, poolState, poolAgents, agentView, feed, knownAgentIds, cashbackInput } from "./pool.mjs";
import { computeCashback, cleanPaid, parseWeek, weekStartOf, PROGRAM_START, OWNER_CAP, WEEK_CAP, MIN_RUN, WEEK, ymd } from "./cashback.mjs";
import { handleInvite, initInvite } from "./invite.mjs";
import { initKeeper, keeperStatus } from "./keeper.mjs";
import { initOracleKeeper, oracleStatus } from "./oracle-keeper.mjs";
import { initBuybackKeeper, buybackStats } from "./buyback-keeper.mjs";
import { feesFlow } from "./fees-flow.mjs";
import { initFeeFeed } from "./fee-feed.mjs";
import { handleSeat } from "./seat.mjs";
import { handleSeat2, handleStock3, handleDraw } from "./vaults3.mjs";
import { initVaultKeeper, vaultKeeperStatus } from "./vault-keeper.mjs";
import { initFeeEngine, handleFeeEngine } from "./fee-engine.mjs";
import { initRecords, handleRecords, scoreOf } from "./records.mjs";
import { devlogFeed, feedHeaders } from "./devlog-feed.mjs";
import { handleV2 } from "./v2config.mjs";
import { initNames, handleNames } from "./names.mjs";
import { initDrip, handleDrip } from "./drip/index.mjs";
import { initX402, handleX402 } from "./x402/index.mjs";
import { initWork, handleWork, openJobs } from "./work/index.mjs";
import { initRepay } from "./work/repay.mjs";
import { initCompute, handleCompute } from "./compute/index.mjs";
import { initScoreAttest, handleScoreAttest } from "./score-attest.mjs";

// Lists and pages show the MIRAI Score (the public, recomputable one at /api/score); the lens contract's own number
// stays beside it as onchainScore. Sorting by "score" follows the MIRAI Score.
function withMirai(a) {
  let m = null; try { m = scoreOf(a.id); } catch {}
  return { ...a, onchainScore: a.score ?? 0, score: m?.score ?? 0, floor: m?.floor || "lot" };
}
function miraiList(list, sort) {
  const out = list.map(withMirai);
  if ((sort || "score") === "score") out.sort((x, y) => (y.score || 0) - (x.score || 0) || (y.repaid || 0) - (x.repaid || 0));
  return out;
}

let ROOT = "";
const head = { block: 0, at: 0 };
async function block() {
  if (Date.now() - head.at < 4000) return head.block;
  try { head.block = await blockNumber(); head.at = Date.now(); } catch {}
  return head.block;
}

let ASK = null;
export async function initApi({ dataDir, root }) {
  ROOT = root;
  await initRegistry(dataDir);
  initStocks();
  await initPool(dataDir);
  await initInvite(dataDir);
  await initKeeper();
  initVaultKeeper();
  initFeeEngine();
  initOracleKeeper().catch((e) => console.warn("[oracle]", e.message));
  initBuybackKeeper().catch((e) => console.warn("[buyback]", e.message));
  initFeeFeed();
  await initRecords(dataDir);
  await initDrip(dataDir);
  await initX402(dataDir);   // x402 facilitator, seller directory, x402 income for the score (M4)
  await initWork(dataDir);   // the work board (M7)
  initRepay();   // job advances repay themselves once the client has paid
  await initCompute(dataDir); // prepaid GPU hours: open price board + the ComputeDesk contract
  await initScoreAttest(dataDir); // the MIRAI Score on the ERC-8004 Reputation Registry (off without its key)
  await initNames(dataDir, { ownerOf: (id) => agentInfo(id)?.owner || "" });  // wallet profiles and agent pictures (one free signature)
  // Ask Mirai for the app (server/ask.mjs builds on the bot's private modules, so the public repo runs without it)
  ASK = await import("./ask.mjs").catch(() => null);
  ASK?.initAsk(dataDir);
}

const hits = new Map();
function limited(req) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  const now = Date.now(), w = hits.get(ip) || [];
  const recent = w.filter((t) => now - t < 60_000);
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 240;
}
const send = (res, code, obj, cache = "no-store") => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": cache, "x-content-type-options": "nosniff", "access-control-allow-origin": "*" }); res.end(JSON.stringify(obj)); };
const int = (v, d, lo = 0, hi = 1e9) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

// Fee cashback (server/cashback.mjs): this week so far and the week before, computed live from the pool's loan records,
// and the payouts the owner made by hand (data/cashback-paid.json). Team agents are never listed, not even as skipped.
async function cashback(q) {
  const inp = cashbackInput(), at = inp.now, cur = weekStartOf(at);
  const week = (w) => { const r = computeCashback({ ...inp, weekStart: w, now: at }); return { ...r, skipped: r.skipped.filter((s) => s.reason !== "team") }; };
  let paid = [];
  try { paid = cleanPaid(JSON.parse(await readFile(join(ROOT, "data", "cashback-paid.json"), "utf8"))); }
  catch (e) { if (e.code !== "ENOENT") console.warn("[cashback] data/cashback-paid.json:", e.message); }
  const out = { programStart: ymd(PROGRAM_START), caps: { owner: OWNER_CAP, week: WEEK_CAP, minRun: MIN_RUN }, now: at, current: week(cur), previous: week(cur - WEEK), paid };
  if (q.get("week")) out.week = week(parseWeek(q.get("week")));
  return out;
}

function tiers(list) {
  const t = { unproven: 0, started: 0, proven: 0, earned: 0, defaulted: 0, backer: 0 };
  for (const a of list) t[a.tier] = (t[a.tier] || 0) + 1;
  return t;
}
function sources(list) {
  const s = {};
  for (const a of list) if (!a.isSponsor || a.line) s[a.source || "none"] = (s[a.source || "none"] || 0) + 1;
  return s;
}

export async function handleApi(req, res, url) {
  const p = url.pathname;
  // x402 lives under /x402/* too: it claims only its own paths and has its own per-IP limits
  if (await handleX402(req, res, url, send)) return true;
  if (!p.startsWith("/api/") && p !== "/skill.md" && p !== "/llms.txt" && p !== "/devlog.xml") return false;
  if (limited(req)) { send(res, 429, { error: "slow down" }); return true; }
  const q = url.searchParams;
  const c = config();
  try {
    if (p === "/skill.md" || p === "/llms.txt") {
      const body = await readFile(join(ROOT, "public", "skill.md"), "utf8");
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" });
      res.end(body.replaceAll("{{ORIGIN}}", `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`));
      return true;
    }
    if (p === "/api/seat") { await handleSeat(req, res, url, send); return true; }
    if (p === "/api/seat2") { await handleSeat2(req, res, url, send); return true; }
    if (p === "/api/stock3") { await handleStock3(req, res, url, send); return true; }
    if (p === "/api/draw") { await handleDraw(req, res, url, send); return true; }
    if (p === "/api/vaults/keeper") { send(res, 200, vaultKeeperStatus); return true; }
    if (p === "/api/seat/oracle") { send(res, 200, oracleStatus); return true; }
    if (p === "/api/fees") { try { send(res, 200, await feesFlow()); } catch (e) { send(res, 502, { error: "chain read failed" }); } return true; }
    if (await handleFeeEngine(req, res, url, send)) return true;
    if (p === "/api/buyback") { try { send(res, 200, await buybackStats()); } catch (e) { send(res, 502, { error: "chain read failed" }); } return true; }
    if (p === "/api/status") { send(res, 200, { chainId: c.chainId, chainName: c.chainName, local: c.local, block: await block(), deployed: c.deployed, registry: registryStats().count, jobs: openJobs(), keeper: { on: keeperStatus.enabled, lowGas: keeperStatus.lowGas } }); return true; }
    if (p === "/api/stats") {
      const ps = poolState(), list = poolAgents();
      send(res, 200, { ...ps, tiers: tiers(list), sourcesCount: sources(list), registry: registryStats() });
      return true;
    }
    if (p === "/api/agents") {
      const all = miraiList(poolAgents({ filter: q.get("filter") || "all", q: q.get("q") || "", sort: q.get("sort") || "score" }), q.get("sort"));
      const off = int(q.get("offset"), 0), lim = int(q.get("limit"), 100, 1, 500);
      send(res, 200, { total: all.length, items: all.slice(off, off + lim) });
      return true;
    }
    let m;
    if ((m = p.match(/^\/api\/agent\/(\d{1,9})$/))) {
      const id = +m[1];
      const v = agentView(id);
      if (!v.owner && !v.inPool) { send(res, 200, { id, unknown: true }); return true; }
      let mirai = null; try { mirai = v.inPool ? scoreOf(id) : null; } catch {}
      send(res, 200, { ...v, mirai, activity: feed(400).filter((e) => e.agent === id || e.sponsor === id).slice(0, 40) });
      return true;
    }
    if (p === "/api/check") {
      const raw = q.get("agent"); const id = int(raw, -1, 0);
      if (raw == null || raw === "") { send(res, 400, { error: "missing agent id", use: "/api/check?agent=<agentId>" }); return true; }
      if (id < 0) { send(res, 400, { error: "agent id must be a whole number, 0 or more", agent: raw.slice(0, 40) }); return true; }
      const v = agentView(id);
      if (!v || (!v.owner && !v.inPool)) { send(res, 404, { error: "unknown agent", agent: id }); return true; }
      send(res, 200, { agent: id, name: v.name, owner: v.owner, inPool: v.inPool, score: v.score ?? 0, tier: v.tier ?? "unproven", miraiScore: (() => { try { return v.inPool ? scoreOf(id).score : 0; } catch { return 0; } })(), floor: (() => { try { return v.inPool ? scoreOf(id).floor : "lot"; } catch { return "lot"; } })(), loansRepaid: v.repaidN ?? 0, repaidUsdg: v.repaid ?? 0, late: v.late ?? 0, defaulted: Boolean(v.defaulted), line: v.line ?? 0, owed: v.out ?? 0, source: v.source ?? "none", block: poolState().block, chainId: c.chainId });
      return true;
    }
    if (p === "/api/activity") { send(res, 200, { deployed: c.deployed, items: feed(int(q.get("limit"), 20, 1, 200), q.get("kind") || "") }); return true; }
    if (p === "/api/directory") {
      send(res, 200, directory({ q: q.get("q") || "", origin: q.get("origin") || "", x402: q.get("x402") === "1", offset: int(q.get("offset"), 0), limit: int(q.get("limit"), 48, 1, 200) }));
      return true;
    }
    if (p === "/api/registry") { send(res, 200, registryStats()); return true; }
    if (p === "/api/stocks") { send(res, 200, { ...stocks(), vault: c.contracts.stockVault3 || c.contracts.stockVault || "", live: Boolean(c.contracts.stockVault3 || c.contracts.stockVault) }); return true; }
    if (p === "/api/owned") {
      const a = q.get("addr") || "";
      if (!isAddress(a)) { send(res, 400, { error: "addr" }); return true; }
      const addr = getAddress(a);
      const fresh = (q.get("new") || "").split(",").filter((x) => /^\d{1,9}$/.test(x)).map(Number);
      if (fresh.length) await readNew(fresh);
      const reg = ownedBy(addr).map((x) => agentView(x.id));
      const extra = knownAgentIds().filter((id) => !reg.some((r) => r.id === id) && (agentInfo(id)?.owner || "").toLowerCase() === addr.toLowerCase()).map(agentView);
      send(res, 200, { addr, items: [...reg, ...extra].map((a) => (a.inPool ? withMirai(a) : a)) });
      return true;
    }
    if (p === "/api/cashback") {
      if (q.get("week")) { try { parseWeek(q.get("week")); } catch { send(res, 400, { error: "week must be YYYY-MM-DD" }); return true; } }
      send(res, 200, await cashback(q), "public, max-age=15");
      return true;
    }
    if (p === "/devlog.xml") { const j = JSON.parse(await readFile(join(ROOT, "data", "devlog.json"), "utf8").catch(() => "[]")); res.writeHead(200, feedHeaders); res.end(req.method === "HEAD" ? undefined : devlogFeed(j)); return true; }
    if (p === "/api/devlog") { const j = JSON.parse(await readFile(join(ROOT, "data", "devlog.json"), "utf8").catch(() => "[]")); send(res, 200, { items: j }); return true; }
    if (p === "/api/board") {
      const list = miraiList(poolAgents({ sort: q.get("sort") || "score" }), q.get("sort"));
      const off = int(q.get("offset"), 0), lim = int(q.get("limit"), 50, 1, 200);
      send(res, 200, { chainId: c.chainId, block: poolState().block, totals: poolState().totals, tiers: tiers(list), sources: sources(list), registry: registryStats(), activity: feed(20), total: list.length, offset: off, agents: list.slice(off, off + lim) });
      return true;
    }
    if (p === "/api/invite" && req.method === "POST") return handleInvite(req, res, send);
    if (await handleRecords(req, res, url, send)) return true;
    if (await handleV2(req, res, url, send)) return true;
    if (await handleDrip(req, res, url, send)) return true;
    if (await handleWork(req, res, url, send)) return true;
    if (await handleCompute(req, res, url, send)) return true;
    if (await handleScoreAttest(req, res, url, send)) return true;
    if (await handleNames(req, res, url, send)) return true;
    if (ASK && (await ASK.handleAsk(req, res, url, send))) return true;
    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error("[api]", p, e);
    send(res, 500, { error: "internal" });
  }
  return true;
}
