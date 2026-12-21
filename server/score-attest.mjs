// MIRAI Score outside MIRAI: each agent's score is written to the ERC-8004 Reputation Registry on Robinhood Chain,
// where agent explorers, x402 marketplaces and other protocols already read reputation. One feedback per change of an
// agent's score, floor or default, from MIRAI's own attester key (never the agent's owner: the registry refuses
// self-feedback):
//
//   giveFeedback(agentId, score, 0, "mirai-score", floor | "defaulted", <score API>, <snapshot URI>, keccak256(snapshot))
//
// The snapshot is the exact JSON that was hashed, kept in data/score-snapshots/ and served at the URI, so anyone can
// check the hash and recompute the score from the public record and the published weights.
//
// Off by default: without SCORE_ATTEST_KEY_FILE the runner only computes what it would post (GET /api/score/attest-status).
//
//   GET /api/score/onchain?agent=<id>          what the Reputation Registry holds from MIRAI for that agent
//   GET /api/score/attest?agent=<id>&block=<n> the snapshot a feedback points to (exact bytes)
//   GET /api/score/attest-status               on or off, the attester, what is posted and what is waiting
import { readFile, writeFile, rename, mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { Contract, Interface, Wallet, keccak256, getAddress, formatEther, parseEther } from "ethers";
import { config } from "./config.mjs";
import { withRpc } from "./chain.mjs";
import { knownAgentIds, loansOf } from "./pool.mjs";
import { scoreOf } from "./records.mjs";
import { roomy } from "./keeper-turn.mjs";

export const REPUTATION_4663 = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63";
export const TAG = "mirai-score";
const SITE = "https://miraifi.family";
const RIFACE = new Interface([
  "function giveFeedback(uint256 agentId,int128 value,uint8 valueDecimals,string tag1,string tag2,string endpoint,string feedbackURI,bytes32 feedbackHash)",
  "function getSummary(uint256 agentId,address[] clientAddresses,string tag1,string tag2) view returns (uint64 count,int128 summaryValue,uint8 summaryValueDecimals)",
  "function getLastIndex(uint256 agentId,address clientAddress) view returns (uint64)",
  "function readFeedback(uint256 agentId,address clientAddress,uint64 feedbackIndex) view returns (int128 value,uint8 valueDecimals,string tag1,string tag2,bool isRevoked)",
]);
const PER_RUN = Number(process.env.SCORE_ATTEST_PER_RUN || 10);    // feedbacks per run, at most
const EVERY_MS = Number(process.env.SCORE_ATTEST_EVERY_MIN || 30) * 60_000;
const MIN_GAS_ETH = parseEther(process.env.SCORE_ATTEST_MIN_ETH || "0.00005");

let DATA = "", FILE = "", SNAPS = "", LOG = "";
let S = { attester: "", posted: {} };
const status = { on: false, attester: "", lastRunAt: 0, lastError: "", sent: 0 };
let signer = null;

const registry = () => config().contracts.reputation || (config().chainId === 4663 ? REPUTATION_4663 : "");
const save = async () => { await writeFile(FILE + ".tmp", JSON.stringify(S)); await rename(FILE + ".tmp", FILE); };

export async function initScoreAttest(dataDir) {
  DATA = dataDir; FILE = join(DATA, "score-attest.json"); SNAPS = join(DATA, "score-snapshots"); LOG = join(DATA, "score-attest-log.jsonl");
  await mkdir(SNAPS, { recursive: true }).catch(() => {});
  try { S = { attester: "", posted: {}, ...JSON.parse(await readFile(FILE, "utf8")) }; } catch {}
  const kf = process.env.SCORE_ATTEST_KEY_FILE;
  if (kf) {
    try { signer = new Wallet(JSON.parse(await readFile(kf, "utf8")).privateKey); status.attester = signer.address; status.on = true; }
    catch (e) { console.warn("[score-attest] key file can't be read:", e.message); }
  }
  if (!status.on) { console.log("[score-attest] no key; computing only"); return; }
  if (S.attester && S.attester !== signer.address) S.posted = {};    // a new attester starts its own history
  S.attester = signer.address;
  setTimeout(() => run().catch(() => {}), 90_000).unref();
  setInterval(() => run().catch(() => {}), EVERY_MS).unref();
}

// what one agent's feedback would say now; null when there is nothing to attest (no record, or nothing changed)
function wanted(id) {
  const r = scoreOf(id);
  if (!r || r.unknown) return null;
  const loans = loansOf(id);
  if (!loans.length && !r.defaulted) return null;                  // the score counts loans: no loan, nothing to say
  const tag2 = r.defaulted ? "defaulted" : r.floor;
  const score = Math.max(0, Math.min(1000, Math.round(r.score)));
  const last = S.posted[id];
  if (last && last.score === score && last.tag2 === tag2) return null;
  return { id, score, tag2, r, loans: loans.length };
}
export function pending() { return knownAgentIds().map(wanted).filter(Boolean); }

function snapshotOf(w, block) {
  const r = w.r;
  return JSON.stringify({
    schema: "mirai-score/1", chainId: config().chainId, agent: w.id, block, score: w.score, max: r.max, floor: r.floor, defaulted: Boolean(r.defaulted),
    version: r.version, components: (r.components || []).map((c) => ({ key: c.key, points: c.points, max: c.max })), penalties: (r.penalties || []).map((p) => ({ key: p.key, points: p.points })),
    loans: w.loans, at: r.at,
    method: `${SITE}/api/score/weights`, recompute: `${SITE}/api/score?agent=${w.id}`, record: `${SITE}/agent/${w.id}`,
    note: "Points come only from money someone else put at risk on the agent and got back on time. Recompute from the public record and the published weights.",
  });
}

export async function run() {
  if (!signer) return;
  status.lastRunAt = Date.now(); status.lastError = "";
  const reg = registry();
  if (!reg) { status.lastError = "no reputation registry on this chain"; return; }
  const list = pending().slice(0, PER_RUN);
  if (!list.length) return;
  await withRpc(async (p) => {
    const me = signer.connect(p);
    const bal = await p.getBalance(me.address);
    if (bal < MIN_GAS_ETH) { status.lastError = `attester holds ${formatEther(bal)} ETH, under ${formatEther(MIN_GAS_ETH)}`; return; }
    const block = await p.getBlockNumber();
    const R = new Contract(reg, RIFACE, me);
    for (const w of list) {
      const body = snapshotOf(w, block);
      const file = join(SNAPS, `${w.id}-${block}.json`);
      await writeFile(file, body);
      const args = [w.id, w.score, 0, TAG, w.tag2, `${SITE}/api/score?agent=${w.id}`, `${SITE}/api/score/attest?agent=${w.id}&block=${block}`, keccak256(Buffer.from(body))];
      try {
        const tx = await R.giveFeedback(...args, { gasLimit: roomy(await R.giveFeedback.estimateGas(...args)) });
        const rc = await tx.wait();
        S.posted[w.id] = { score: w.score, tag2: w.tag2, block, tx: tx.hash, at: Math.floor(Date.now() / 1000) };
        status.sent++;
        await save();
        await appendFile(LOG, JSON.stringify({ t: Date.now(), agent: w.id, score: w.score, tag2: w.tag2, block, tx: tx.hash, gas: rc?.gasUsed?.toString() }) + "\n").catch(() => {});
      } catch (e) {
        status.lastError = `agent ${w.id}: ${e.shortMessage || e.reason || e.message}`;
        await appendFile(LOG, JSON.stringify({ t: Date.now(), agent: w.id, error: status.lastError }) + "\n").catch(() => {});
        if (/insufficient funds/i.test(status.lastError)) break;
      }
    }
  }).catch((e) => { status.lastError = e.shortMessage || e.message; });
}

// what the registry holds from MIRAI's attester for one agent
async function onchain(id) {
  const reg = registry(), att = S.attester || status.attester;
  if (!reg) return { status: 503, error: "no reputation registry on this chain" };
  const base = { registry: reg, attester: att || null, tag1: TAG, agent: id, how: "ERC-8004 Reputation Registry: getSummary(agentId, [attester], \"mirai-score\", \"\") and readFeedback(agentId, attester, index)" };
  if (!att) return { ...base, count: 0, latest: null, note: "MIRAI's attester is not set up yet, so nothing is written to the registry." };
  return withRpc(async (p) => {
    const R = new Contract(reg, RIFACE, p);
    const [sum, last] = await Promise.all([R.getSummary(id, [att], TAG, ""), R.getLastIndex(id, att)]);
    let latest = null;
    if (Number(last) > 0) { const f = await R.readFeedback(id, att, last); latest = { index: Number(last), score: Number(f.value), floor: f.tag2, revoked: f.isRevoked, posted: S.posted[id] || null }; }
    return { ...base, count: Number(sum.count), latest };
  }).catch((e) => ({ status: 502, error: e.shortMessage || e.message }));
}

export async function handleScoreAttest(req, res, url, send) {
  const p = url.pathname;
  if (p !== "/api/score/onchain" && p !== "/api/score/attest" && p !== "/api/score/attest-status") return false;
  const q = url.searchParams;
  if (p === "/api/score/attest-status") {
    const wait = pending();
    send(res, 200, { on: status.on, registry: registry(), attester: status.attester || S.attester || null, tag1: TAG, posted: Object.keys(S.posted).length, waiting: wait.length, next: wait.slice(0, 20).map((w) => ({ agent: w.id, score: w.score, floor: w.tag2 })), lastRunAt: status.lastRunAt || null, lastError: status.lastError || null, sent: status.sent }, "public, max-age=30");
    return true;
  }
  const id = Number(q.get("agent"));
  if (!Number.isInteger(id) || id < 0) { send(res, 400, { error: "agent is an ERC-8004 agent id" }); return true; }
  if (p === "/api/score/onchain") { const o = await onchain(id); const { status: code = 200, ...rest } = o; send(res, code, rest, "public, max-age=60"); return true; }
  const block = Number(q.get("block"));
  if (!Number.isInteger(block) || block <= 0) { send(res, 400, { error: "block is the block of the snapshot" }); return true; }
  const body = await readFile(join(SNAPS, `${id}-${block}.json`), "utf8").catch(() => null);
  if (body == null) { send(res, 404, { error: "no snapshot for that agent and block" }); return true; }
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" });
  res.end(body);
  return true;
}
