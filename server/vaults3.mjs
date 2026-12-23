// The third generation of the vaults (SeatVault2 for $MIRAI, StockVault3 for stock tokens), read live from the chain.
// On their lines the pool refuses pool.borrow: money leaves only through vault.draw, which checks the price first.
// draw and borrow take the same five arguments, so everything that prepares a loan asks borrowPath() where to send it.
//
//   GET /api/seat2?agent=&owner=&amount=   the seat vault, one agent's book, what a stake would open
//   GET /api/stock3?agent=&owner=&token=&amount=   the same for the stock vault
//   GET /api/draw?agent=   where this agent borrows, how much right now and why not more
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Interface, isAddress, getAddress, ZeroAddress } from "ethers";
import { config } from "./config.mjs";
import { withRpc, multicall } from "./chain.mjs";

const ABI_DIR = fileURLToPath(new URL("../contracts/abi/", import.meta.url));
const load = (n) => new Interface(existsSync(ABI_DIR + n + ".json") ? JSON.parse(readFileSync(ABI_DIR + n + ".json", "utf8")) : []);
export const SEAT2 = load("SeatVault2"), MARKET = load("SeatMarket"), STOCK3 = load("StockVault3"), POOL = load("MiraiPool");
const ERC20 = new Interface(["function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);
const s = (v) => (typeof v === "bigint" ? v.toString() : v);
/** What a vault can still give to new lines, of a pool sponsorInfo. The pool keeps every open loan's fee in the vault until
 *  the loan is repaid, at most 1% of the line, so a vault whose last cent is in lines cannot lend on them. That 1% stays
 *  back, for the lines it already gave as well. The pool's own free(), which knows nothing of loans to come, is higher. */
export function roomForLines({ free, delegatedOut, feeLocked }) {
  const owed = (delegatedOut + 99n) / 100n - feeLocked, left = free - (owed > 0n ? owed : 0n);
  return left > 0n ? (left * 100n) / 101n : 0n;
}
const isId = (x) => /^\d{1,12}$/.test(String(x ?? ""));

export async function call(to, iface, fn, args = []) {
  const raw = await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) }));
  return iface.decodeFunctionResult(fn, raw);
}
// a multicall that fails as a whole when one of its reads fails: a half-read vault must never look like an empty one
async function all(calls) {
  const r = await multicall(calls);
  const bad = r.findIndex((x) => !x?.ok);
  if (bad >= 0) throw new Error(`could not read ${calls[bad].fn}`);
  return r.map((x) => x.value);
}

// why nothing can be drawn, in the order of the contracts' own enums
export const SEAT_STOP = ["none", "noBook", "ownerChanged", "notApproved", "overdue", "tooManyLoans", "breaker", "price", "cover", "depth", "lineUsed"];
export const STOCK_STOP = ["none", "noBook", "ownerChanged", "notApproved", "overdue", "tooManyLoans", "breaker", "price", "cover", "tokenCap", "lineUsed"];
const TEXT = {
  noBook: "This agent has no open line in this vault.",
  ownerChanged: "The agent has a new owner. The new owner opens a line of their own.",
  notApproved: "The vault is not approved for this agent yet. The agent's owner approves it once.",
  overdue: "A loan is past its due date. Repay it first.",
  tooManyLoans: "Three loans are open already. Repay one first.",
  breaker: "The vault paused new loans after recent defaults.",
  lineUsed: "The whole line is in use. Repay to borrow again.",
  tokenCap: "Too much is already out against this stock token. Try again later.",
};
const SEAT_TEXT = { price: "The $MIRAI price is moving down fast or its last reading is old. New loans open again once it is steady.", cover: "At today's price the stake does not cover another loan. Add stake or repay.", depth: "The $MIRAI market is too thin for more seat loans right now." };
const STOCK_TEXT = { price: "The stock price is closed, old or jumping, or the token is on hold. New loans open again with the next steady price.", cover: "At today's price the locked tokens do not cover another loan. Add tokens or repay." };
export const stopText = (kind, stop) => (kind === "seat" ? SEAT_TEXT : STOCK_TEXT)[stop] || TEXT[stop] || "";

let ids = { at: 0, key: "", seat: -1, stock: -1 };
export async function sponsorIds() {
  const c = config().contracts, key = `${c.seatVault2}|${c.stockVault3}`;
  if (ids.key === key && Date.now() - ids.at < 3600_000) return ids;
  const one = async (a, i) => (a ? Number((await call(a, i, "sponsorId"))[0]) : -1);
  const [seat, stock] = await Promise.all([one(c.seatVault2, SEAT2), one(c.stockVault3, STOCK3)]);
  ids = { at: Date.now(), key, seat, stock };
  return ids;
}

/** Where a loan of this line's backer is taken: the pool itself, or one of the two vaults. */
export async function pathOf(sponsorId) {
  const c = config().contracts, id = Number(sponsorId);
  if (c.seatVault2 || c.stockVault3) {
    const v = await sponsorIds();
    if (id === v.seat) return { kind: "seat", to: c.seatVault2, iface: SEAT2, fn: "draw" };
    if (id === v.stock) return { kind: "stock", to: c.stockVault3, iface: STOCK3, fn: "draw" };
  }
  return { kind: "pool", to: c.pool, iface: POOL, fn: "borrow" };
}
export async function borrowPath(agent) {
  const c = config().contracts;
  if (!c.seatVault2 && !c.stockVault3) return { kind: "pool", to: c.pool, iface: POOL, fn: "borrow" };
  const [l] = await call(c.pool, POOL, "lines", [BigInt(agent)]);
  return pathOf(l.active ? l.sponsorId : -1);
}
/** The unsigned loan call for a path: the same arguments either way. */
export const borrowTx = (path, args) => ({ to: path.to, value: "0", data: path.iface.encodeFunctionData(path.fn, args) });

/** Why a loan was refused, in plain words: the vault's own reasons first. "" when it was not the vault. */
export function refusal(path, e) {
  if (path.kind === "pool") return "";
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data]) {
    if (typeof d !== "string" || d.length < 10) continue;
    let p = null; try { p = path.iface.parseError(d); } catch {}
    if (p?.name === "CannotDraw") return stopText(path.kind, (path.kind === "seat" ? SEAT_STOP : STOCK_STOP)[Number(p.args[0])]);
    if (p?.name === "OverLimit") return `At most ${(Number(p.args[0]) / 1e6).toFixed(2)} USDG can be drawn on this line right now.`;
    if (p?.name === "BadTerm") return path.kind === "seat" ? "Loans on a seat line run 1 to 10 days." : "Loans on a stock line run 1 to 30 days.";
    if (p?.name === "NotAllowed") return "Only the agent's owner, its registry wallet or an operator the owner set can borrow on its line.";
  }
  return "";
}

/** What this agent can draw right now on a vault line. Null on a line that borrows from the pool directly. */
export async function drawable(agent, path = null) {
  path ||= await borrowPath(agent);
  if (path.kind === "pool") return null;
  const [available, why, price] = await call(path.to, path.iface, "drawable", [BigInt(agent)]);
  const stop = (path.kind === "seat" ? SEAT_STOP : STOCK_STOP)[Number(why)] || "none";
  return { available: s(available), stop, why: stopText(path.kind, stop), price: s(price) };
}

// ── the seat vault ──
let seatCache = { at: 0, v: null };
export async function seatState() {
  if (seatCache.v && Date.now() - seatCache.at < 15_000 && seatCache.v.vault === config().contracts.seatVault2) return seatCache.v;
  const c = config().contracts, V = c.seatVault2;
  const on = (fn, args = []) => ({ target: V, iface: SEAT2, fn, args });
  const [[token], [market], [sid], [r], [t], room, [broken], [line1]] = await all([on("stakeToken"), on("market"), on("sponsorId"), on("rules"), on("totals"), on("weekRoom"), on("breakerTripped"), on("tierCeiling", [1])]);
  const mk = (fn) => ({ target: market, iface: MARKET, fn });
  const [[info], [dec], [lp, calm, live], [posted, at], [spot], [low, high, full], [depth]] = await all([
    { target: c.pool, iface: POOL, fn: "sponsorInfo", args: [sid] }, { target: token, iface: ERC20, fn: "decimals" },
    mk("lendingPrice"), mk("postedPrice"), mk("spotPrice"), mk("week"), mk("depth"),
  ]);
  const cover = Number(calm ? r.calmCoverBps : r.strictCoverBps);
  const v = {
    vault: V, token, decimals: Number(dec), sponsorId: s(sid), pool: c.pool,
    backing: s(info.backing), linesOut: s(info.delegatedOut), free: s(roomForLines(info)), totalStaked: s(t.staked), out: s(t.principalOut), repaid: s(t.repaid),
    price: { lending: s(lp), posted: s(posted), spot: s(spot), at: Number(at), low: s(low), high: s(high), live, calm, fullWeek: full },
    cover, coverCalm: Number(r.calmCoverBps), coverStrict: Number(r.strictCoverBps), rescue: Number(r.rescueBps), seize: Number(r.seizeBps),
    minLine: s(r.minOpenLine), line1: s(line1), lineStep: "5000000", maxLoanDays: Number(r.maxLoanTerm) / 86400, maxOpenLoans: Number(r.maxOpenLoans),
    releaseDelay: Number(r.releaseDelay), callDelay: Number(r.callDelay), cooldown: Number(r.ownerCooldown), reopenWait: Number(r.reopenWait),
    room: { open: s(room[0]), raise: s(room[1]), depth: s((depth * BigInt(r.depthShareBps)) / 10000n) }, breaker: broken,
  };
  seatCache = { at: Date.now(), v };
  return v;
}

export async function handleSeat2(req, res, url, send) {
  const c = config().contracts, q = url.searchParams;
  if (!c.seatVault2) return send(res, 404, { error: "no seat vault" });
  try {
    const V = c.seatVault2, st = await seatState();
    const out = { ...st, now: Math.floor(Date.now() / 1000), book: null, wallet: null, mayOpenAt: 0, supports: null, approved: null };
    const agent = q.get("agent"), owner = q.get("owner"), amount = q.get("amount");
    const on = (fn, args) => ({ target: V, iface: SEAT2, fn, args });
    if (isId(agent)) {
      const id = BigInt(agent);
      const [[b], loans, h, d, [line], [ok]] = await all([on("books", [id]), on("openLoansOf", [id]), on("health", [id]), on("drawable", [id]), { target: c.pool, iface: POOL, fn: "lines", args: [id] }, { target: c.pool, iface: POOL, fn: "isAuthorized", args: [id, V] }]);
      const stop = SEAT_STOP[Number(d[1])] || "none";
      out.approved = ok;
      out.book = { owner: b.owner, tier: Number(b.tier), counted: Number(b.counted), open: b.open, defaulted: b.defaulted, staked: s(b.staked), pending: s(b.pendingRelease), releaseAt: Number(b.releaseAt), calledAt: Number(b.calledAt), fees: s(b.fees), line: line.active && s(line.sponsorId) === st.sponsorId ? s(line.delegatedIn) : "0", out: s(line.principalOut), openLoans: loans[0].map(Number), stakeValue: s(h[0]), owed: s(h[1]), thin: h[2], available: s(d[0]), stop, why: stopText("seat", stop) };
    }
    if (owner && isAddress(owner)) {
      const o = getAddress(owner);
      const [[bal], [may]] = await all([{ target: st.token, iface: ERC20, fn: "balanceOf", args: [o] }, on("mayOpenAt", [o])]);
      out.wallet = s(bal); out.mayOpenAt = Number(may);
    }
    if (amount && /^\d{1,40}$/.test(amount)) { const [line, live] = await call(V, SEAT2, "supportedBy", [BigInt(amount)]); out.supports = { line: s(line), live }; }
    return send(res, 200, out);
  } catch { return send(res, 502, { error: "could not read the seat vault right now" }); }
}

// ── the stock vault ──
export async function handleStock3(req, res, url, send) {
  const c = config().contracts, q = url.searchParams;
  if (!c.stockVault3) return send(res, 404, { error: "no stock vault" });
  try {
    const V = c.stockVault3, on = (fn, args = []) => ({ target: V, iface: STOCK3, fn, args });
    const [[sid], [r], [broken]] = await all([on("sponsorId"), on("vaultRules"), on("breakerTripped")]);
    const [[info]] = await all([{ target: c.pool, iface: POOL, fn: "sponsorInfo", args: [sid] }]);
    const out = { vault: V, pool: c.pool, sponsorId: s(sid), free: s(roomForLines(info)), maxLine: s(r.maxLine), maxLoanDays: Number(r.maxLoanTerm) / 86400, maxOpenLoans: Number(r.maxOpenLoans), breaker: broken, now: Math.floor(Date.now() / 1000), position: null, approved: null, token: null };
    const agent = q.get("agent"), token = q.get("token"), amount = q.get("amount"), owner = q.get("owner");
    if (isId(agent)) {
      const id = BigInt(agent);
      const [[p], loans, d, [line], [ok]] = await all([on("positions", [id]), on("openLoansOf", [id]), on("drawable", [id]), { target: c.pool, iface: POOL, fn: "lines", args: [id] }, { target: c.pool, iface: POOL, fn: "isAuthorized", args: [id, V] }]);
      const stop = STOCK_STOP[Number(d[1])] || "none";
      out.approved = ok;
      out.position = { depositor: p.depositor, token: p.token === ZeroAddress ? "" : p.token, amount: s(p.amount), open: p.open, line: line.active && s(line.sponsorId) === out.sponsorId ? s(line.delegatedIn) : "0", out: s(line.principalOut), openLoans: loans[0].map(Number), available: s(d[0]), stop, why: stopText("stock", stop) };
    }
    if (token && isAddress(token)) {
      const t = getAddress(token), a = amount && /^\d{1,40}$/.test(amount) ? BigInt(amount) : 0n;
      const rows = await multicall([on("canOpen", [t]), on("valueOf", [t, a]), ...(owner && isAddress(owner) ? [{ target: t, iface: ERC20, fn: "balanceOf", args: [getAddress(owner)] }] : [])]);
      out.token = { address: t, canOpen: Boolean(rows[0]?.ok && rows[0].value[0]), value: rows[1]?.ok ? s(rows[1].value[0]) : null, wallet: rows[2]?.ok ? s(rows[2].value[0]) : null };
    }
    return send(res, 200, out);
  } catch { return send(res, 502, { error: "could not read the stock vault right now" }); }
}

export async function handleDraw(req, res, url, send) {
  const agent = url.searchParams.get("agent");
  if (!isId(agent)) return send(res, 400, { error: "agent must be an ERC-8004 agent id" });
  try {
    const path = await borrowPath(agent), d = await drawable(agent, path);
    return send(res, 200, { agent: Number(agent), kind: path.kind, to: path.to, fn: path.fn, ...(d || {}) });
  } catch { return send(res, 502, { error: "could not read this agent's line right now" }); }
}
