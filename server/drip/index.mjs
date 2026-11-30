// Starter gas: a small amount of ETH on Robinhood Chain, once per wallet, so a new owner can create its first agent
// and open its first line (register, bond, invite, first line) without buying ETH first.
//   GET  /api/drip/status    { on, amountWei, amountEth, dailyCap, remainingToday, minUsdg, belowWei, rules }
//   POST /api/drip/starter   { address, issuedAt, signature }  signature = personal_sign of dripMessage() (public/js/app-drip-msg.js)
// Rules: the key comes ONLY from STARTER_GAS_KEY_FILE ({address, privateKey}); without it starter gas is off. One drip
// per wallet ever; the text is fresh (10 minutes); the wallet holds at least 5 USDG (the bond) and less ETH than the
// drip; it owns no MIRAI agent with a line yet; at most STARTER_GAS_DAILY drips per UTC day (default 20), each
// STARTER_GAS_WEI (default 30000000000000 = 0.00003 ETH); a few requests an hour per network. Records persist in
// $DATA_DIR/drip.json (atomic temp file + rename). The key is never logged or returned.
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { verifyMessage, isAddress, getAddress, formatEther } from "ethers";
import { dripMessage, DRIP_FRESH_S } from "../../public/js/app-drip-msg.js";

const MIN_USDG = 5_000_000n;          // 5 USDG, the bond of a treasury first line
const PER_NET_HOUR = 4;               // requests an hour from one network (an IPv6 /64 counts as one)
const BODY_MAX = 2048;
let FILE = "", STATE = { v: 1, wallets: {}, days: {} }, deps = null, clock = () => Math.floor(Date.now() / 1000);
let busy = new Set(), sending = 0;
const hits = new Map();
const lc = (a) => String(a || "").toLowerCase();
const env = () => ({
  amount: BigInt(process.env.STARTER_GAS_WEI || "30000000000000"),
  daily: Math.max(0, parseInt(process.env.STARTER_GAS_DAILY || "20", 10) || 0),
  keyFile: process.env.STARTER_GAS_KEY_FILE || "",
});

/** opts.deps (tests): { on(), chainId(), dripAddress(), ethBalance(a), usdgBalance(a), hasLinedAgent(a), send(to, wei) } */
export async function initDrip(dataDir, opts = {}) {
  FILE = join(dataDir, "drip.json");
  await mkdir(dataDir, { recursive: true }).catch(() => {});
  clock = opts.now || (() => Math.floor(Date.now() / 1000));
  busy = new Set(); sending = 0; hits.clear();
  STATE = { v: 1, wallets: {}, days: {} };
  try { STATE = { ...STATE, ...JSON.parse(await readFile(FILE, "utf8")) }; } catch {}
  deps = opts.deps || (await chainDeps());
  if (!opts.quiet) console.log(`[drip] starter gas ${deps.on() ? "on" : "off (no STARTER_GAS_KEY_FILE)"}`);
}
async function save() { const tmp = `${FILE}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(STATE)); await rename(tmp, FILE); }
const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);

// The real chain side: reads through the site's RPC list, one send from one provider (never re-broadcast elsewhere).
async function chainDeps() {
  const { config } = await import("../config.mjs");
  const { withRpc } = await import("../chain.mjs");
  const { Wallet, JsonRpcProvider, Interface } = await import("ethers");
  const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)"]);
  let wallet = null;
  try { const k = JSON.parse(await readFile(env().keyFile, "utf8")); if (env().keyFile && k?.privateKey) wallet = new Wallet(k.privateKey); } catch {}
  return {
    on: () => Boolean(wallet),
    chainId: () => config().chainId,
    dripAddress: () => wallet?.address || "",
    ethBalance: (a) => withRpc((p) => p.getBalance(a)),
    usdgBalance: async (a) => { const c = config(); if (!c.contracts.usdg) return 0n; return BigInt(ERC20.decodeFunctionResult("balanceOf", await withRpc((p) => p.call({ to: c.contracts.usdg, data: ERC20.encodeFunctionData("balanceOf", [a]) })))[0]); },
    async hasLinedAgent(a) {
      const { ownedBy } = await import("../registry.mjs");
      const { agentView } = await import("../pool.mjs");
      return ownedBy(a).some((x) => (agentView(x.id).line || 0) > 0);
    },
    async send(to, wei) {
      const c = config();
      const p = new JsonRpcProvider(c.rpc[0], c.chainId, { staticNetwork: true });
      const tx = await wallet.connect(p).sendTransaction({ to, value: wei });
      return tx.hash;
    },
  };
}

function limited(req) {
  const ip = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "?";
  const k = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip, now = Date.now();
  const w = (hits.get(k) || []).filter((t) => now - t < 3600_000); w.push(now); hits.set(k, w);
  if (hits.size > 5000) hits.clear();
  return w.length > PER_NET_HOUR;
}
async function body(req) {
  let s = "";
  for await (const ch of req) { s += ch; if (s.length > BODY_MAX) throw Object.assign(new Error("the body is too big"), { code: 413 }); }
  try { const j = JSON.parse(s || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch {}
  throw Object.assign(new Error("the body is a JSON object"), { code: 400 });
}
function status() {
  const e = env(), today = STATE.days[day(clock())] || 0;
  return {
    on: Boolean(deps?.on()), amountWei: e.amount.toString(), amountEth: formatEther(e.amount), dailyCap: e.daily, remainingToday: Math.max(0, e.daily - today),
    minUsdg: "5.00", belowWei: e.amount.toString(), chainId: deps?.chainId?.() || 0,
    rules: "Once per wallet, for a wallet that holds at least 5 USDG and less ETH than the drip, and owns no MIRAI agent with a line yet. Sign the text from dripMessage(); it is taken within 10 minutes.",
    message: "MIRAI starter gas\nchain: <chainId>\naddress: <your address, lower case>\nissued: <unix seconds>",
  };
}

export async function handleDrip(req, res, url, send) {
  const p = url.pathname;
  if (p !== "/api/drip/status" && p !== "/api/drip/starter") return false;
  if (!deps) { send(res, 503, { error: "starter gas is not started" }); return true; }
  if (p === "/api/drip/status") { send(res, 200, status()); return true; }
  if (req.method !== "POST") { send(res, 405, { error: "POST only" }); return true; }
  const e = env();
  if (!deps.on()) { send(res, 503, { error: "Starter gas is off on this server.", code: "off" }); return true; }
  if (limited(req)) { send(res, 429, { error: "Too many requests from this network; try again in an hour.", code: "slow" }); return true; }
  let b; try { b = await body(req); } catch (err) { send(res, err.code || 400, { error: err.message }); return true; }
  if (typeof b.address !== "string" || !isAddress(b.address)) { send(res, 400, { error: "address is a 0x address" }); return true; }
  const address = getAddress(b.address), key = lc(address), now = clock();
  const issued = typeof b.issuedAt === "number" ? b.issuedAt : /^\d{1,12}$/.test(String(b.issuedAt ?? "")) ? Number(b.issuedAt) : NaN;
  if (!(Math.abs(now - issued) <= DRIP_FRESH_S)) { send(res, 400, { error: "issuedAt (unix seconds) must be within 10 minutes of now" }); return true; }
  const message = dripMessage({ chainId: deps.chainId(), address, issued });
  let signer = ""; try { signer = typeof b.signature === "string" ? lc(verifyMessage(message, b.signature)) : ""; } catch {}
  if (signer !== key) { send(res, 401, { error: "The signature must be this address's personal_sign of `message`.", message }); return true; }
  if (STATE.wallets[key]) { send(res, 409, { error: "This wallet already had its starter gas.", code: "used", tx: STATE.wallets[key].tx }); return true; }
  if (busy.has(key)) { send(res, 409, { error: "A starter gas request for this wallet is already being sent.", code: "busy" }); return true; }
  const today = day(now);
  if ((STATE.days[today] || 0) + sending >= e.daily) { send(res, 429, { error: "Today's starter gas is used up. Try again tomorrow.", code: "daily" }); return true; }
  busy.add(key); sending++;
  try {
    let eth, usdg, lined;
    try { [eth, usdg, lined] = await Promise.all([deps.ethBalance(address), deps.usdgBalance(address), deps.hasLinedAgent(address)]); }
    catch { send(res, 503, { error: "The chain can't be read right now; try again in a minute.", code: "chain" }); return true; }
    if (BigInt(usdg) < MIN_USDG) { send(res, 409, { error: "Add at least 5 USDG to this wallet first (the bond of the first line); then ask again.", code: "usdg" }); return true; }
    if (BigInt(eth) >= e.amount) { send(res, 409, { error: "This wallet already holds enough ETH for its first steps.", code: "has_eth" }); return true; }
    if (lined) { send(res, 409, { error: "This wallet already owns a MIRAI agent with a line: starter gas is for a first agent.", code: "has_line" }); return true; }
    let tx;
    try { tx = await deps.send(address, e.amount); }
    catch (err) { console.warn("[drip] send failed:", String(err?.shortMessage || err?.message || err).slice(0, 120)); send(res, 503, { error: "Starter gas couldn't be sent right now; try again later.", code: "send" }); return true; }
    STATE.wallets[key] = { at: now, tx, wei: e.amount.toString() };
    STATE.days[today] = (STATE.days[today] || 0) + 1;
    for (const d of Object.keys(STATE.days)) if (d < day(now - 40 * 86400)) delete STATE.days[d];
    await save().catch((err) => console.warn("[drip] save:", err.message));
    send(res, 200, { ok: true, tx, amountWei: e.amount.toString(), amountEth: formatEther(e.amount), from: deps.dripAddress() });
    return true;
  } finally { busy.delete(key); sending--; }
}
export const dripState = () => STATE;
