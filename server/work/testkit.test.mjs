// Shared helpers for the work board's tests (named *.test.mjs so deploys skip it; it holds no tests itself). No network,
// no port: a fake request/response pair, mocked chain reads, random wallets, and signed bodies from work-msg.js.
import { Wallet, zeroPadValue, toBeHex } from "ethers";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initWork, handleWork } from "./index.mjs";
import { TRANSFER, AUTH_USED } from "./pay.mjs";
import { workMessage, usdgText, usdgUnits, oneLine, multiLine, USDG_4663 } from "../../public/js/work-msg.js";

export const T0 = 1_800_000_000;
export const clock = { now: T0 };
export const tick = (s) => { clock.now += s; };

export function fakeReq(method, path, body, ip = "10.0.0.1") {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  return { method, url: path, headers: { "x-forwarded-for": ip }, socket: { remoteAddress: ip }, async *[Symbol.asyncIterator]() { for (const b of raw) yield b; } };
}
export function fakeRes() {
  return { code: 0, headers: {}, body: "", writeHead(c, h) { this.code = c; Object.assign(this.headers, h || {}); return this; }, end(b) { this.body = b ?? ""; } };
}
const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };
let ipN = 1;
/** One call to the board. A fresh network per call unless `ip` is given, so the per-network limit stays out of the way. */
export async function call(method, path, body, ip) {
  const res = fakeRes();
  const handled = await handleWork(fakeReq(method, path, body, ip || `10.1.${(ipN >> 8) & 255}.${ipN++ & 255}`), res, new URL(path, "http://x"), send);
  return { handled, code: res.code, json: res.body ? JSON.parse(res.body) : null };
}

export function mockChain() {
  const m = {
    agents: {}, facts: {}, balances: {}, receipts: {}, contracts: {}, balanceCalls: 0, failKeys: false,
    usdg: () => USDG_4663,
    async agentKeys(a) { if (m.failKeys) throw new Error("rpc down"); return m.agents[a] || { owner: "", wallet: "" }; },
    async usdgBalance(addr) { m.balanceCalls++; const v = m.balances[addr.toLowerCase()]; if (v == null) throw new Error("rpc down"); return v; },
    async isContract(addr) { return Boolean(m.contracts[addr.toLowerCase()]); },
    async erc1271(addr, hash, sig) { const c = m.contracts[addr.toLowerCase()]; return Boolean(c && c(hash, sig)); },
    async receipt(tx) { return m.receipts[tx.toLowerCase()] ?? null; },
    async agentFacts(a) { return m.facts[a] || { defaulted: false, inPool: false, line: 0, repaidN: 0, tier: "unproven" }; },
  };
  return m;
}

export async function startBoard(chain = mockChain(), dir) {
  clock.now = T0;
  const dataDir = dir || (await mkdtemp(join(tmpdir(), "mirai-work-")));
  await initWork(dataDir, { deps: chain, now: () => clock.now, noTimer: true });
  return { chain, dataDir };
}

export const wallet = () => Wallet.createRandom();
const lc = (a) => a.toLowerCase();

/** A signed post body. `over` changes fields before signing; `after` changes them after (to test tampering). */
export async function postBody(client, over = {}, after = {}) {
  const f = { client: lc(client.address), title: "Write a MIRAI report on agent #12", brief: "Read agent #12's record and score.\nSum it up in markdown.", bar: "Names its score, floor and open loans.", budget: "5", deadline: clock.now + 3 * 86400, expiry: clock.now + 86400, who: "any", invite: null, issuedAt: clock.now, ...over };
  // a client cleans its text with the same functions the board uses, then signs
  Object.assign(f, { title: oneLine(f.title), brief: multiLine(f.brief), bar: multiLine(f.bar) });
  let budget = f.budget; try { budget = usdgText(usdgUnits(f.budget)); } catch {}
  const msg = workMessage("post", { ...f, budget, issued: f.issuedAt });
  return { ...f, signature: await client.signMessage(msg), ...after };
}
export async function stepBody(signer, step, request, fields = {}, after = {}) {
  const issuedAt = fields.issuedAt ?? clock.now;
  const msg = workMessage(step, { request, ...fields, issued: issuedAt });
  return { ...fields, issuedAt, signature: await signer.signMessage(msg), ...after };
}

/** A receipt with USDG Transfer logs (and AuthorizationUsed for x402). */
export function receiptOf({ from, to, amount, status = 1, txFrom, x402 = false, token = USDG_4663, blockTime = clock.now }) {
  const t = (a) => zeroPadValue(a, 32);
  const logs = [{ address: token, topics: [TRANSFER, t(from), t(to)], data: toBeHex(BigInt(amount), 32) }];
  if (x402) logs.push({ address: token, topics: [AUTH_USED, t(from), toBeHex(7n, 32)], data: "0x" });
  return { receipt: { status, from: txFrom || from, blockNumber: 1, logs }, blockTime };
}
export const txHash = () => "0x" + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
