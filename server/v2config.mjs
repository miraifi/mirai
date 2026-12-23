// MIRAI v2 for Go mode (M6): the addresses of the v2 contracts, which are built and tested but not deployed on
// Robinhood Chain yet, and the two small server routes Go mode needs for them.
//
// Addresses live in a "v2" block beside the v1 ones: config/deployments.json → "4663": { …, "v2": { "autoRepay": …,
// "fromBlock": … } }, or the LOCAL_DEPLOYMENTS file on a local chain (CHAIN_ID=31337). A key that is missing, empty or
// not an address is "" and Go mode shows that feature as not live yet. Nothing here invents an address or a figure.
//
//   GET  /api/v2/leases            agents listed on AgentLease: terms, a running lease, rent ready to collect
//   GET  /api/ethos/lane, GET and POST /api/ethos/attest   the Ethos lane (server/ethos.mjs)
//   GET  /api/swap/quote           ETH <-> USDG on chain 4663: one LI.FI quote, parameters checked (the app's Funds)
//
// Hook-up (two lines, see docs/go-mode/INTEGRATION.md): `v2: v2Public()` in config.mjs publicConfig(), and
// `if (await handleV2(req, res, url, send)) return true;` in api.mjs handleApi().
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAddress, getAddress, Interface } from "ethers";

/** Every v2 address Go mode may read. GuardianPause is abstract (a base of the five governance contracts). */
export const V2_KEYS = Object.freeze(["autoRepay", "lineKey", "agentLease", "incomeRouter", "ethosLane", "tokenSeatVault", "poolSteward", "revenueRouter", "buyAndBack", "dailySplit", "dailyFeeder", "timelock"]);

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

/** The same list for the keeper (keeper-agents.mjs): at most a few seconds old, empty while there is no contract. */
export async function leasesNow() {
  const c = v2Config(), addr = c.addresses.agentLease;
  if (!addr) return [];
  if (Date.now() - L.at > 5000 || L.addr !== addr) { L.busy ||= refreshLeases(addr, c.fromBlock).finally(() => { L.busy = null; }); await L.busy; }
  return L.items;
}

async function leases(req, res, send, url) {
  const c = v2Config(), addr = c.addresses.agentLease;
  if (!addr) { send(res, 200, { live: false, items: [], note: "AgentLease is not deployed on this chain yet." }); return true; }
  try { await leasesNow(); }
  catch (e) { if (!L.items.length || L.addr !== addr) { send(res, 503, { live: true, error: "AgentLease can't be read right now; try again" }); return true; } }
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
  if (p.startsWith("/api/ethos/")) return (await import("./ethos.mjs")).handleEthos(req, res, url, send, v2Config().addresses.ethosLane);
  if (p === "/api/v2/leases") {
    if (req.method !== "GET") { send(res, 405, { error: "GET only" }); return true; }
    return leases(req, res, send, url);
  }
  if (p === "/api/swap/quote") return swapQuote(req, res, send, url);
  if (p === "/api/v2") { send(res, 200, { ...v2Config(), routes: ["/api/v2/leases", "/api/ethos/lane", "/api/ethos/attest", "/api/swap/quote"] }); return true; }
  return false;
}
