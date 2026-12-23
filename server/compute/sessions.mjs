// MIRAI Compute sessions: the operator side. A holder puts hour tokens in escrow on-chain (ComputeDesk.start), then
// asks this service to rent the machine. The service rents it at the GPU provider with the holder's own SSH key,
// counts the minutes it ran, releases it, and settles the session on-chain: used hours are burned and paid to the
// provider payout from the series' reserve, the rest returns to the holder.
//
//   POST /api/compute/session/open    { sessionId, expiry, sig }      → { token }   prove you are the session's wallet
//   POST /api/compute/session/launch  { sessionId, token, sshKey }    → the session  rent the machine
//   GET  /api/compute/session         ?id=&token=                     → the session  state, SSH command, minutes used
//   POST /api/compute/session/stop    { sessionId, token }            → the session  release the machine and settle
//   GET  /api/compute/session/plan    ?gpu=&hours=&wallet=&max_usdg=  → UNSIGNED txs for an agent: buy what is missing, escrow
//   GET  /api/compute/session/sign    ?id=                            → the text to sign for open
//
// `sig` is a plain signed message (see openMessage). Runs only when a provider is configured (providers.mjs) and
// COMPUTE_OPERATOR_KEY_FILE names the key of the desk's operator ({ address, privateKey }); that key needs a little
// ETH for gas and can move no funds: it can only settle or cancel open sessions.
//
// What protects whom:
//   holder  · a machine that never comes up, or a launch refused for any reason, is cancelled on-chain: every hour
//             returns. Time counts only while the machine is running (settled at 10 minutes at least, see MIN_BILL_MINUTES), and it starts once the machine's GPU has passed
//             a short job (gpucheck.mjs); a machine that fails it is handed back and another one is rented. A machine
//             that drops off the network stops counting at that moment. If this service vanishes the holder takes the
//             whole escrow back after the contract's session timeout (reclaim).
//   desk    · a machine is released when its escrow is used up, and well before the reclaim time; the provider is
//             also told to stop it by itself (stopAt). A machine priced far above the board price is refused.
import { roomy } from "../keeper-turn.mjs";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Contract, Interface, Wallet, verifyMessage, formatUnits, parseUnits, isAddress, getAddress } from "ethers";
import { config } from "../config.mjs";
import { withRpc } from "../chain.mjs";
import { deskState, refreshDesk, hoursOf } from "./desk.mjs";
import { DESK_ABI } from "../../public/js/compute-abi.js";
import { priceOf } from "./prices.mjs";
import { providerFromEnv } from "./providers.mjs";

const ABI = [
  "function operator() view returns (address)",
  "function sessionInfo(uint256 sessionId) view returns (tuple(address user, uint32 seriesId, uint64 startedAt, uint64 reclaimAt, uint8 status, uint256 hoursWad, uint256 usedWad))",
  "function settle(uint256 sessionId, uint256 usedWad)",
  "function cancel(uint256 sessionId)",
];
const OPEN = 1;                                           // ComputeDesk.SessionStatus.Open
const MINUTE_WAD = 10n ** 18n / 60n;
const ACTIVE = new Set(["launching", "running", "closing"]);
const num = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d; };

export const sessionsStatus = { enabled: false, provider: "", operator: "", why: "not configured", active: 0, lastError: "" };
let provider = null, key = null, FILE = "", DB = { sessions: {} }, busy = false, timer = null, fundsTimer = null;
let T = {};                                               // timings (ms), read once at start; tests shorten them

export const openMessage = (sessionId, wallet, expiry) => `MIRAI Compute session\nsession: ${sessionId}\nwallet: ${String(wallet).toLowerCase()}\nexpiry: ${expiry}`;
const SSH_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{40,2000}={0,3}( [\x20-\x7e]{0,100})?$/;
export const sshKeyOk = (k) => typeof k === "string" && SSH_RE.test(k.trim());
const sha = (s) => createHash("sha256").update(s).digest("hex");

function save() { if (!FILE) return; const tmp = FILE + ".tmp"; writeFileSync(tmp, JSON.stringify(DB), { mode: 0o600 }); renameSync(tmp, FILE); }
const rec = (id) => DB.sessions[String(id)] || null;
const count = () => Object.values(DB.sessions).filter((r) => ACTIVE.has(r.state)).length;

// how a session is counted: by the second (default), or by the whole minute (COMPUTE_BILL_BY=minute)
export const BILL_BY = process.env.COMPUTE_BILL_BY === "minute" ? "minute" : "second";
// time used so far, rounded up to the second (or the minute), never above the escrow; whole hours stay exact
export function usedWadOf(r, now = Date.now(), by = BILL_BY) {
  if (!r.runAt) return 0n;
  const end = r.endAt || now;
  let wad;
  if (by === "minute") {
    const minutes = BigInt(Math.max(0, Math.ceil((end - r.runAt) / 60000 - 1e-9)));
    wad = (minutes / 60n) * 10n ** 18n + (minutes % 60n) * MINUTE_WAD;
  } else {
    const secs = BigInt(Math.max(0, Math.ceil((end - r.runAt) / 1000 - 1e-9)));
    wad = (secs * 10n ** 18n + 3599n) / 3600n;                                // one second = 1/3600 hour, rounded up a wei
  }
  const cap = BigInt(r.hoursWad);
  return wad > cap ? cap : wad;
}
const SECOND_WAD = 10n ** 18n / 3600n;
// the least a session that ran is settled at (COMPUTE_MIN_BILL_MINUTES, 10 by default): the machine starts and passes
// its GPU test before any time counts, so a session of a few seconds would cost more than it pays. It does not apply
// when the machine failed on the provider's side (r.actual: dropped off the network or stopped there), and it is never
// more than the hours in escrow. What a running session shows as used stays the real time.
export const MIN_BILL_MINUTES = (() => { const v = Number(process.env.COMPUTE_MIN_BILL_MINUTES); return process.env.COMPUTE_MIN_BILL_MINUTES && Number.isInteger(v) && v >= 0 && v <= 60 ? v : 10; })();
export function billedWadOf(r, now = Date.now(), by = BILL_BY, minMinutes = MIN_BILL_MINUTES) {
  const used = usedWadOf(r, now, by);
  if (used === 0n || r.actual || !(minMinutes > 0)) return used;
  const least = BigInt(minMinutes) * MINUTE_WAD, cap = BigInt(r.hoursWad);
  const want = used > least ? used : least;
  return want > cap ? cap : want;
}
// the wall-clock moment the machine must be released: escrow used up, or the margin before the holder could reclaim
const escrowEnd = (r) => r.runAt + Math.floor(Number(formatUnits(BigInt(r.hoursWad), 18)) * 3600_000);
const limitOf = (r) => Math.min(escrowEnd(r), r.reclaimAt * 1000 - T.margin);

function view(r, withSsh = false) {
  const used = usedWadOf(r), left = BigInt(r.hoursWad) - used;
  const o = {
    id: r.id, state: r.state, gpu: r.gpu, gpuName: r.gpuName, series: r.series, hours: Number(formatUnits(BigInt(r.hoursWad), 18)),
    usedMinutes: Number(used / MINUTE_WAD), leftMinutes: Number(left / MINUTE_WAD),
    usedSeconds: Number(used / SECOND_WAD), leftSeconds: Number(left / SECOND_WAD), billedBy: BILL_BY, minBillMinutes: MIN_BILL_MINUTES,
    launchedAt: r.launchAt || 0, runningSince: r.runAt || 0, endsAt: r.runAt && !r.endAt ? limitOf(r) : 0, endedAt: r.endAt || 0,
    reclaimAt: r.reclaimAt, machine: r.gpuType || "", tx: r.tx || "", why: r.why || "", checking: Boolean(r.state === "launching" && r.upAt),
  };
  if (withSsh && r.state === "running" && r.ssh) { o.ssh = r.ssh; if (r.jupyter) o.jupyter = { port: 8888, token: r.jupyter }; }
  return o;
}
// what anyone may know about a session this service handles (no connection details)
export const sessionPublic = (id) => { const r = rec(id); if (!r) return null; const v = view(r); return { state: r.state, usedMinutes: v.usedMinutes, usedSeconds: v.usedSeconds, billedBy: v.billedBy, why: r.why || "" }; };

async function onchain(id) {
  const d = deskState();
  return withRpc(async (p) => { const x = await new Contract(d.address, ABI, p).sessionInfo(id); return { user: x.user, series: Number(x.seriesId), reclaimAt: Number(x.reclaimAt), status: Number(x.status), hoursWad: x.hoursWad }; });
}
async function send(fn, args) {
  const d = deskState();
  return withRpc(async (p) => {
    const c = new Contract(d.address, ABI, new Wallet(key.privateKey, p));
    await c[fn].staticCall(...args);
    const tx = await c[fn](...args, { gasLimit: roomy(await c[fn].estimateGas(...args)) });
    const rc = await tx.wait();
    if (!rc || rc.status !== 1) throw new Error("the settlement failed on chain");
    return tx.hash;
  });
}

// close a session on-chain: settle what was used, or cancel when nothing was
async function close(r) {
  const used = billedWadOf(r);
  const x = await onchain(r.id);
  if (x.status !== OPEN) { r.state = "closed"; r.why ||= "closed on-chain by another path"; return; }
  r.tx = used > 0n ? await send("settle", [r.id, used]) : await send("cancel", [r.id]);
  r.usedWad = used.toString();
  r.state = used > 0n ? "settled" : "cancelled";
  console.log(`[compute] session #${r.id} ${r.state} · ${Number(used / MINUTE_WAD)} min · ${r.tx}`);
  refreshDesk().catch(() => {});
}

// rents a machine for this session at a price near the board's; throws ProviderError when none can be had
async function rent(r) {
  const hoursMs = Math.floor(Number(formatUnits(BigInt(r.hoursWad), 18)) * 3600_000);
  const hardStop = Math.min(Date.now() + hoursMs + T.launch, r.reclaimAt * 1000 - T.margin) + 5 * 60_000;
  // the board's price, else the one posted on the desk; with neither there is no limit to hold a machine to, so none is rented
  const ref = priceOf(r.gpu) || deskState().gpus.find((g) => g.key === r.gpu)?.price || 0;
  if (!(ref > 0)) throw Object.assign(new Error("no reference price for this GPU"), { price: true });
  const cap = ref * (1 + num("COMPUTE_MAX_OVER_BPS", 2500) / 10000);
  const tag = `mirai-${config().chainId}-${r.id}`;
  const m = await provider.launch({ gpu: r.gpu, name: tag, sshKey: r.sshKey, stopAt: hardStop, idem: `${tag}-${sha(r.sshKey).slice(0, 8)}${r.tries > 1 ? `-${r.tries}` : ""}`, maxCost: cap, avoid: r.avoid || [], jupyter: r.jupyter || "" });
  if (m.costPerHour > cap) { await provider.terminate(m.id).catch(() => {}); throw Object.assign(new Error("dearer than the limit"), { price: true }); }
  return m;
}

// One look at a machine that is coming up. Pure apart from the calls it is handed, so the tests drive it directly:
//   { go: "wait" }            nothing to do yet
//   { go: "run", ssh, cost }  it is up and its GPU has passed the test: time starts now
//   { go: "swap", why }       hand it back and rent another one
//   { go: "stop", why }       give up; every hour returns
export async function launchStep(r, prov, t, now = () => Date.now()) {
  const p = await prov.get(r.podId);
  const late = now() - r.launchAt > t.launch;
  const tired = "The machine did not come up in time. Nothing was used; your hours are back in your wallet.";
  if (p.status !== "running" && p.status !== "starting") return late ? { go: "stop", why: tired } : { go: "swap", why: "it stopped before it came up" };
  if (p.status === "running") {
    r.upAt ||= now();
    const c = prov.check ? await prov.check(r.podId, r.gpu).catch(() => null) : { ok: true };
    if (c?.ok) return { go: "run", ssh: p.ssh, cost: p.costPerHour };
    if (late) return { go: "stop", why: tired };
    if (c) return { go: "swap", why: c.why };
    return now() - r.upAt > t.check ? { go: "swap", why: "its GPU gave no answer" } : { go: "wait" };
  }
  if (late) return { go: "stop", why: tired };
  return now() - (r.machineAt || r.launchAt) > t.machine ? { go: "swap", why: "it took too long to start" } : { go: "wait" };
}
// a running machine that cannot be reached: counted up to the moment it was last there, and ended if it stays away
export function awayStep(r, p, t, now = Date.now()) {
  if (!p.unreachable) { r.awayAt = 0; return false; }
  r.awayAt ||= now;
  return now - r.awayAt > t.away;
}

const MACHINES = 3;                                       // tries per session before the hours go back
async function swap(r, why) {
  console.warn(`[compute] session #${r.id}: machine ${r.tries || 1} handed back: ${why}`);
  if (r.podId) await provider.terminate(r.podId);         // throws → this machine is looked at again on the next pass
  if (r.machineKey) r.avoid = [...new Set([...(r.avoid || []), r.machineKey])];
  r.podId = ""; r.upAt = 0;
  const giveUp = (w) => { r.state = "closing"; r.endAt = Date.now(); r.why = w; r.sshKey = ""; };
  if ((r.tries || 1) >= MACHINES || !r.sshKey) return giveUp("None of the machines we got worked properly. Nothing was used; your hours are back in your wallet.");
  r.tries = (r.tries || 1) + 1; r.pending = true; save();
  try {
    const m = await rent(r);
    Object.assign(r, { podId: m.id, gpuType: m.gpuType, costPerHour: m.costPerHour, machineKey: m.key || "", machineAt: Date.now(), why: "The first machine did not work properly, so another one is starting. Nothing is counted yet." });
    console.log(`[compute] session #${r.id} launching ${m.gpuType} (${m.id}), machine ${r.tries}`);
  } catch (e) {
    console.warn(`[compute] relaunch #${r.id}:`, e.message);
    giveUp("The machine did not work properly and no other one is free right now. Nothing was used; your hours are back in your wallet.");
  } finally { r.pending = false; }
}

async function step(r) {
  if (r.state === "launching") {
    const s = r.podId ? await launchStep(r, provider, T) : { go: "swap", why: "this service restarted while it was being replaced" };
    if (r.state !== "launching") return;                  // the holder cancelled in the meantime
    if (s.go === "run") { Object.assign(r, { state: "running", runAt: Date.now(), ssh: s.ssh, costPerHour: s.cost || r.costPerHour, why: "", sshKey: "" }); console.log(`[compute] session #${r.id} running on ${r.gpuType}, GPU test passed`); }
    else if (s.go === "swap") await swap(r, s.why);
    else if (s.go === "stop") { r.why = s.why; r.state = "closing"; r.endAt = Date.now(); r.sshKey = ""; }
    return;
  }
  if (r.state === "running") {
    const now = Date.now(), limit = limitOf(r);
    if (now >= limit) { r.endAt = Math.min(limit, r.awayAt || limit); r.state = "closing"; r.why ||= limit < escrowEnd(r) ? "Closed at the session's time limit; unused hours returned." : "The hours in escrow were used up."; return; }
    const p = await provider.get(r.podId);
    if (r.state !== "running") return;
    const lost = awayStep(r, p, T);
    if (p.unreachable && !lost) return;                   // asked again on the next pass
    if (lost) { r.endAt = r.awayAt; r.state = "closing"; r.why ||= "The machine dropped off the network. Only the time before that is counted."; r.actual = true; return; }
    if (p.status === "running") { if (p.ssh) r.ssh = p.ssh; return; }
    r.endAt = now; r.state = "closing"; r.why ||= "The machine stopped at the provider. Only the time it ran is counted."; r.actual = true;
    return;
  }
  if (r.state === "closing") {
    if (r.podId && !r.released) { await provider.terminate(r.podId); r.released = true; r.ssh = null; }
    await close(r);
  }
}

async function tick() {
  if (busy || !sessionsStatus.enabled) return;
  busy = true;
  try {
    for (const r of Object.values(DB.sessions)) {
      if (!ACTIVE.has(r.state)) continue;
      const before = r.state;
      try { await step(r); if (r.state === "closing" && before !== "closing") await step(r); r.err = 0; sessionsStatus.lastError = ""; }
      catch (e) { r.err = (r.err || 0) + 1; sessionsStatus.lastError = `#${r.id}: ${e.shortMessage || e.message}`; if (r.err === 1 || r.err % 20 === 0) console.warn("[compute] session", sessionsStatus.lastError); }
      save();
    }
    sessionsStatus.active = count();
  } finally { busy = false; }
}
const soon = () => setTimeout(() => tick().catch(() => {}), 50).unref?.();

// ── requests
class Refuse extends Error { constructor(code, message) { super(message); this.code = code; } }
function auth(id, token) {
  const r = rec(id);
  if (!r || !r.tokenHash || !token || r.tokenExp < Date.now()) throw new Refuse(401, "Sign in to this session first.");
  const a = Buffer.from(sha(String(token)), "hex"), b = Buffer.from(r.tokenHash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Refuse(401, "Sign in to this session first.");
  return r;
}

export async function openSession({ sessionId, expiry, sig }) {
  if (!sessionsStatus.enabled) throw new Refuse(503, "GPU sessions are not connected yet.");
  const id = Number(sessionId), exp = Number(expiry), now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(id) || id < 0) throw new Refuse(400, "sessionId");
  if (!(exp > now) || exp > now + 900) throw new Refuse(400, "expiry must be within the next 15 minutes");
  const x = await onchain(id).catch(() => null);
  if (!x || !x.status) throw new Refuse(404, "No such session on the contract.");
  let who = ""; try { who = verifyMessage(openMessage(id, x.user, exp), String(sig)); } catch {}
  if (who.toLowerCase() !== x.user.toLowerCase()) throw new Refuse(401, "The signature is not from the wallet that started this session.");
  const s = deskState().series[x.series];
  let r = rec(id);
  if (!r) r = DB.sessions[String(id)] = { id, user: x.user, series: x.series, gpu: s?.gpu || "", gpuName: s?.gpuName || "", hoursWad: x.hoursWad.toString(), reclaimAt: x.reclaimAt, state: x.status === OPEN ? "new" : "closed", createdAt: Date.now() };
  const token = randomBytes(32).toString("hex");
  r.tokenHash = sha(token); r.tokenExp = Date.now() + 7 * 86400_000;
  save();
  return { token, session: view(r, true) };
}

export async function launchSession({ sessionId, token, sshKey }) {
  const r = auth(sessionId, token);
  if (r.state !== "new") { if (ACTIVE.has(r.state)) return view(r, true); throw new Refuse(409, "This session is already closed."); }
  if (!sshKeyOk(sshKey)) throw new Refuse(400, "Give an SSH public key (one line, starting with ssh-ed25519 or ssh-rsa).");
  if (r.pending) throw new Refuse(409, "A launch is already under way.");
  const x = await onchain(r.id);
  if (x.status !== OPEN) { r.state = "closed"; save(); throw new Refuse(409, "This session is already closed on the contract."); }
  if (x.reclaimAt * 1000 - Date.now() < T.margin + 10 * 60_000) throw new Refuse(409, "This session is too close to its time limit. Cancel it to get the hours back and start a new one.");
  if (!provider.gpus.includes(r.gpu)) throw new Refuse(409, "This GPU model has no machine behind it yet. Cancel to get the hours back.");
  if (count() >= num("COMPUTE_MAX_SESSIONS", 4)) throw new Refuse(503, "Every machine slot is in use right now. Try again shortly, or cancel to get the hours back.");
  const bal = await provider.balance();
  if (bal != null && bal < num("COMPUTE_MIN_BALANCE", 5)) throw new Refuse(503, "The desk cannot rent a machine right now. Your hours are safe: cancel to get them back.");
  r.pending = true;
  Object.assign(r, { sshKey: sshKey.trim(), tries: 1, avoid: [], upAt: 0 });
  r.jupyter ||= randomBytes(16).toString("hex");          // the notebook's token on this session's machine, shown only to the holder
  try {
    const m = await rent(r);
    Object.assign(r, { state: "launching", podId: m.id, gpuType: m.gpuType, costPerHour: m.costPerHour, machineKey: m.key || "", launchAt: Date.now(), machineAt: Date.now(), why: "" });
    console.log(`[compute] session #${r.id} launching ${m.gpuType} (${m.id})`);
  } catch (e) {
    r.sshKey = "";
    console.warn(`[compute] launch #${r.id}:`, e.message);
    throw new Refuse(503, e.price ? "No machine is on offer near the board price right now. Try again later, or cancel to get the hours back." : e.capacity ? "No machine of this model is free right now. Try again in a few minutes, or cancel to get the hours back." : e.funds ? "The desk cannot rent a machine right now. Your hours are safe: cancel to get them back." : "The GPU provider did not accept the launch. Try again, or cancel to get the hours back.");
  } finally { r.pending = false; save(); sessionsStatus.active = count(); }
  soon();
  return view(r, true);
}

export async function stopSession({ sessionId, token }) {
  const r = auth(sessionId, token);
  if (r.pending) throw new Refuse(409, "A launch is under way. Try again in a moment.");
  if (r.state === "new") { r.state = "closing"; r.endAt = Date.now(); r.why = "Cancelled before a machine was rented. Every hour returned."; }
  else if (r.state === "launching") { r.state = "closing"; r.endAt = Date.now(); r.why = "Cancelled while the machine was starting. Nothing was used."; r.sshKey = ""; }
  else if (r.state === "running") { r.endAt = Math.min(r.awayAt || Date.now(), limitOf(r)); r.state = "closing"; r.why = "Stopped by you."; }
  else return view(r);
  save();
  for (let i = 0; i < 40 && busy; i++) await new Promise((res) => setTimeout(res, 250));
  await tick();
  return view(r);
}

export function getSession({ id, token }) { return view(auth(id, token), true); }

// For agents (MCP gpu_session_prepare): what renting `hours` of `gpu` from `wallet` takes, as UNSIGNED transactions
// for that wallet. Hours it already holds for that GPU go first (the soonest expiry that outlasts the job by a day),
// else it buys what is missing in the shortest open series that does. The last transaction puts the hours in escrow.
// `maxUsdg` is the caller's own budget: a plan that would cost more comes back not ready.
export async function sessionPlan(q) {
  const d = deskState(), gpu = String(q.gpu || "").toLowerCase(), hours = Number(q.hours), max = q.max_usdg == null || q.max_usdg === "" ? null : Number(q.max_usdg);
  if (!isAddress(String(q.wallet || ""))) throw new Refuse(400, "wallet must be the address that signs (0x + 40 hex)");
  if (!(hours >= 1 / 60) || hours > 720) throw new Refuse(400, "hours must be between 0.017 (one minute) and 720");
  if (max != null && !(max >= 0)) throw new Refuse(400, "max_usdg must be a number");
  if (!d.deployed) throw new Refuse(503, "The Compute contract is not deployed.");
  if (d.paused) throw new Refuse(503, "Buying and new sessions are paused right now.");
  const wallet = getAddress(q.wallet), wad = parseUnits(hours.toFixed(6), 18), now = Math.floor(Date.now() / 1000), need = Math.ceil(hours * 3600) + 86400;
  const gpuOf = (id) => d.series[id]?.gpu;
  const H = await hoursOf(wallet);
  const held = H.tokens.filter((t) => !t.expired && t.expiry > now + need && gpuOf(t.series) === gpu).sort((a, b) => a.expiry - b.expiry);
  const enough = held.find((t) => BigInt(t.raw) >= wad);
  let s, have = 0n, buy = 0n, cost = 0n, per = 0n;
  if (enough) { s = d.series[enough.series]; have = BigInt(enough.raw); }
  else {
    s = d.series.filter((x) => x.gpu === gpu && x.open && x.expiry > now + need).sort((a, b) => a.expiry - b.expiry)[0];
    if (!s) throw new Refuse(400, `No ${gpu || "such GPU"} hours are on sale right now that outlast this job. Open: ${d.series.filter((x) => x.open).map((x) => x.gpu).filter((v, i, a) => a.indexOf(v) === i).join(", ") || "none"}.`);
    have = BigInt(held.find((t) => t.series === s.id)?.raw || 0); buy = wad - have;
    if (buy > 0n && buy < 10n ** 18n / 60n) buy = 10n ** 18n / 60n;            // the desk sells at least a minute
  }
  const usdgAddr = config().contracts?.usdg;
  const ERC = new Interface(["function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
  const DESK = new Interface(DESK_ABI);
  const txs = [];
  let maxCost = 0n, bal = 0n;
  if (buy > 0n) {
    await withRpc(async (p) => {
      [cost, per] = await new Contract(d.address, DESK_ABI, p).quote(s.id, buy);
      maxCost = cost + cost / 100n;
      const u = new Contract(usdgAddr, ERC, p);
      const [allow, b] = await Promise.all([u.allowance(wallet, d.address), u.balanceOf(wallet)]); bal = b;
      if (allow < maxCost) txs.push({ step: "approve", to: usdgAddr, value: "0", data: ERC.encodeFunctionData("approve", [d.address, maxCost]), note: `let the Compute contract take at most ${formatUnits(maxCost, 6)} USDG, for this buy only` });
    });
    txs.push({ step: "buy", to: d.address, value: "0", data: DESK.encodeFunctionData("buy", [s.id, buy, maxCost, wallet, -1n]), note: `buy ${formatUnits(buy, 18)} h of ${s.gpuName} (${s.symbol}); refused if the price moved more than 1%` });
  }
  txs.push({ step: "start", to: d.address, value: "0", data: DESK.encodeFunctionData("start", [s.id, wad]), note: `put ${hours} h of ${s.symbol} in escrow for the session` });
  const why = [];
  if (!sessionsStatus.enabled) why.push("GPU sessions are not connected right now.");
  else if (!provider.gpus.includes(gpu)) why.push("This GPU model has no machine behind it yet.");
  else { const b = await provider.balance().catch(() => null); if (b != null && b < num("COMPUTE_MIN_BALANCE", 5)) why.push("The desk cannot rent a machine right now."); }
  if (buy > 0n && bal < maxCost) why.push(`The wallet holds ${formatUnits(bal, 6)} USDG; this needs up to ${formatUnits(maxCost, 6)}.`);
  if (max != null && Number(formatUnits(cost, 6)) > max) why.push(`These hours cost ${formatUnits(cost, 6)} USDG, above max_usdg ${max}.`);
  return {
    chainId: config().chainId, ready: !why.length, refused: why.length ? why.join(" ") : null, wallet, gpu, name: s.gpuName, hours,
    series: { id: s.id, symbol: s.symbol, expiry: s.expiry, token: s.token },
    alreadyHeld: Number(formatUnits(have > wad ? wad : have, 18)), buy: Number(formatUnits(buy, 18)), cost: Number(formatUnits(cost, 6)), maxCost: Number(formatUnits(maxCost, 6)), pricePerHour: Number(formatUnits(per, 6)),
    unsigned: txs,
    next: "Send these in order from the wallet. The start transaction's SessionStarted event carries the sessionId (its first indexed topic); then call gpu_session_launch with it.",
    budget: `The session can never use more than the ${hours} h in escrow: the machine is released when they run out. Time counts by the ${BILL_BY} only while it runs, and what is not used comes back to the wallet as ${s.symbol}.`,
    signer: "the wallet: it sends every transaction and is the only one that can launch, see or stop the session",
    note: "Nothing was sent.",
  };
}

// the text the session's wallet signs to open it (valid 10 minutes)
export async function signText(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 0) throw new Refuse(400, "id must be a session id");
  if (!deskState().deployed) throw new Refuse(503, "The Compute contract is not deployed.");
  const x = await onchain(n).catch(() => null);
  if (!x || !x.status) throw new Refuse(404, "No such session on the contract.");
  if (x.status !== OPEN) throw new Refuse(409, "This session is already closed on the contract.");
  const expiry = Math.floor(Date.now() / 1000) + 600;
  return { sessionId: n, wallet: x.user, expiry, message: openMessage(n, x.user, expiry), how: "personal_sign (EIP-191) this exact text with the wallet, then pass the signature and this expiry to gpu_session_launch." };
}

async function body(req) {
  let s = ""; for await (const c of req) { s += c; if (s.length > 8192) throw new Refuse(413, "too large"); }
  try { return JSON.parse(s || "{}"); } catch { throw new Refuse(400, "JSON body expected"); }
}
export async function handleSessions(req, res, url, send) {
  const p = url.pathname;
  if (!p.startsWith("/api/compute/session")) return false;
  try {
    if (p === "/api/compute/session" && req.method === "GET") send(res, 200, getSession({ id: url.searchParams.get("id"), token: url.searchParams.get("token") }));
    else if (p === "/api/compute/session/plan" && req.method === "GET") send(res, 200, await sessionPlan(Object.fromEntries(url.searchParams)));
    else if (p === "/api/compute/session/sign" && req.method === "GET") send(res, 200, await signText(url.searchParams.get("id")));
    else if (req.method !== "POST") send(res, 405, { error: "POST" });
    else if (p === "/api/compute/session/open") send(res, 200, await openSession(await body(req)));
    else if (p === "/api/compute/session/launch") send(res, 200, await launchSession(await body(req)));
    else if (p === "/api/compute/session/stop") send(res, 200, await stopSession(await body(req)));
    else send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof Refuse) send(res, e.code, { error: e.message });
    else { console.warn("[compute] session api:", e.shortMessage || e.message); send(res, 500, { error: "The session service hit an error. Your hours are safe on the contract." }); }
  }
  return true;
}

async function check() {
  const d = deskState();
  if (!d.deployed) { sessionsStatus.enabled = false; sessionsStatus.why = "the Compute contract is not deployed"; return; }
  try {
    const op = await withRpc((p) => new Contract(d.address, ABI, p).operator());
    const ok = op.toLowerCase() === key.address.toLowerCase();
    if (ok && !sessionsStatus.enabled) console.log(`[compute] sessions on · provider ${provider.name} · operator ${key.address}`);
    sessionsStatus.enabled = ok; sessionsStatus.why = ok ? "" : "this key is not the desk's operator";
  } catch (e) { sessionsStatus.lastError = e.shortMessage || e.message; }
}

export async function initSessions(dataDir, { provider: injected = null, timings = {} } = {}) {
  T = { tick: num("COMPUTE_TICK_MS", 15_000), launch: num("COMPUTE_LAUNCH_TIMEOUT_MS", 20 * 60_000), margin: num("COMPUTE_RECLAIM_MARGIN_MS", 30 * 60_000), machine: num("COMPUTE_MACHINE_TIMEOUT_MS", 7 * 60_000), check: num("COMPUTE_CHECK_TIMEOUT_MS", 4 * 60_000), away: num("COMPUTE_AWAY_MS", 4 * 60_000), ...timings };
  provider = injected || providerFromEnv({ local: config().local });
  if (!provider) { sessionsStatus.why = "no GPU provider configured"; return; }
  const f = process.env.COMPUTE_OPERATOR_KEY_FILE;
  if (!f) { sessionsStatus.why = "no operator key configured"; console.warn("[compute] a provider is set but COMPUTE_OPERATOR_KEY_FILE is not: sessions stay off"); return; }
  try { key = JSON.parse(readFileSync(f, "utf8")); if (!key.privateKey) throw new Error("no privateKey"); key.address ||= new Wallet(key.privateKey).address; }
  catch (e) { sessionsStatus.why = "operator key not usable"; console.warn("[compute] operator key not usable:", e.message); key = null; return; }
  FILE = join(dataDir, "compute-sessions.json");
  if (existsSync(FILE)) { try { DB = JSON.parse(readFileSync(FILE, "utf8")); DB.sessions ||= {}; } catch { console.warn("[compute] compute-sessions.json unreadable; starting empty"); DB = { sessions: {} }; } }
  for (const r of Object.values(DB.sessions)) r.pending = false;
  sessionsStatus.provider = provider.name; sessionsStatus.operator = key.address;
  await check();
  timer = setInterval(() => { check().then(() => tick()).catch(() => {}); }, T.tick); timer.unref?.();
  fundsTimer = setInterval(() => watchFunds().catch(() => {}), 30 * 60_000); fundsTimer.unref?.();
  setTimeout(() => watchFunds().catch(() => {}), 60_000).unref?.();
}
export const stopSessions = () => { if (timer) clearInterval(timer); if (fundsTimer) clearInterval(fundsTimer); timer = fundsTimer = null; };

// The owner hears privately on Telegram (TG_OWNER_ID, server .env only) when a GPU provider account runs low: under
// COMPUTE_BALANCE_ALERT ($7) it is near the $5 below which no machine is rented from it. At most once every 12 hours per
// account. The note is in the owner's own language and never goes to the group.
async function tgOwner(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, to = String(process.env.TG_OWNER_ID || "").trim();
  if (!token || !to) return false;
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: to, text, link_preview_options: { is_disabled: true } }), signal: AbortSignal.timeout(15000) });
  return r.ok;
}
export async function watchFunds({ prov = provider, send = tgOwner, now = Date.now(), db = DB } = {}) {
  if (!prov) return null;
  const warn = num("COMPUTE_BALANCE_ALERT", 7), min = num("COMPUTE_MIN_BALANCE", 5);
  const rows = (await Promise.all((prov.providers || [prov]).map(async (p) => ({ name: p.name, v: await p.balance().catch(() => null) })))).filter((r) => r.v != null);
  db.funds ||= {};
  const due = rows.filter((r) => r.v < warn && now - (db.funds[r.name] || 0) > 12 * 3600_000);
  if (!due.length) return null;
  const usable = rows.filter((r) => r.v >= min).length;
  const text = `Saldo GPU menipis\n${rows.map((r) => `${r.name}: $${r.v.toFixed(2)}${r.v < min ? ` (di bawah $${min}, tidak dipakai untuk sewa)` : r.v < warn ? ` (mendekati $${min})` : ""}`).join("\n")}\n\n${usable ? "Sewa GPU masih jalan lewat akun yang saldonya cukup." : `Semua akun di bawah $${min}: sewa GPU baru ditolak sampai di-top up. Jam milik holder tetap aman.`} Top up kalau mau sewa tetap lancar.`;
  const ok = await send(text).catch((e) => { console.warn("[compute] funds alert:", e.message); return false; });
  if (ok) { for (const r of due) db.funds[r.name] = now; if (db === DB) save(); }
  return text;
}
export const tickSessions = tick;
