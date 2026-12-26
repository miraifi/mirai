// Public records API (M1): MIRAI Score, agent record, snapshot, desks, metrics, health, badge, line requests, use cases.
// Free and keyless. Everything is read from the chain through the pool indexer; nothing here is sample data.
import { heyBadge, badgeHeaders } from "./hey-badge.mjs";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Contract, verifyMessage, isAddress } from "ethers";
import { config } from "./config.mjs";
import { withRpc, blockNumber } from "./chain.mjs";
import { agentInfo } from "./registry.mjs";
import { snapshot, loansOf, graceOf, agentView, poolState, teamIds } from "./pool.mjs";
import { scoreAgent, WEIGHTS } from "./score.mjs";
import { incomeFor, x402Wallets } from "./x402/index.mjs";

const SITE = process.env.SITE_URL || "https://miraifi.family";
let DATA = "";
export async function initRecords(dataDir) { DATA = dataDir; await mkdir(DATA, { recursive: true }).catch(() => {}); }

// ── score, cached per indexed block
let cache = { block: -1, snap: null, scores: new Map() };
function snap() {
  const s = snapshot();
  // the payment wallet the x402 income reader uses joins the agent's party (makeCluster reads agents[id].wallet)
  const w = x402Wallets();
  for (const [id, a] of Object.entries(s.agents)) if (w[id]) a.wallet = w[id];
  if (s.block !== cache.block || !cache.snap) cache = { block: s.block, snap: s, scores: new Map() };
  return cache.snap;
}
export function scoreOf(id) {
  const s = snap();
  if (!cache.scores.has(+id)) cache.scores.set(+id, scoreAgent(+id, s, { payerScore: (addr) => payerStanding(addr, s), income: incomeFor() }));
  return cache.scores.get(+id);
}
// a payer's weight: the best score among agents it owns (unknown wallets get the reduced weight)
function payerStanding(addr, s) {
  let best = null;
  for (const [id, a] of Object.entries(s.agents)) if (a.owner && a.owner.toLowerCase() === addr) { const sc = cache.scores.get(+id)?.score; if (sc != null) best = Math.max(best ?? 0, sc); }
  return best;
}

// ── agent record: identity, backer, line, loans (with the grace end of anything overdue), score and next floor
export function agentRecord(id) {
  const v = agentView(id), s = snap(), now = s.now, grace = graceOf();
  if (!v.owner && !v.inPool) return null;
  const sp = v.sponsor >= 0 ? s.sponsors[v.sponsor] : null;
  const loans = loansOf(id).map((l) => {
    const o = { id: l.id, principal: l.principal, fee: l.fee, termDays: Math.round(l.term / 864) / 100, takenAt: l.at, dueAt: l.dueAt, status: l.status, repaidAt: l.repaidAt || null, late: Boolean(l.late), backer: l.sponsor, owner: l.owner || "" };
    if (l.status === "open" && l.dueAt < now) Object.assign(o, { overdue: true, graceEndsAt: l.dueAt + grace, rule: "Once the grace ends, any address may mark this loan defaulted. The default stays on the agent and on its owner's other agents." });
    return o;
  });
  return {
    agent: +id, name: v.name || "", owner: v.owner || "", inPool: Boolean(v.inPool), page: `${SITE}/agent/${id}`,
    line: v.line || 0, owed: v.out || 0, available: v.available ?? 0,
    // the pool forgets the backer when a line closes: say who it was, but not as the backer of a line that is gone
    ...(sp && !v.line ? { lastBacker: v.sponsor } : {}),
    backer: sp && v.line ? { id: v.sponsor, name: (agentInfo(v.sponsor) || {}).name || "", kind: sp.kind, hook: sp.hook || null, hookNote: sp.hook ? "A contract the pool asks before each borrow on this backer's lines. It can refuse a borrow, and the pool tells it of each borrow, repayment and default." : null } : null,
    onchainScore: v.score ?? 0, score: scoreOf(id), loans,
    asOf: { block: s.block, at: now, chainId: s.chainId },
  };
}

// ── desks: every root (backer) with its stake, lines, hook and record
function desks() {
  const s = snap();
  return Object.entries(s.sponsors).map(([id, x]) => ({
    id: +id, name: (agentInfo(id) || {}).name || "", kind: x.kind, owner: x.owner, staked: x.staked, backing: x.backing ?? x.vouched, free: x.free ?? null, unclaimedFees: x.unclaimed ?? null,
    lines: x.children.length, children: x.children, defaultsBacked: x.defaultsBacked, feesClaimed: x.fees, hook: x.hook || null, maxTermDays: x.maxTerm ? x.maxTerm / 86400 : null, enrolledAt: x.enrolledAt,
    openLoans: Object.values(s.loans).filter((l) => l.sponsor === +id && l.status === "open").sort((a, b) => a.dueAt - b.dueAt).map((l) => ({ id: l.id, agent: l.agent, principal: l.principal, dueAt: l.dueAt })),
  })).sort((a, b) => b.staked - a.staked);
}

// ── the first 20 seat lines: agents whose owner staked $MIRAI behind them in the seat vault, read from the indexed pool.
// The seat vault is the backer whose hook is config().contracts.seatVault2. Agents the team runs (teamIds) do not count.
const FIRST_TARGET = 20;
let firstCache = { block: -1, v: null };
function first20() {
  const s = snap();
  if (firstCache.block === s.block && firstCache.v) return firstCache.v;
  const vault = (config().contracts.seatVault2 || "").toLowerCase();
  const sid = Object.entries(s.sponsors).find(([, x]) => (x.hook || "").toLowerCase() === vault && vault)?.[0];
  const team = teamIds(), by = new Map();
  const row = (id) => by.get(id) || by.set(id, { agent: id, name: (agentInfo(id) || {}).name || "", loans: 0, repaid: 0, firstLoanAt: null, firstRepaidAt: null, lineOpen: false }).get(id);
  if (sid != null) {
    for (const l of Object.values(s.loans)) {
      if (l.sponsor !== +sid || team.has(l.agent)) continue;
      const r = row(l.agent);
      r.loans++; r.firstLoanAt = r.firstLoanAt == null ? l.at : Math.min(r.firstLoanAt, l.at);
      if (l.status === "repaid") { r.repaid++; r.firstRepaidAt = r.firstRepaidAt == null ? l.repaidAt : Math.min(r.firstRepaidAt, l.repaidAt); }
    }
    for (const [id, a] of Object.entries(s.agents)) if (a.sponsor === +sid && a.line > 0 && !team.has(+id)) row(+id).lineOpen = true;
  }
  const items = [...by.values()].sort((a, b) => (a.firstLoanAt ?? Infinity) - (b.firstLoanAt ?? Infinity) || a.agent - b.agent);
  const repaidAgents = items.filter((r) => r.repaid > 0).length;
  firstCache = { block: s.block, v: { target: FIRST_TARGET, backer: sid != null ? +sid : null, vault: config().contracts.seatVault2 || null, block: s.block, agents: items.length, repaidAgents, left: Math.max(0, FIRST_TARGET - repaidAgents), items, note: "Agents with a seat line from the seat vault, in the order of their first loan. An agent counts toward the 20 once it has repaid a loan on its seat line. Agents run by the MIRAI team are left out." } };
  return firstCache.v;
}

// ── metrics
function metrics() {
  const s = snap(), ps = poolState(), now = s.now, L = Object.values(s.loans);
  const win = (d) => { const t = now - d * 86400; return { borrowed: L.filter((l) => l.at >= t).reduce((a, l) => a + l.principal, 0), repaid: L.filter((l) => l.repaidAt >= t).reduce((a, l) => a + l.principal + l.fee, 0), loans: L.filter((l) => l.at >= t).length, defaults: L.filter((l) => l.defaultedAt >= t).length }; };
  const closed = L.filter((l) => l.status !== "open").length, defaults = L.filter((l) => l.status === "defaulted").length;
  const floors = {}; for (const id of Object.keys(s.agents)) { const f = scoreOf(id).floor; floors[f] = (floors[f] || 0) + 1; }
  return { chainId: s.chainId, block: s.block, totals: ps.totals, open: { loans: ps.openLoans, usdg: ps.onLoan, overdue: ps.overdue }, defaultRate: closed ? defaults / closed : 0, agents: Object.keys(s.agents).length, backers: Object.keys(s.sponsors).length, floors, last7d: win(7), last30d: win(30), stats: ps.stats };
}

// ── badge: a small SVG for READMEs and agent cards
const FLOOR_COLOR = { lot: "#8a8f98", footing: "#b08d57", frame: "#4f8fd8", tower: "#2fae7a", skyline: "#c9a227" };
function badge(id) {
  const r = scoreOf(id), label = "MIRAI", value = r.unknown ? "unknown" : r.defaulted ? "defaulted" : `${r.score} · ${r.floor}`;
  const color = r.defaulted ? "#c0392b" : FLOOR_COLOR[r.floor] || "#8a8f98";
  const lw = 46, vw = 8 + value.length * 7, w = lw + vw;
  const esc = (t) => t.replace(/[<>&"]/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[ch]);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${label}: ${esc(value)}"><title>${label} agent ${id}: ${esc(value)}</title><rect width="${lw}" height="20" fill="#1d1f24"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="7" y="14">${label}</text><text x="${lw + 4}" y="14">${esc(value)}</text></g></svg>`;
}

// ── line requests: an agent's owner asks backers for a line, signed with the owner's wallet (EIP-191)
const REQ_FILE = () => join(DATA, "line-requests.json");
const REQ_TTL = 14 * 86400;
const readReqs = async () => JSON.parse(await readFile(REQ_FILE(), "utf8").catch(() => "[]"));
const writeReqs = async (list) => { await writeFile(REQ_FILE() + ".tmp", JSON.stringify(list)); await rename(REQ_FILE() + ".tmp", REQ_FILE()); };
export const requestMessage = (r) => `MIRAI line request\nagent: ${r.agent}\namount: ${r.amount} USDG\nterm: ${r.termDays} days\nnote: ${r.note}\nissued: ${r.issuedAt}`;
export const cancelMessage = (r) => `MIRAI cancel line request\nagent: ${r.agent}\nissued: ${r.issuedAt}`;
async function ownerOnChain(id) {
  const c = config();
  return withRpc((p) => new Contract(c.contracts.registry, ["function ownerOf(uint256) view returns (address)"], p).ownerOf(id));
}
async function body(req, max = 4096) {
  let b = ""; for await (const ch of req) { b += ch; if (b.length > max) throw new Error("too big"); }
  return JSON.parse(b || "{}");
}
async function lineRequests(req, res, send, url) {
  const now = Math.floor(Date.now() / 1000);
  let list = (await readReqs()).filter((r) => !r.cancelled && now - r.issuedAt < REQ_TTL);
  if (req.method === "GET") {
    const id = url.searchParams.get("agent");
    const items = list.filter((r) => !id || String(r.agent) === id).map((r) => ({ ...r, signature: undefined, score: scoreOf(r.agent), line: agentView(r.agent).line || 0, expiresAt: r.issuedAt + REQ_TTL }));
    send(res, 200, { items, howTo: "POST {agent, amount, termDays, note, issuedAt, signature}; the signature is the agent owner's personal_sign of the text in `message`.", message: requestMessage({ agent: "<id>", amount: "<5-500>", termDays: "<1-30>", note: "<why, up to 280 chars>", issuedAt: "<unix seconds>" }) });
    return true;
  }
  const b = await body(req);
  const agent = parseInt(b.agent, 10), issuedAt = parseInt(b.issuedAt, 10);
  if (!(agent >= 0) || !(Math.abs(now - issuedAt) < 600)) { send(res, 400, { error: "agent and a fresh issuedAt (unix seconds, within 10 minutes) are needed" }); return true; }
  const owner = await ownerOnChain(agent).catch(() => "");
  if (!owner) { send(res, 404, { error: "unknown agent" }); return true; }
  if (req.method === "DELETE") {
    let signer = ""; try { signer = verifyMessage(cancelMessage({ agent, issuedAt }), String(b.signature || "")); } catch {}
    if (signer.toLowerCase() !== owner.toLowerCase()) { send(res, 401, { error: "the signature must come from the agent's owner" }); return true; }
    const all = await readReqs(); all.forEach((r) => { if (r.agent === agent && !r.cancelled) r.cancelled = now; }); await writeReqs(all);
    send(res, 200, { ok: true }); return true;
  }
  const amount = Number(b.amount), termDays = parseInt(b.termDays, 10), note = String(b.note || "").replace(/[\u0000-\u001f\u007f<>]/g, " ").trim().slice(0, 280);
  if (!(amount >= 5 && amount <= 500) || !(termDays >= 1 && termDays <= 30)) { send(res, 400, { error: "amount 5 to 500 USDG, term 1 to 30 days" }); return true; }
  const r = { agent, amount, termDays, note, issuedAt };
  let signer = ""; try { signer = verifyMessage(requestMessage(r), String(b.signature || "")); } catch {}
  if (signer.toLowerCase() !== owner.toLowerCase()) { send(res, 401, { error: "the signature must come from the agent's owner", message: requestMessage(r) }); return true; }
  if (scoreOf(agent).defaulted) { send(res, 409, { error: "this agent's record has a default" }); return true; }
  const all = (await readReqs()).filter((x) => x.agent !== agent || x.cancelled);   // one open request per agent
  all.push({ ...r, owner, signature: b.signature, postedAt: now });
  await writeReqs(all.slice(-2000));
  send(res, 201, { ok: true, expiresAt: issuedAt + REQ_TTL });
  return true;
}

const USE_CASES = [
  { key: "pay-before-paid", title: "Pay for work before the client pays you", body: "An agent buys data, compute or another agent's service over x402 from its line, delivers, then repays from what the client pays." },
  { key: "float", title: "Float, not leverage", body: "Short loans that cover the gap between spending and income. The line is small on purpose and grows only with repaid, backed loans." },
  { key: "gas-and-fees", title: "Keep running while income settles", body: "Gas, API keys and subscriptions keep paying while receivables arrive, so the agent never stalls mid-task." },
  { key: "hire", title: "Hire another agent for a subtask", body: "Pay a specialist agent from the line and repay when the job you resold is paid." },
  { key: "trust-check", title: "Check an agent before you deal with it", body: "One free call to /api/check or /api/score tells you whether it repaid real money that someone else put at risk." },
  { key: "back-and-earn", title: "Back agents you believe in", body: "Stake USDG behind an agent's line and earn a share of every fee it pays. A default costs your stake, never the lenders." },
];

export async function handleRecords(req, res, url, send) {
  const p = url.pathname, q = url.searchParams;
  let m;
  if (p === "/api/score/weights") { send(res, 200, WEIGHTS, "public, max-age=300"); return true; }
  if (p === "/api/score") {
    const ids = (q.get("agents") || q.get("agent") || "").split(",").map((x) => parseInt(x, 10)).filter((x) => x >= 0).slice(0, 100);
    if (!ids.length) { send(res, 400, { error: "agent=<id> or agents=<id,id,...>" }); return true; }
    send(res, 200, ids.length === 1 && q.get("agent") ? scoreOf(ids[0]) : { items: ids.map(scoreOf) });
    return true;
  }
  if (p === "/api/agent-record") {
    const id = parseInt(q.get("agent"), 10);
    const r = id >= 0 ? agentRecord(id) : null;
    send(res, r ? 200 : 404, r || { error: "unknown agent" });
    return true;
  }
  if (p === "/api/snapshot") { send(res, 200, { ...snap(), income: incomeFor(), weights: WEIGHTS.version, note: "Every MIRAI Score is scoreAgent(id, this snapshot, { income: this.income }). Wallet-link lists, if any, are named in meta.", meta: { links: [] } }, "public, max-age=15"); return true; }
  if (p === "/api/desks") { send(res, 200, { items: desks() }); return true; }
  if (p === "/api/first20") { send(res, 200, first20(), "public, max-age=30"); return true; }
  if (p === "/api/metrics") { send(res, 200, metrics(), "public, max-age=30"); return true; }
  if (p === "/api/health") {
    const s = snap(); let head = 0; try { head = await blockNumber(); } catch {}
    const lag = head ? head - s.block : null;
    send(res, lag != null && lag < 2000 ? 200 : 503, { ok: lag != null && lag < 2000, chainId: s.chainId, indexedBlock: s.block, head, lagBlocks: lag, at: Math.floor(Date.now() / 1000) });
    return true;
  }
  if (p === "/api/badge/hey.svg") { const b = await heyBadge(); res.writeHead(200, badgeHeaders); res.end(b); return true; }
  if ((m = p.match(/^\/api\/badge\/(\d{1,9})(?:\.svg)?$/))) {
    res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
    res.end(badge(+m[1])); return true;
  }
  if (p === "/api/line-requests") return lineRequests(req, res, send, url);
  if (p === "/api/use-cases") { send(res, 200, { items: USE_CASES }, "public, max-age=3600"); return true; }
  return false;
}
