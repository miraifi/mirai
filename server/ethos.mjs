// The Ethos lane's server half. Ethos (ethos.network) keeps a public credibility score, 0 to 2800, for people and the
// wallets they linked. A person whose linked wallet owns a new agent can open one small line with nothing to lock:
// this server reads the score, and the lane contract (EthosLane) believes it only with this server's signature.
//
//   GET  /api/ethos/lane?owner=&agent=   the lane as it is on chain now, that wallet's score, and what stands in the way
//   GET  /api/ethos/attest               what the route below takes and gives
//   POST /api/ethos/attest {agentId, owner}   checks everything again and signs an EIP-712 EthosAttestation
//
// The request itself needs no signature: the attestation is worth nothing without the owner's own consent, which the
// contract checks in the same transaction. The signing key can open small lines and nothing else: the contract allows
// a few a day, one per person, and never more than the money put in the lane.
// Key: ETHOS_ATTESTER_KEY_FILE or ~/.config/mirai/ethos-attester.json. Never in the repo, never logged.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Interface, Wallet, getAddress, isAddress } from "ethers";
import { withRpc, multicall } from "./chain.mjs";
import { config } from "./config.mjs";
import { POOL, roomForLines } from "./vaults3.mjs";

export const LANE = new Interface([
  "function laneParams() view returns ((uint64 lineAmount, uint64 maxOutstanding, uint64 breakerLoss, uint32 attestationTtl, uint32 epochLength, uint32 maxLoanTerm, uint32 idlePeriod, uint32 breakerWindow, uint16 minScore, uint16 maxLinesPerEpoch))",
  "function room() view returns (uint256 epoch, uint256 linesLeft, uint256 outstandingLeft)",
  "function isOpen() view returns (bool)",
  "function paused() view returns (bool)",
  "function breakerTripped() view returns (bool)",
  "function sponsorId() view returns (uint256)",
  "function attester() view returns (address)",
  "function linesOpened() view returns (uint256)",
  "function ownerUsed(address) view returns (bool)",
  "function profileUsed(uint256) view returns (bool)",
]);
const REG = new Interface(["function ownerOf(uint256) view returns (address)"]);
const TYPES = { EthosAttestation: [["agentId", "uint256"], ["owner", "address"], ["profileId", "uint256"], ["score", "uint256"], ["issuedAt", "uint256"]].map(([name, type]) => ({ name, type })) };
const usdg = (v) => (Number(v) / 1e6).toFixed(2) + " USDG";

/** Every reason the lane says no, in the order it is checked. */
export const WHY = {
  closed: () => "The Ethos lane is not open yet.",
  paused: () => "The lane is paused right now.",
  breaker: () => "The lane stopped opening new lines after recent losses.",
  dry: () => "The lane has no free USDG right now; lines open here again as loans are repaid or it is funded.",
  today: () => "Today's lines in this lane are taken. New ones open at 00:00 UTC.",
  profile: () => "This wallet is not linked to an active Ethos profile. Link it at app.ethos.network, or connect the wallet that is.",
  flagged: () => "Ethos marked this profile for abuse, so the lane does not lend on it.",
  score: (d) => `This wallet's Ethos score is ${d.profile.score}. The lane starts at ${d.minScore}.`,
  usedOwner: () => "This wallet already had its first line here. Each person gets one.",
  usedProfile: () => "This Ethos profile already had its first line here, with another wallet. Each person gets one.",
  defaulted: () => "An agent of this wallet has an unpaid loan on its record, so it cannot open a new line.",
  notOwner: () => "This wallet does not own that agent.",
  notNew: () => "The lane is for new agents: this one already had a line.",
};

let wallet, walletAt = 0;
async function attesterWallet() {
  if (wallet || Date.now() - walletAt < 30_000) return wallet;
  walletAt = Date.now();
  const f = process.env.ETHOS_ATTESTER_KEY_FILE || join(homedir(), ".config", "mirai", "ethos-attester.json");
  try { wallet = new Wallet(JSON.parse(await readFile(f, "utf8")).privateKey); console.log("[ethos] attester", wallet.address); } catch {}
  return wallet;
}

// ── Ethos's public API. An unknown wallet also gets an answer there (a stub with a middling score and no profile), so
// what counts is an ACTIVE profile that lists this very wallet, never the number alone.
const TEST = () => (Number(process.env.CHAIN_ID) === 31337 && process.env.ETHOS_API) || ""; // a stand-in, on a local chain only
const HOST = () => TEST() || "https://api.ethos.network/api/v2";
const seen = new Map();
let restUntil = 0;
/** Reads one answer of the API: { id, name, score, link } when `address` belongs to an active profile, else null. */
export function readProfile(j, address) {
  const keys = (Array.isArray(j?.userkeys) ? j.userkeys : []).map((k) => String(k).toLowerCase()), id = j?.profileId;
  if (!Number.isSafeInteger(id) || id <= 0 || j.status !== "ACTIVE") return null;
  if (!keys.includes(`address:${address.toLowerCase()}`)) return null;
  if (!Number.isInteger(j.score) || j.score < 0 || j.score > 2800) return null;
  return { id, name: String(j.displayName || j.username || "").replace(/[\u0000-\u001f<>]/g, "").slice(0, 60), score: j.score, flagged: j.xpRemovedDueToAbuse === true, link: `https://app.ethos.network/profile/${getAddress(address)}` };
}
export async function ethosProfile(address, { fresh = false } = {}) {
  const k = address.toLowerCase(), c = seen.get(k);
  if (!fresh && c && Date.now() - c.at < (TEST() ? 1000 : 60_000)) return c.v;
  if (Date.now() < restUntil) throw new Error("Ethos asked us to slow down");
  const r = await fetch(`${HOST()}/user/by/address/${getAddress(address)}`, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json", "x-ethos-client": process.env.ETHOS_CLIENT || "agent-credit@1.0.0" } });
  if (r.status === 429) { restUntil = Date.now() + Math.min(120, Number(r.headers.get("retry-after")) || 20) * 1000; throw new Error("Ethos asked us to slow down"); }
  if (!r.ok && r.status !== 404) throw new Error(`Ethos answered ${r.status}`);
  const v = r.status === 404 ? null : readProfile(await r.json(), address);
  if (seen.size > 5000) seen.clear();
  seen.set(k, { at: Date.now(), v });
  return v;
}

const need = (r, i, what) => { if (!r[i]?.ok) throw new Error(`could not read ${what}`); return r[i].value[0]; };
/** The lane, the wallet and the agent, read together. `lane` is the contract's address. */
export async function laneState(lane, owner, agent, opts) {
  const pool = config().contracts.pool, L = (fn, args = []) => ({ target: lane, iface: LANE, fn, args });
  const names = ["laneParams", "isOpen", "paused", "breakerTripped", "sponsorId", "attester", "linesOpened"];
  const [r, room, prof] = await Promise.all([
    multicall([...names.map((n) => L(n)), ...(owner ? [L("ownerUsed", [owner]), { target: pool, iface: POOL, fn: "ownerDefaults", args: [owner] }] : [])]),
    withRpc(async (p) => LANE.decodeFunctionResult("room", await p.call({ to: lane, data: LANE.encodeFunctionData("room") }))),
    owner ? ethosProfile(owner, opts).then((v) => ({ v }), (e) => ({ e })) : { v: null },
  ]);
  const g = Object.fromEntries(names.map((n, i) => [n, need(r, i, n)])), lp = g.laneParams;
  const d = {
    live: true, open: g.isOpen, lane, sponsorId: Number(g.sponsorId), attester: g.attester,
    line: Number(lp.lineAmount), minScore: Number(lp.minScore), maxTerm: Number(lp.maxLoanTerm), ttl: Number(lp.attestationTtl), perDay: Number(lp.maxLinesPerEpoch), leftToday: Number(room.linesLeft), opened: Number(g.linesOpened),
    owner: owner || "", profile: prof.v || null, stop: "", why: "",
  };
  const more = [{ target: pool, iface: POOL, fn: "sponsorInfo", args: [g.sponsorId] }];
  if (prof.v) more.push(L("profileUsed", [prof.v.id]));
  if (agent != null) more.push({ target: config().contracts.registry, iface: REG, fn: "ownerOf", args: [agent] }, { target: pool, iface: POOL, fn: "agentRecord", args: [agent] }, { target: pool, iface: POOL, fn: "isBlocked", args: [agent] });
  const m = await multicall(more);
  d.free = Number(roomForLines(need(m, 0, "sponsorInfo"))); // what new lines may use; their loans' fees need room too
  const at = prof.v ? 2 : 1;
  const stop = () => {
    if (g.paused) return "paused";
    if (g.breakerTripped) return "breaker";
    if (d.free < d.line || room.outstandingLeft < lp.lineAmount) return "dry";
    if (!d.leftToday) return "today";
    if (!g.isOpen) return "paused";
    if (!owner) return "";
    if (need(r, names.length, "ownerUsed")) return "usedOwner";
    if (need(r, names.length + 1, "ownerDefaults") > 0n) return "defaulted";
    if (prof.e) throw Object.assign(new Error("Ethos can't be reached right now. Try again in a minute."), { ethos: true });
    if (!prof.v) return "profile";
    if (prof.v.flagged) return "flagged";
    if (prof.v.score < d.minScore) return "score";
    if (need(m, 1, "profileUsed")) return "usedProfile";
    if (agent == null) return "";
    if (need(m, at, "ownerOf").toLowerCase() !== owner.toLowerCase()) return "notOwner";
    const rec = need(m, at + 1, "agentRecord");
    if (need(m, at + 2, "isBlocked")) return "defaulted";
    return rec.firstLineAt || rec.repaidCount || rec.openLoans ? "notNew" : "";
  };
  d.stop = stop(); d.why = d.stop ? WHY[d.stop](d) : "";
  return d;
}

export const CONTRACT = Object.freeze({
  route: "POST /api/ethos/attest",
  body: { agentId: "a new ERC-8004 agent, no MIRAI line yet", owner: "the wallet that owns it, linked to an Ethos profile" },
  checks: ["the wallet owns the agent on chain now, and the agent never had a line", "the wallet is linked to an active Ethos profile with at least the lane's lowest score", "the lane has room today, and neither the wallet nor the profile had a line here before"],
  gives: { attestation: { agentId: "uint256", owner: "address", profileId: "uint256", score: "uint256", issuedAt: "uint256" }, signature: "EIP-712, domain MiraiEthosLane 1 on the lane", lane: "address", sponsorId: "uint256", expiresAt: "unix seconds" },
  then: "the owner signs the pool consent for sponsorId and sends EthosLane.open(attestation, signature, consent, consentSignature)",
});

const reads = new Map(), signs = new Map(); // counted apart: looking at the lane often must not block opening a line
function limited(req, hits, most) {
  const ip = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "?", now = Date.now();
  const w = (hits.get(ip) || []).filter((t) => now - t < 60_000); w.push(now); hits.set(ip, w);
  if (hits.size > 5000) hits.clear();
  return w.length > most;
}
async function body(req) {
  let s = "";
  for await (const ch of req) { s += ch; if (s.length > 2048) throw new Error("too big"); }
  const j = JSON.parse(s || "{}");
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
  return j;
}
const agentOf = (v) => (/^\d{1,12}$/.test(String(v ?? "")) ? BigInt(v) : null);

export async function handleEthos(req, res, url, send, lane) {
  if (url.pathname !== "/api/ethos/lane" && url.pathname !== "/api/ethos/attest") return false;
  const say = (code, obj) => { send(res, code, obj); return true; };
  const key = lane ? await attesterWallet() : null;
  const closed = { live: false, open: false, lane: lane || "", stop: "closed", why: WHY.closed() };
  if (url.pathname === "/api/ethos/lane") {
    if (req.method !== "GET") return say(405, { error: "GET only" });
    if (!lane || !key) return say(200, closed);
    const o = url.searchParams.get("owner") || "", a = url.searchParams.get("agent");
    if (o && !isAddress(o)) return say(400, { error: "owner is a 0x address" });
    if (a && agentOf(a) == null) return say(400, { error: "agent is a whole number" });
    if (limited(req, reads, 40)) return say(429, { error: "Too many questions from this network; wait a minute." });
    try { return say(200, await laneState(lane, o ? getAddress(o) : "", a ? agentOf(a) : null)); }
    catch (e) { console.warn("[ethos]", e.message); return say(503, { error: e.ethos ? e.message : "The lane can't be read right now. Try again in a moment." }); }
  }
  if (req.method === "GET") return say(200, { open: Boolean(lane && key), lane: lane || "", contract: CONTRACT });
  if (req.method !== "POST") return say(405, { error: "GET or POST" });
  let b;
  try { b = await body(req); } catch { return say(400, { error: "the body is not a small JSON object" }); }
  const agentId = agentOf(b.agentId);
  if (agentId == null) return say(400, { error: "agentId is a whole number" });
  if (!isAddress(b.owner || "")) return say(400, { error: "owner is a 0x address" });
  if (!lane || !key) return say(503, { error: closed.why, code: "closed" });
  if (limited(req, signs, 10)) return say(429, { error: "Too many requests from this network; wait a minute." });
  const owner = getAddress(b.owner);
  let d, now;
  try {
    d = await laneState(lane, owner, agentId, { fresh: true });
    now = await withRpc(async (p) => (await p.getBlock("latest")).timestamp); // the chain's clock: a stamp from the future is refused there
  } catch (e) { console.warn("[ethos]", e.message); return say(503, { error: e.ethos ? e.message : "The lane can't be read right now. Try again in a moment." }); }
  if (d.stop) return say(409, { error: d.why, code: d.stop });
  if (getAddress(d.attester) !== key.address) { console.warn("[ethos] this server's key is not the lane's attester"); return say(503, { error: closed.why, code: "closed" }); }
  const at = { agentId: agentId.toString(), owner, profileId: String(d.profile.id), score: String(d.profile.score), issuedAt: String(now) };
  const signature = await key.signTypedData({ name: "MiraiEthosLane", version: "1", chainId: config().chainId, verifyingContract: lane }, TYPES, at);
  return say(200, { attestation: at, signature, lane, sponsorId: d.sponsorId, line: d.line, expiresAt: now + d.ttl });
}
