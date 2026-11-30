// MIRAI v2 for Go mode (M6): the addresses of the v2 contracts, which are built and tested but not deployed on
// Robinhood Chain yet, and the two small server routes Go mode needs for them.
//
// Addresses live in a "v2" block beside the v1 ones: config/deployments.json → "4663": { …, "v2": { "autoRepay": …,
// "fromBlock": … } }, or the LOCAL_DEPLOYMENTS file on a local chain (CHAIN_ID=31337). A key that is missing, empty or
// not an address is "" and Go mode shows that feature as not live yet. Nothing here invents an address or a figure.
//
//   GET  /api/v2/leases            agents listed on AgentLease: terms, a running lease, rent ready to collect
//   GET  /api/ethos/attest         the attestation route's contract (what to send, what comes back)
//   POST /api/ethos/attest         a documented stub: checks the request, then refuses until an attester key exists
//   GET  /api/swap/quote           ETH <-> USDG on chain 4663: one LI.FI quote, parameters checked (the app's Funds)
//
// Hook-up (two lines, see docs/go-mode/INTEGRATION.md): `v2: v2Public()` in config.mjs publicConfig(), and
// `if (await handleV2(req, res, url, send)) return true;` in api.mjs handleApi().
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAddress, getAddress, verifyMessage, Interface } from "ethers";
import { ethosMessage, ETHOS_FRESH_S } from "../public/js/go-ethos-msg.js";

/** Every v2 address Go mode may read. GuardianPause is abstract (a base of the five governance contracts). */
export const V2_KEYS = Object.freeze(["autoRepay", "lineKey", "agentLease", "incomeRouter", "ethosLane", "tokenSeatVault", "poolSteward", "revenueRouter", "buyAndBack", "timelock"]);

const CONFIG_DIR = fileURLToPath(new URL("../config/", import.meta.url));
const localFile = () => (process.env.LOCAL_DEPLOYMENTS ? fileURLToPath(new URL("../" + process.env.LOCAL_DEPLOYMENTS, import.meta.url)) : fileURLToPath(new URL("../contracts/deployments/local.json", import.meta.url)));
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } };
const A = (a) => (typeof a === "string" && isAddress(a) ? getAddress(a) : "");
let cache = null, at = 0;

/** The v2 block for the chain the server runs on: { chainId, local, fromBlock, addresses: { key: "0x…" | "" } }. */
export function v2Config() {
  if (cache && Date.now() - at < 3000) return cache;
  const chainId = Number(process.env.CHAIN_ID || 4663);
  const local = chainId === 31337;
  const d = local ? readJson(localFile()) : readJson(CONFIG_DIR + "deployments.json")[String(chainId)] || {};
  const v2 = d && typeof d.v2 === "object" && d.v2 ? d.v2 : {};
  const addresses = Object.fromEntries(V2_KEYS.map((k) => [k, A(v2[k])]));
  cache = { chainId, local, fromBlock: Number(v2.fromBlock || v2.deployBlock || d.fromBlock || d.deployBlock || 0), addresses };
  at = Date.now();
  return cache;
}

/** Forget the cached block (tests). */
export function v2Reset() { cache = null; at = 0; }

/** What the browser sees as window.SITE.v2: the addresses ("" = not live yet) and the deploy block. */
export function v2Public() {
  const c = v2Config();
  return { ...c.addresses, fromBlock: c.fromBlock };
}

// ── Ethos attestation: the route's contract. The real route signs an EIP-712 EthosAttestation with a dedicated
// attester key, after reading the agent's owner on chain and the profile's score from the public Ethos API. This
// stub checks the request and the owner's signature, then refuses: no attester key is configured on this server,
// and the signing half is not built yet. It never reads a key file.
export { ETHOS_FRESH_S, ethosMessage };
export const ETHOS_CONTRACT = Object.freeze({
  route: "POST /api/ethos/attest",
  body: {
    agentId: "the ERC-8004 agent id (a new agent: no MIRAI line or loan yet)",
    owner: "the agent's registry owner, 0x address",
    profileId: "the Ethos profile id (a whole number above 0)",
    profileWallet: "an address of that Ethos profile; may be the owner itself",
    issuedAt: "unix seconds, within 10 minutes of the server's clock",
    ownerSignature: "personal_sign by the owner of the text in `message`",
    profileSignature: "personal_sign by profileWallet of the same text (omit when profileWallet is the owner)",
  },
  message: "MIRAI Ethos lane · attest\nchain: <chainId>\nlane: <EthosLane address, lower case>\nagent: <agentId>\nowner: <owner, lower case>\nprofile: <profileId>\nprofile wallet: <profileWallet, lower case>\nissued: <issuedAt>",
  checks: [
    "both signatures recover to owner and profileWallet",
    "owner is ownerOf(agentId) in the ERC-8004 registry now, and the agent has no MIRAI line or loan yet",
    "profileWallet belongs to profileId on Ethos, and that profile's score is at least the lane's minScore (1400)",
    "the lane has room: ownerUsed, profileUsed, room() and isOpen() allow a new line",
  ],
  ok: { status: 200, body: { attestation: { agentId: "uint256", owner: "address", profileId: "uint256", score: "uint256", issuedAt: "uint256" }, signature: "0x… (EIP-712, domain MiraiEthosLane v1 on the lane)", lane: "0x…", expiresAt: "issuedAt + the lane's attestationTtl (1 hour)" } },
  then: "the owner signs the pool consent for the lane's sponsorId and calls EthosLane.open(attestation, signature, consent, consentSignature)",
  refusals: { 400: "a field is missing or malformed", 401: "a signature does not match", 503: "the lane is not configured, or no attester key is configured on this server", 501: "an attester key is configured but signing is not built yet" },
});

async function readBody(req, max = 4096) {
  let s = "";
  for await (const ch of req) { s += ch; if (s.length > max) throw Object.assign(new Error("too big"), { code: 413 }); }
  try { const j = JSON.parse(s || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch {}
  throw Object.assign(new Error("the body is not a JSON object"), { code: 400 });
}
const whole = (v) => (typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : NaN);
const recovered = (msg, sig) => { try { return typeof sig === "string" && /^0x[0-9a-fA-F]{130}$/.test(sig) ? verifyMessage(msg, sig).toLowerCase() : ""; } catch { return ""; } };

async function ethosAttest(req, res, send) {
  const c = v2Config();
  const lane = c.addresses.ethosLane;
  if (req.method === "GET") { send(res, 200, { open: false, lane, chainId: c.chainId, reason: lane ? "no attester key is configured on this server yet" : "the Ethos lane is not deployed on this chain yet", contract: ETHOS_CONTRACT }); return true; }
  if (req.method !== "POST") { send(res, 405, { error: "GET or POST" }); return true; }
  let b;
  try { b = await readBody(req); } catch (e) { send(res, e.code || 400, { error: e.message }); return true; }
  const agentId = whole(b.agentId), profileId = whole(b.profileId), issuedAt = whole(b.issuedAt), now = Math.floor(Date.now() / 1000);
  if (!(agentId >= 0)) { send(res, 400, { error: "agentId is a whole number" }); return true; }
  if (!(profileId > 0)) { send(res, 400, { error: "profileId is the Ethos profile id, a whole number above 0" }); return true; }
  if (!isAddress(b.owner || "") || !isAddress(b.profileWallet || "")) { send(res, 400, { error: "owner and profileWallet are 0x addresses" }); return true; }
  if (!(Math.abs(now - issuedAt) <= ETHOS_FRESH_S)) { send(res, 400, { error: "issuedAt (unix seconds) must be within 10 minutes of now" }); return true; }
  const owner = b.owner.toLowerCase(), profileWallet = b.profileWallet.toLowerCase();
  const message = ethosMessage({ chainId: c.chainId, lane, agentId, owner, profileId, profileWallet, issuedAt });
  if (recovered(message, b.ownerSignature) !== owner) { send(res, 401, { error: "ownerSignature must be the owner's personal_sign of `message`", message }); return true; }
  if (profileWallet !== owner && recovered(message, b.profileSignature) !== profileWallet) { send(res, 401, { error: "profileSignature must be profileWallet's personal_sign of `message`", message }); return true; }
  if (!lane) { send(res, 503, { error: "The Ethos lane is not open yet: its contract is not deployed on this chain.", code: "no_lane", open: false }); return true; }
  const keyFile = process.env.ETHOS_ATTESTER_KEY_FILE || "";
  if (!keyFile || !existsSync(keyFile)) { send(res, 503, { error: "The Ethos lane is not open yet: this server holds no attester key, so it cannot vouch for an Ethos score.", code: "no_attester", open: false }); return true; }
  send(res, 501, { error: "The Ethos lane is not open yet: the attester key exists, but the Ethos checks and the signing are not built.", code: "not_built", open: false });
  return true;
}

// ── Agents on AgentLease, read from its events and views. Cached a few seconds; empty while it is not deployed.
const LEASE = new Interface([
  "event Listed(uint256 indexed agentId, address indexed owner, address renter, uint256 dayPrice, uint256 minDays, uint256 maxDays, uint256 expiry, uint256 borrowCap)",
  "event AgentEscrowed(uint256 indexed agentId, address indexed owner)",
  "event AgentReturned(uint256 indexed agentId, address indexed owner)",
  "event Delisted(uint256 indexed agentId, address indexed owner)",
  "event LeaseStarted(uint256 indexed agentId, address indexed owner, address indexed renter, uint256 start, uint256 end, uint256 dayPrice, uint256 days_, uint256 rent, uint256 deposit)",
  "event LeaseEnded(uint256 indexed agentId, address indexed owner, address indexed renter, address by, uint8 kind, uint256 toOwner, uint256 toRenter)",
  "function listingOf(uint256 agentId) view returns ((address owner, uint64 expiry, uint8 minDays, uint8 maxDays, address renter, uint96 dayPrice, uint96 borrowCap))",
  "function leaseOf(uint256 agentId) view returns ((address renter, uint64 start, uint16 days_, uint16 paidDays, uint96 dayPrice, uint96 deposit, uint96 openDue, uint96 borrowCap))",
  "function claimable(uint256 agentId) view returns (uint256)",
  "function leaseLoansOf(uint256 agentId) view returns (uint256[])",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const usd = (v) => Number(v) / 1e6;
const L = { addr: "", block: -1, ids: new Set(), items: [], at: 0, busy: null };

async function refreshLeases(addr, fromBlock) {
  const { getLogs, multicall, withRpc } = await import("./chain.mjs");
  const { agentInfo } = await import("./registry.mjs");
  if (L.addr !== addr) Object.assign(L, { addr, block: fromBlock - 1, ids: new Set(), items: [] });
  const head = await withRpc((p) => p.getBlockNumber(), { logs: true });
  if (head > L.block) {
    for (const e of await getLogs({ address: addr, iface: LEASE, from: L.block + 1, to: head })) L.ids.add(Number(e.args.agentId));
    L.block = head;
  }
  const ids = [...L.ids].sort((a, b) => a - b);
  const r = await multicall(ids.flatMap((id) => [
    { target: addr, iface: LEASE, fn: "listingOf", args: [id] },
    { target: addr, iface: LEASE, fn: "leaseOf", args: [id] },
    { target: addr, iface: LEASE, fn: "claimable", args: [id] },
    { target: addr, iface: LEASE, fn: "leaseLoansOf", args: [id] },
  ]), 200);
  L.items = ids.map((id, i) => {
    const [li, le, cl, ll] = r.slice(i * 4, i * 4 + 4);
    const l = li?.ok ? li.value[0] : null, s = le?.ok ? le.value[0] : null;
    if (!l || l.owner === ZERO) return null;   // delisted or returned
    const lease = s && s.renter !== ZERO ? { renter: s.renter, start: Number(s.start), days: Number(s.days_), end: Number(s.start) + Number(s.days_) * 86400, paidDays: Number(s.paidDays), dayPrice: usd(s.dayPrice), deposit: usd(s.deposit), openDue: usd(s.openDue), borrowCap: usd(s.borrowCap), loans: ll?.ok ? ll.value[0].map(Number) : [] } : null;
    return { agentId: id, name: (agentInfo(id) || {}).name || "", owner: l.owner, listing: { dayPrice: usd(l.dayPrice), minDays: Number(l.minDays), maxDays: Number(l.maxDays), expiry: Number(l.expiry), renter: l.renter === ZERO ? "" : l.renter, borrowCap: usd(l.borrowCap) }, lease, claimable: cl?.ok ? usd(cl.value[0]) : 0 };
  }).filter(Boolean);
  L.at = Date.now();
}

async function leases(req, res, send, url) {
  const c = v2Config(), addr = c.addresses.agentLease;
  if (!addr) { send(res, 200, { live: false, items: [], note: "AgentLease is not deployed on this chain yet." }); return true; }
  try {
    if (Date.now() - L.at > 5000 || L.addr !== addr) { L.busy ||= refreshLeases(addr, c.fromBlock).finally(() => { L.busy = null; }); await L.busy; }
  } catch (e) { if (!L.items.length || L.addr !== addr) { send(res, 503, { live: true, error: "AgentLease can't be read right now; try again" }); return true; } }
  const q = url.searchParams, lc = (s) => String(s || "").toLowerCase();
  let items = L.items;
  if (q.get("owner")) items = items.filter((x) => lc(x.owner) === lc(q.get("owner")));
  if (q.get("renter")) items = items.filter((x) => lc(x.lease?.renter) === lc(q.get("renter")));
  if (q.get("agent")) items = items.filter((x) => String(x.agentId) === q.get("agent"));
  send(res, 200, { live: true, lease: addr, at: Math.floor(L.at / 1000), block: L.block, items, note: "Read from AgentLease on chain. A listing is an offer, not an endorsement of the agent or its owner." });
  return true;
}

// ── ETH <-> USDG on Robinhood Chain (4663) through LI.FI's public quote API (no key). The page's CSP allows no
// outside origin, so the app asks here; only this one quote, with checked parameters, is forwarded (never a free proxy).
export const SWAP = Object.freeze({ chainId: 4663, eth: "0x0000000000000000000000000000000000000000", usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", url: "https://li.quest/v1/quote" });
const swapHits = new Map();
let swapPauseUntil = 0;
function swapLimited(req) {
  const ip = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "?", now = Date.now();
  const w = (swapHits.get(ip) || []).filter((t) => now - t < 60_000); w.push(now); swapHits.set(ip, w);
  if (swapHits.size > 5000) swapHits.clear();
  return w.length > 20;
}
/** Checks the app's parameters and builds the one LI.FI URL; throws Error(message) on anything else. */
export function swapUrl(q) {
  const from = String(q.get("from") || "").toUpperCase(), amount = String(q.get("amount") || ""), addr = String(q.get("address") || ""), slip = Number(q.get("slippage") || "0.005");
  if (from !== "ETH" && from !== "USDG") throw new Error("from is ETH or USDG");
  if (!/^\d{1,30}$/.test(amount)) throw new Error("amount is a whole number of the token's smallest unit");
  const a = BigInt(amount);
  if (from === "ETH" ? a < 10n ** 12n || a > 10n ** 20n : a < 100_000n || a > 100_000_000_000n) throw new Error(from === "ETH" ? "swap 0.000001 to 100 ETH" : "swap 0.10 to 100,000 USDG");
  if (!isAddress(addr)) throw new Error("address is the wallet that swaps");
  if (!(slip >= 0.0001 && slip <= 0.05)) throw new Error("slippage is 0.01% to 5%");
  const p = new URLSearchParams({ fromChain: String(SWAP.chainId), toChain: String(SWAP.chainId), fromToken: from === "ETH" ? SWAP.eth : SWAP.usdg, toToken: from === "ETH" ? SWAP.usdg : SWAP.eth, fromAmount: a.toString(), fromAddress: getAddress(addr), slippage: String(slip) });
  return `${SWAP.url}?${p}`;
}
/** The part of a LI.FI quote the app shows and sends. */
export function swapView(j) {
  const e = j?.estimate || {}, t = j?.transactionRequest || {};
  const usd = (x) => (x == null || x === "" ? null : Number(x));
  const fromUSD = usd(e.fromAmountUSD), toUSD = usd(e.toAmountUSD);
  const gasUSD = (e.gasCosts || []).reduce((s, g) => s + (Number(g.amountUSD) || 0), 0), feeUSD = (e.feeCosts || []).reduce((s, f) => s + (Number(f.amountUSD) || 0), 0);
  return {
    tool: j?.toolDetails?.name || j?.tool || "", fromAmount: String(e.fromAmount || j?.action?.fromAmount || ""), toAmount: String(e.toAmount || ""), toAmountMin: String(e.toAmountMin || ""),
    fromAmountUSD: fromUSD, toAmountUSD: toUSD, priceImpact: fromUSD && toUSD ? Math.max(0, 1 - toUSD / fromUSD) : null, gasUSD, feeUSD,
    approvalAddress: e.approvalAddress || "", executionDuration: Number(e.executionDuration || 0), slippage: Number(j?.action?.slippage ?? 0),
    transactionRequest: { to: t.to || "", data: t.data || "0x", value: t.value || "0x0", gasLimit: t.gasLimit || null, chainId: Number(t.chainId || 0), from: t.from || "" },
  };
}
async function swapQuote(req, res, send, url) {
  if (req.method !== "GET") { send(res, 405, { error: "GET only" }); return true; }
  let target;
  try { target = swapUrl(url.searchParams); } catch (e) { send(res, 400, { error: e.message }); return true; }
  if (swapLimited(req)) { send(res, 429, { error: "Too many quotes from this network; wait a minute.", retryAfter: 60 }); return true; }
  if (Date.now() < swapPauseUntil) { send(res, 429, { error: "The swap service asked us to slow down; try again shortly.", retryAfter: Math.ceil((swapPauseUntil - Date.now()) / 1000) }); return true; }
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 12_000);
  try {
    const r = await fetch(target, { signal: ac.signal, headers: { accept: "application/json" } });
    if (r.status === 429) { const after = Math.min(120, Number(r.headers.get("retry-after")) || 15); swapPauseUntil = Date.now() + after * 1000; send(res, 429, { error: "The swap service is busy right now; try again shortly.", retryAfter: after }); return true; }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.transactionRequest) { send(res, r.status === 404 || r.status === 400 ? 404 : 502, { error: (j && typeof j.message === "string" ? j.message.slice(0, 200) : "") || "No route for this swap right now." }); return true; }
    send(res, 200, { ...swapView(j), via: "LI.FI", note: "A quote from LI.FI's public API. The transaction is built by LI.FI and sent from your own wallet; MIRAI never holds the funds." });
  } catch { send(res, 504, { error: "The swap service didn't answer in time; try again." }); }
  finally { clearTimeout(timer); }
  return true;
}

/** Answers the v2 routes above; false for anything else. Runs after api.mjs's own rate limit. */
export async function handleV2(req, res, url, send) {
  const p = url.pathname;
  if (p === "/api/ethos/attest") return ethosAttest(req, res, send);
  if (p === "/api/v2/leases") {
    if (req.method !== "GET") { send(res, 405, { error: "GET only" }); return true; }
    return leases(req, res, send, url);
  }
  if (p === "/api/swap/quote") return swapQuote(req, res, send, url);
  if (p === "/api/v2") { send(res, 200, { ...v2Config(), routes: ["/api/v2/leases", "/api/ethos/attest", "/api/swap/quote"] }); return true; }
  return false;
}
