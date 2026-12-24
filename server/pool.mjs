// Indexer for MIRAI's own contracts. Reads pool events from the deploy block in chunks, keeps a compact state in
// data/pool-<chain>.json, and asks the lens contract for scores. Before the contracts are deployed every view is empty.
import { Interface } from "ethers";
import { readFile, writeFile, rename } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";
import { withRpc, getLogs, multicall, blockNumber } from "./chain.mjs";
import { agentInfo } from "./registry.mjs";
import { sponsorIds, stopText, SEAT2, STOCK3, SEAT_STOP, STOCK_STOP } from "./vaults3.mjs";
import { v2Config } from "./v2config.mjs";

const ABI_DIR = fileURLToPath(new URL("../contracts/abi/", import.meta.url));
const abi = (n) => { const f = ABI_DIR + n + ".json"; return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : []; };
let POOL, LENS, TREAS, STOCKV, SEATV, BOND;
const loadAbis = () => { POOL = new Interface(abi("MiraiPool")); LENS = new Interface(abi("MiraiLens")); TREAS = new Interface(abi("TreasurySponsor")); STOCKV = new Interface(abi("StockVault")); SEATV = new Interface(abi("SeatVault")); BOND = new Interface(abi("InviteBond")); };

const LANE_ID = new Interface(["function sponsorId() view returns (uint256)"]);
let laneRead = "";
const USD = (v) => Number(v) / 1e6;
let FILE = "";
const STATE_V = 2;
const fresh = () => ({ v: STATE_V, chainId: 0, pool: "", block: 0, agents: {}, sponsors: {}, loans: {}, feed: [], totals: { lent: 0, repaid: 0, written: 0, repaidN: 0, defaults: 0, fees: 0, lenderLoss: 0, deposits: 0 }, times: {}, scores: {}, params: null, stats: null, sources: {} });
let S = fresh();
let busy = false;

export async function initPool(dataDir) {
  loadAbis();
  FILE = join(dataDir, `pool-${config().chainId}.json`);
  try { const j = JSON.parse(await readFile(FILE, "utf8")); if (j.pool === config().contracts.pool) S = { ...fresh(), ...j, v: STATE_V }; } catch {}
  tick();
  setInterval(tick, config().local ? 4000 : 15000).unref();
}
const save = () => writeFile(FILE + ".tmp", JSON.stringify(S)).then(() => rename(FILE + ".tmp", FILE)).catch((e) => console.warn("[pool] could not save:", e.message));

async function ts(block) {
  if (S.times[block]) return S.times[block];
  const b = await withRpc((p) => p.getBlock(block));
  S.times[block] = b?.timestamp || 0;
  const keys = Object.keys(S.times);
  if (keys.length > 4000) for (const k of keys.slice(0, keys.length - 3000)) delete S.times[k];
  return S.times[block];
}
const A = (raw) => { const id = Number(raw); return (S.agents[id] ||= { id, sponsor: -1, line: 0, out: 0, loans: 0, repaidN: 0, repaid: 0, qualified: 0, dollarDays: 0, late: 0, defaulted: false, firstLineAt: 0, lastRepaidAt: 0, lastBorrowAt: 0, open: [], days: {} }); };
const SP = (raw) => { const id = Number(raw); return (S.sponsors[id] ||= { id, owner: "", staked: 0, vouched: 0, children: [], defaultsBacked: 0, fees: 0, enrolledAt: 0, kind: "sponsor" }); };
const pushFeed = (e) => { S.feed.unshift(e); if (S.feed.length > 400) S.feed.length = 400; };

async function apply(ev) {
  const a = ev.args, t = await ts(ev.blockNumber);
  const base = { block: ev.blockNumber, t, tx: ev.tx };
  switch (ev.name) {
    case "Deposited": S.totals.deposits += USD(a.assets); pushFeed({ ...base, k: "deposit", amount: USD(a.assets), who: a.receiver }); break;
    case "Withdrawn": S.totals.deposits -= USD(a.assets); pushFeed({ ...base, k: "withdraw", amount: USD(a.assets), who: a.receiver }); break;
    case "RootEnrolled": { const s = SP(a.sponsorId); s.owner = a.owner; s.staked += USD(a.assets); s.enrolledAt = t; pushFeed({ ...base, k: "backer", sponsor: +a.sponsorId.toString(), amount: USD(a.assets) }); break; }
    case "StakeAdded": SP(a.sponsorId).staked += USD(a.assets); break;
    case "StakeRemoved": SP(a.sponsorId).staked -= USD(a.assets); break;
    case "Vouched": {
      const ag = A(a.agentId), s = SP(a.sponsorId);
      ag.sponsor = +a.sponsorId.toString(); ag.line = USD(a.newLine); if (!ag.firstLineAt) ag.firstLineAt = t;
      if (!s.children.includes(ag.id)) s.children.push(ag.id);
      s.vouched += USD(a.amount);
      pushFeed({ ...base, k: "line", agent: ag.id, sponsor: s.id, amount: USD(a.newLine) });
      break;
    }
    case "Unvouched": { const ag = A(a.agentId); ag.line = USD(a.newLine); SP(a.sponsorId).vouched -= USD(a.amount); break; }
    case "Left": { const ag = A(a.agentId); ag.line = 0; const s = SP(a.sponsorId); s.children = s.children.filter((x) => x !== ag.id); ag.sponsor = -1; pushFeed({ ...base, k: "left", agent: ag.id, sponsor: s.id }); break; }
    case "Borrowed": {
      const id = a.loanId.toString(), ag = A(a.agentId);
      S.loans[id] = { id: +id, agent: ag.id, sponsor: +a.sponsorId.toString(), principal: USD(a.principal), fee: USD(a.fee), term: Number(a.term), dueAt: Number(a.dueAt), at: t, status: "open", owner: (agentInfo(ag.id) || {}).owner || "", to: a.to };
      ag.out += USD(a.principal); ag.loans++; ag.open.push(+id); ag.lastBorrowAt = t;
      S.totals.lent += USD(a.principal); S.totals.written++;
      pushFeed({ ...base, k: "borrow", agent: ag.id, loan: +id, amount: USD(a.principal), fee: USD(a.fee), due: Number(a.dueAt) });
      break;
    }
    case "Repaid": {
      const id = a.loanId.toString(), ag = A(a.agentId), L = S.loans[id];
      const P = USD(a.principal), F = USD(a.fee);
      if (L) { L.status = "repaid"; L.repaidAt = t; L.late = Boolean(a.late); L.payer = a.payer; L.repayTx = ev.tx; const held = Math.min(t - L.at, L.term); ag.dollarDays += P * held / 86400; if (t - L.at >= 7 * 86400) ag.qualified++; }
      ag.out = Math.max(0, ag.out - P); ag.repaidN++; ag.repaid += P + F; ag.lastRepaidAt = t; if (a.late) ag.late++;
      ag.open = ag.open.filter((x) => x !== +id);
      const day = Math.floor(t / 86400); ag.days[day] = (ag.days[day] || 0) + 1;
      for (const k of Object.keys(ag.days)) if (+k < day - 30) delete ag.days[k];
      S.totals.repaid += P + F; S.totals.repaidN++; S.totals.fees += F;
      pushFeed({ ...base, k: "repaid", agent: ag.id, loan: +id, amount: P + F, fee: F, late: Boolean(a.late) });
      break;
    }
    case "Defaulted": {
      const id = a.loanId.toString(), ag = A(a.agentId), L = S.loans[id], s = SP(a.sponsorId);
      if (L) { L.status = "defaulted"; L.defaultedAt = t; }
      ag.defaulted = true; ag.out = Math.max(0, ag.out - (L?.principal || 0)); ag.open = ag.open.filter((x) => x !== +id);
      s.defaultsBacked++; S.totals.defaults++;
      pushFeed({ ...base, k: "default", agent: ag.id, sponsor: s.id, loan: +id, amount: USD(a.owed) });
      break;
    }
    case "SponsorFeesClaimed": SP(a.sponsorId).fees += USD(a.amount); break;
    case "SponsorHookSet": SP(a.sponsorId).hook = a.hook; pushFeed({ ...base, k: "hook", sponsor: +a.sponsorId.toString(), hook: a.hook }); break;
    case "SponsorMaxTermSet": SP(a.sponsorId).maxTerm = Number(a.maxTerm); break;
  }
}

async function tick() {
  const c = config();
  if (busy || !c.deployed || !POOL.fragments.length) return;
  busy = true;
  try {
    if (S.pool !== c.contracts.pool || S.chainId !== c.chainId) { S = fresh(); S.pool = c.contracts.pool; S.chainId = c.chainId; S.block = Math.max(0, c.fromBlock - 1); }
    // the head comes from the node that serves the logs (another node can be a few blocks ahead), minus a small margin
    const head = (await withRpc((p) => p.getBlockNumber(), { logs: true })) - 3;
    try { S.headT = (await withRpc((p) => p.getBlock(head)))?.timestamp || S.headT; } catch {}
    if (head > S.block) {
      const to = Math.min(head, S.block + c.logsChunk * 20);
      const evs = await getLogs({ address: c.contracts.pool, iface: POOL, from: S.block + 1, to });
      evs.sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
      for (const e of evs) await apply(e);
      S.block = to;
    }
    // views: params, pool stats, scores for every agent we know
    const ids = Object.keys(S.agents).map(Number);
    const calls = [
      { target: c.contracts.pool, iface: POOL, fn: "getParams" },
      { target: c.contracts.lens, iface: LENS, fn: "poolStats" },
      ...ids.map((id) => ({ target: c.contracts.lens, iface: LENS, fn: "score", args: [id] })),
    ];
    const r = await multicall(calls, 300);
    if (r[0]?.ok) S.params = plain(r[0].value[0]);
    if (r[1]?.ok) S.stats = plain(r[1].value[0] ?? r[1].value);
    ids.forEach((id, i) => { if (r[i + 2]?.ok) S.scores[id] = Number(r[i + 2].value[0]); });
    if (c.contracts.treasury) { const tr = await multicall([{ target: c.contracts.treasury, iface: TREAS, fn: "sponsorId" }]); if (tr[0]?.ok) S.sources.treasury = Number(tr[0].value[0]); }
    // room for new treasury first lines: free stake must cover the $5 line plus the fee a 30-day loan locks,
    // and the weekly cap must have room. The Start page closes the treasury lane at 0 slots.
    if (c.contracts.treasury && S.sources.treasury >= 0) {
      const tid = S.sources.treasury;
      const rr = await multicall([
        { target: c.contracts.pool, iface: POOL, fn: "free", args: [tid] },
        { target: c.contracts.treasury, iface: TREAS, fn: "treasuryParams" },
        { target: c.contracts.treasury, iface: TREAS, fn: "epochRoom" },
      ]);
      if (rr[0]?.ok && rr[1]?.ok && rr[2]?.ok) {
        const free = USD(rr[0].value[0]), tp = rr[1].value[0], fl = USD(tp.firstLineAmount), room = USD(rr[2].value[1]);
        const feeBps = Number(S.params?.feeBps ?? 100), maxTerm = Number(S.params?.maxTerm ?? 2592000);
        const need = fl + Math.ceil(fl * 1e6 * feeBps * maxTerm / (1e4 * 2592000)) / 1e6;
        S.treasuryRoom = { free, firstLine: fl, need, weekRoom: room, slots: fl > 0 ? Math.max(0, Math.min(Math.floor(free / need + 1e-9), Math.floor(room / fl + 1e-9))) : 0 };
      }
    }
    if (c.contracts.stockVault) { const sv = await multicall([{ target: c.contracts.stockVault, iface: STOCKV, fn: "sponsorId" }]); if (sv[0]?.ok) S.sources.stock = Number(sv[0].value[0]); }
    if (c.contracts.seatVault) { const se = await multicall([{ target: c.contracts.seatVault, iface: SEATV, fn: "sponsorId" }]); if (se[0]?.ok) S.sources.seat = Number(se[0].value[0]); }
    // the Ethos lane is a backer too (the score counts it like the other protocol roots); its id never changes
    const lane = v2Config().addresses.ethosLane;
    if (lane && laneRead !== lane) { const el = await multicall([{ target: lane, iface: LANE_ID, fn: "sponsorId" }]); if (el[0]?.ok) { S.sources.ethos = Number(el[0].value[0]); laneRead = lane; } }
    await vaultLimits(c);
    await enrich(c);
    await save();
  } catch (e) { console.warn("[pool]", e.shortMessage || e.message); }
  finally { busy = false; }
}
// Lines of the third-generation vaults: the vault decides at every loan what may be drawn (price, cover, late loans…),
// so what is free on them is the vault's answer, not line minus loans.
async function vaultLimits(c) {
  S.limits ||= {};
  if (!c.contracts.seatVault2 && !c.contracts.stockVault3) return;
  const v = await sponsorIds();
  S.sources.seat2 = v.seat; S.sources.stock3 = v.stock;
  const own = Object.values(S.agents).filter((a) => a.line > 0 && a.sponsor >= 0 && (a.sponsor === v.seat || a.sponsor === v.stock));
  const r = await multicall(own.map((a) => (a.sponsor === v.seat ? { target: c.contracts.seatVault2, iface: SEAT2, fn: "drawable", args: [a.id] } : { target: c.contracts.stockVault3, iface: STOCK3, fn: "drawable", args: [a.id] })), 200);
  const next = {};
  own.forEach((a, i) => {
    if (!r[i]?.ok) { if (S.limits[a.id]) next[a.id] = S.limits[a.id]; return; }
    const kind = a.sponsor === v.seat ? "seat" : "stock", stop = (kind === "seat" ? SEAT_STOP : STOCK_STOP)[Number(r[i].value[1])] || "none";
    next[a.id] = { available: USD(r[i].value[0]), stop, why: stopText(kind, stop) };
  });
  S.limits = next;
}
// Fields read from the pool's own views: the owner when the loan was taken (loans().borrowerOwner), each root's hook,
// max term and free stake (sponsorInfo), and for old repayments the payer from the transaction's Repaid log.
async function enrich(c) {
  const need = Object.values(S.loans).filter((l) => !l.ownerFromChain).slice(0, 200);
  if (need.length) {
    const r = await multicall(need.map((l) => ({ target: c.contracts.pool, iface: POOL, fn: "loans", args: [l.id] })), 200);
    need.forEach((l, i) => { const v = r[i]?.ok && (r[i].value[0] ?? r[i].value); if (v) { l.owner = v.borrowerOwner; l.defaultableAt = Number(v.defaultableAt); l.ownerFromChain = true; } });
  }
  const ids = Object.keys(S.sponsors).map(Number);
  if (ids.length) {
    const r = await multicall(ids.map((id) => ({ target: c.contracts.pool, iface: POOL, fn: "sponsorInfo", args: [id] })), 200);
    ids.forEach((id, i) => { const v = r[i]?.ok && (r[i].value[0] ?? r[i].value); if (v) Object.assign(S.sponsors[id], { hook: v.hook === "0x0000000000000000000000000000000000000000" ? "" : v.hook, maxTerm: Number(v.maxTerm), free: USD(v.free), backing: USD(v.backing), unclaimed: USD(v.unclaimedFees) }); });
  }
  for (const e of S.feed.filter((e) => e.k === "repaid" && e.tx && S.loans[e.loan] && !S.loans[e.loan].payer).slice(0, 10)) {
    try {
      const rc = await withRpc((p) => p.getTransactionReceipt(e.tx));
      for (const lg of rc?.logs || []) { try { const d = POOL.parseLog(lg); if (d?.name === "Repaid" && d.args.loanId.toString() === String(e.loan)) S.loans[e.loan].payer = d.args.payer; } catch {} }
    } catch {}
  }
}
const plain = (r) => { if (typeof r === "bigint") return r.toString(); if (r && typeof r.toObject === "function") { try { const o = r.toObject(); if (Object.keys(o).length) { for (const k in o) o[k] = plain(o[k]); return o; } } catch {} } if (Array.isArray(r)) return r.map(plain); return r; };

// ── views ──
const now = () => S.headT || Math.floor(Date.now() / 1000);
function sourceOf(sponsorId) {
  const s = S.sources;
  if (sponsorId == null || sponsorId < 0) return "none";
  if (sponsorId === s.treasury) return "treasury";
  if (sponsorId === s.stock || sponsorId === s.stock3) return "stock";
  if (sponsorId === s.seat || sponsorId === s.seat2) return "seat";
  return "sponsor";
}
export function tierOf(ag, score) {
  if (ag.defaulted) return "defaulted";
  const backed = ag.repaidN;
  if (backed >= 3 && ag.late === 0 && ag.firstLineAt && now() - ag.firstLineAt >= 14 * 86400) return score >= 300 ? "earned" : "proven";
  if (backed >= 1) return "started";
  return "unproven";
}
// where a loan on this line is taken: "" = the pool itself, else the vault to call draw() on
const drawVia = (sponsorId) => { const s = S.sources, c = config().contracts; return sponsorId == null || sponsorId < 0 ? "" : sponsorId === s.seat2 ? c.seatVault2 : sponsorId === s.stock3 ? c.stockVault3 : ""; };
export function agentView(id) {
  const ag = S.agents[id];
  const info = agentInfo(id) || { id: +id, name: "", owner: "" };
  if (!ag) return { ...info, inPool: false };
  const score = S.scores[id] ?? 0;
  const d0 = Math.floor(now() / 86400);
  const r7 = Array.from({ length: 7 }, (_, i) => ag.days[d0 - 6 + i] || 0);
  return { ...info, now: now(), inPool: true, isSponsor: Boolean(S.sponsors[id]), sponsor: ag.sponsor, sponsorName: ag.sponsor >= 0 ? (agentInfo(ag.sponsor) || {}).name || "" : "", source: sourceOf(ag.sponsor), line: ag.line, out: ag.out, available: Math.min(Math.max(0, ag.line - ag.out), drawVia(ag.sponsor) ? S.limits?.[id]?.available ?? 0 : Infinity), ...(drawVia(ag.sponsor) ? { via: drawVia(ag.sponsor), hold: S.limits?.[id]?.why || "" } : {}), loans: ag.loans, repaidN: ag.repaidN, repaid: ag.repaid, qualified: ag.qualified, dollarDays: Math.round(ag.dollarDays), late: ag.late, defaulted: ag.defaulted, firstLineAt: ag.firstLineAt, lastRepaidAt: ag.lastRepaidAt, open: ag.open.map((l) => S.loans[l]).filter(Boolean), score, tier: tierOf(ag, score), r7 };
}
// The team's own agents: its test agents and the agents it runs itself. Public totals count them so a page never passes
// them off as outside agents. Only ids are read (the fleet's state.json holds no keys); the list stays on the server.
const TEAM_TESTS = [25754, 26714, 28489];
let teamCache = { at: 0, ids: new Set(TEAM_TESTS) };
export function teamIds() {
  const t = Math.floor(Date.now() / 1000);
  if (t - teamCache.at < 300) return teamCache.ids;
  const ids = new Set(TEAM_TESTS);
  for (const f of [process.env.FLEET_STATE, join(process.cwd(), ".fleet/state.json"), join(process.env.HOME || "/nonexistent", ".config/mirai/fleet/state.json")]) {
    if (!f || !existsSync(f)) continue;
    try { for (const v of Object.values(JSON.parse(readFileSync(f, "utf8")))) if (Number(v?.id) > 0) ids.add(Number(v.id)); } catch {}
  }
  teamCache = { at: t, ids };
  return ids;
}
export function poolState() {
  const c = config();
  const openLoans = Object.values(S.loans).filter((l) => l.status === "open");
  const overdue = openLoans.filter((l) => l.dueAt < now()).length;
  return { deployed: c.deployed, block: S.block, totals: S.totals, agents: Object.keys(S.agents).length, team: Object.keys(S.agents).filter((id) => teamIds().has(Number(id))).length, sponsors: Object.keys(S.sponsors).length, onLoan: openLoans.reduce((s, l) => s + l.principal, 0), openLoans: openLoans.length, overdue, params: S.params, stats: S.stats, sources: S.sources, treasury: S.treasuryRoom || null };
}
export function poolAgents({ filter = "all", q = "", sort = "score" } = {}) {
  let list = Object.keys(S.agents).map((id) => agentView(id));
  for (const s of Object.values(S.sponsors)) if (!S.agents[s.id]) list.push({ ...(agentInfo(s.id) || { id: s.id, name: "" }), inPool: true, isSponsor: true, staked: s.staked, vouched: s.vouched, children: s.children.length, defaultsBacked: s.defaultsBacked, source: sourceOf(s.id) === "none" ? "root" : sourceOf(s.id), score: S.scores[s.id] ?? 0, tier: "backer" });
  list.forEach((x) => { const s = S.sponsors[x.id]; if (s) Object.assign(x, { isSponsor: true, staked: s.staked, vouched: s.vouched, children: s.children.length, defaultsBacked: s.defaultsBacked }); });
  // lists mark the team's own agents (the same ids the team count in poolState uses), so a ranking never shows them as outside agents
  const team = teamIds();
  list.forEach((x) => { x.team = team.has(Number(x.id)); });
  if (filter === "agents") list = list.filter((x) => !x.isSponsor || x.line);
  if (filter === "sponsors") list = list.filter((x) => x.isSponsor);
  if (filter === "defaulted") list = list.filter((x) => x.defaulted);
  if (filter === "borrowing") list = list.filter((x) => x.out > 0);
  const ql = q.toLowerCase().trim();
  if (ql) list = list.filter((x) => String(x.id) === ql || (x.name || "").toLowerCase().includes(ql));
  const key = { score: (x) => x.score || 0, repaid: (x) => x.repaid || 0, loans: (x) => x.repaidN || 0, newest: (x) => x.id }[sort] || ((x) => x.score || 0);
  list.sort((a, b) => key(b) - key(a) || a.id - b.id);
  return list;
}
export const feed = (limit = 30, kind = "") => S.feed.filter((e) => !kind || e.k === kind).slice(0, limit).map((e) => ({ ...e, agentName: e.agent != null ? (agentInfo(e.agent) || {}).name || "" : "", sponsorName: e.sponsor != null ? (agentInfo(e.sponsor) || {}).name || "" : "" }));
export const sponsorView = (id) => S.sponsors[id] || null;
// what the keeper (server/keeper.mjs) needs: open loans, defaulted agents, treasury lines with no loan open
export function keeperView() {
  const tid = S.sources?.treasury ?? -1;
  const agents = Object.values(S.agents);
  return {
    now: now(),
    grace: Number(S.params?.grace ?? 259200),
    loans: Object.values(S.loans).filter((l) => l.status === "open"),
    defaulted: agents.filter((a) => a.defaulted).map((a) => a.id),
    treasuryId: tid,
    treasuryLines: tid >= 0 ? agents.filter((a) => a.sponsor === tid && a.line > 0 && a.out === 0).map((a) => a.id) : [],
  };
}
// one backer's lines and loans, for the vaults' upkeep (vault-keeper.mjs)
export function linesUnder(sponsorId) {
  const id = Number(sponsorId);
  return {
    now: now(),
    loans: Object.values(S.loans).filter((l) => l.sponsor === id).map((l) => ({ id: l.id, agent: l.agent, status: l.status })),
    agents: Object.values(S.agents).filter((a) => a.sponsor === id && a.line > 0).map((a) => ({ id: a.id, line: a.line, out: a.out })),
  };
}
export const knownAgentIds = () => Object.keys(S.agents).map(Number);

// Everything the MIRAI Score needs, as public data (served at /api/snapshot so anyone can recompute).
export function snapshot() {
  const agents = {};
  for (const [id, a] of Object.entries(S.agents)) agents[id] = { owner: (agentInfo(id) || {}).owner || "", sponsor: a.sponsor, line: a.line, out: a.out, loans: a.loans, repaidN: a.repaidN, late: a.late, defaulted: a.defaulted, firstLineAt: a.firstLineAt };
  const sponsors = {};
  for (const [id, x] of Object.entries(S.sponsors)) sponsors[id] = { owner: x.owner, enrolledAt: x.enrolledAt, staked: x.staked, vouched: x.vouched, children: x.children, defaultsBacked: x.defaultsBacked, fees: x.fees, hook: x.hook || "", maxTerm: x.maxTerm || 0, free: x.free ?? null, backing: x.backing ?? null, unclaimed: x.unclaimed ?? null, kind: sourceOf(+id) };
  return { chainId: S.chainId, pool: S.pool, block: S.block, now: now(), sources: S.sources, params: S.params, agents, sponsors, loans: S.loans };
}
// What the fee cashback (server/cashback.mjs) reads: every loan with the transaction that repaid it (loans indexed before
// the loan kept it take it from the feed), each borrower's current ERC-8004 owner, and the team's ids.
export function cashbackInput() {
  const txOf = new Map(S.feed.filter((e) => e.k === "repaid" && e.tx).map((e) => [e.loan, e.tx]));
  const loans = Object.values(S.loans).map((l) => (l.repayTx || !txOf.has(l.id) ? l : { ...l, repayTx: txOf.get(l.id) }));
  const agents = {};
  for (const l of loans) agents[l.agent] ||= { owner: (agentInfo(l.agent) || {}).owner || "" };
  return { now: now(), loans, agents, team: teamIds() };
}
export const loansOf = (id) => Object.values(S.loans).filter((l) => l.agent === Number(id)).sort((a, b) => b.at - a.at);
export const graceOf = () => Number(S.params?.grace ?? 259200);
