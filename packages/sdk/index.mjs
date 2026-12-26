// @miraifi/sdk: read MIRAI records and build MIRAI transactions on Robinhood Chain (chain 4663).
// Reads go to the free public API (no key). Writes are either sent with your ethers Signer or returned unsigned
// ({ to, data, value }) for any wallet to sign. The SDK never asks for or stores a private key.
import { Contract, Interface, JsonRpcProvider, parseUnits, formatUnits } from "ethers";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ABI = { pool: require("./abi/MiraiPool.json"), lens: require("./abi/MiraiLens.json"), bond: require("./abi/InviteBond.json") };
const ERC20 = ["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"];
// The two vaults that check the collateral's price at every loan. The pool lends on their lines only through draw().
const VAULT = ["function sponsorId() view returns (uint256)", "function draw(uint256 agentId, uint256 amount, uint32 term, address to, uint256 maxFee) returns (uint256 loanId)", "function drawable(uint256 agentId) view returns (uint256 available, uint8 why, uint256 price)"];
const WHY = ["", "the agent has no open line in this vault", "the agent has a new owner, who opens a line of their own", "the agent's owner has not approved the vault yet", "a loan is past its due date", "three loans are open already", "the vault paused new loans after recent defaults", "the collateral's price is old or moving fast", "the collateral does not cover another loan at today's price", "too much is already out against this collateral", "the whole line is in use"];

export const CHAIN_ID = 4663;
export const DEPLOYMENTS = Object.freeze({
  4663: {
    name: "Robinhood Chain",
    rpc: "https://rpc.mainnet.chain.robinhood.com",
    api: "https://miraifi.family",
    fromBlock: 114065398,
    registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
    pool: "0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1",
    lens: "0xA06d5e45fCff119e858Ef26C59181a0cefE45c8D",
    inviteBond: "0x4C4B9E603546269Af1FB8F3Cf204739A0F1Bce1A",
    treasury: "0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0",
    stockVault: "0xdF2492e22898643cf4Fc6299033Ede904F2D3378",
    seatVault: "0xBC27dE7eBff0D912049c98725a7d5169b1d2080e",
    seatVault2: "0x09e1A3c36C77Ae1BE9685710251299441C836C5e",
    stockVault3: "0xE3C8C77dd229C8246eDb5580cd9381d448F0cfac",
  },
});

export const usd = (n) => parseUnits(String(n), 6);           // USDG has 6 decimals
export const fromUsd = (v) => Number(formatUnits(v, 6));
const DAY = 86400;

// ── reaching the API: a failed connection says which URL and why (code and message of the cause), and a GET that
// could not connect is tried once more after 400 ms (a phone network can drop one of several new connections)
export function reachError(url, e) {
  if (e?.name === "TimeoutError") return `no answer from ${url} within the time limit`;
  const c = e?.cause, why = [c?.code, c?.message].filter(Boolean).join(" ") || e?.message || String(e);
  return `could not reach ${url}: ${why}`;
}
export async function reach(url, init = {}, { ms = 20000, retry = true } = {}) {
  for (let i = 0; ; i++) {
    try { return await fetch(url, { ...init, signal: AbortSignal.timeout(ms) }); }
    catch (e) {
      if (retry && i === 0 && e?.name !== "TimeoutError" && e?.name !== "AbortError") { await new Promise((r) => setTimeout(r, 400)); continue; }
      throw Object.assign(new Error(reachError(url, e)), { cause: e, url });
    }
  }
}

// ── the public API (no key)
export function api(base = DEPLOYMENTS[CHAIN_ID].api) {
  const root = String(base).replace(/\/+$/, "");
  const get = async (path) => {
    const r = await reach(root + path, { headers: { accept: "application/json" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status} for ${path}`), { status: r.status, body: j });
    return j;
  };
  const id = (x) => { const n = Number(x); if (!Number.isInteger(n) || n < 0) throw new Error(`agent id must be a whole number, 0 or higher, got ${x}`); return n; };
  return {
    check: (agent) => get(`/api/check?agent=${id(agent)}`),
    score: (agent) => get(`/api/score?agent=${id(agent)}`),
    scores: (agents) => get(`/api/score?agents=${agents.map(id).join(",")}`).then((j) => j.items),
    weights: () => get("/api/score/weights"),
    agentRecord: (agent) => get(`/api/agent-record?agent=${id(agent)}`),
    snapshot: () => get("/api/snapshot"),
    desks: () => get("/api/desks").then((j) => j.items),
    metrics: () => get("/api/metrics"),
    stats: () => get("/api/stats"),
    health: () => get("/api/health"),
    status: () => get("/api/status"),
    activity: (limit = 20) => get(`/api/activity?limit=${Math.min(200, limit)}`).then((j) => j.items),
    lineRequests: (agent) => get(`/api/line-requests${agent != null ? `?agent=${id(agent)}` : ""}`).then((j) => j.items),
    badgeUrl: (agent) => `${root}/api/badge/${id(agent)}.svg`,
  };
}

// ── on-chain client
export class MiraiClient {
  /** @param {{ chainId?: number, rpcUrl?: string, apiUrl?: string, signer?: import("ethers").Signer, provider?: import("ethers").Provider }} [o] */
  constructor(o = {}) {
    this.chainId = o.chainId || CHAIN_ID;
    this.d = o.deployment || DEPLOYMENTS[this.chainId]; // `deployment`: another chain's addresses, for tests
    if (!this.d) throw new Error(`MIRAI is not deployed on chain ${this.chainId}`);
    this.provider = o.provider || o.signer?.provider || new JsonRpcProvider(o.rpcUrl || this.d.rpc, this.chainId, { staticNetwork: true });
    this.signer = o.signer || null;
    this.api = api(o.apiUrl || this.d.api);
    const runner = this.signer || this.provider;
    this.pool = new Contract(this.d.pool, ABI.pool, runner);
    this.lens = new Contract(this.d.lens, ABI.lens, runner);
    this.bond = new Contract(this.d.inviteBond, ABI.bond, runner);
    this.usdg = new Contract(this.d.usdg, ERC20, runner);
    this.iface = { pool: new Interface(ABI.pool), bond: new Interface(ABI.bond), vault: new Interface(VAULT), erc20: new Interface(ERC20) };
  }

  // reads
  async params() { const p = await this.pool.getParams(); return { minLoan: fromUsd(p.minLoan), maxLoan: fromUsd(p.maxLoan), minTermDays: Number(p.minTerm) / DAY, maxTermDays: Number(p.maxTerm) / DAY, graceDays: Number(p.grace) / DAY, feeBps: Number(p.feeBps) }; }
  /** Where this agent's loans are taken: { kind: "pool"|"seat"|"stock", to, available, why, maxTermDays }. `available` is null on the pool itself. */
  async route(agentId, backer) {
    if (!this.d.seatVault2 && !this.d.stockVault3) return { kind: "pool", to: this.d.pool, available: null, why: "", maxTermDays: null };
    this.vaults ||= Promise.all([["seat", this.d.seatVault2, 10], ["stock", this.d.stockVault3, 30]].filter((v) => v[1]).map(async ([kind, to, maxTermDays]) => { const c = new Contract(to, VAULT, this.provider); return { kind, to, maxTermDays, c, id: Number(await c.sponsorId()) }; })).catch((e) => { this.vaults = null; throw e; });
    const sponsor = backer ?? Number((await this.pool.lineOf(agentId)).sponsorId);
    const v = (await this.vaults).find((x) => x.id === sponsor);
    if (!v) return { kind: "pool", to: this.d.pool, available: null, why: "", maxTermDays: null };
    const [available, why] = await v.c.drawable(agentId);
    return { kind: v.kind, to: v.to, available: fromUsd(available), why: WHY[Number(why)] || "", maxTermDays: v.maxTermDays };
  }
  async line(agentId) {
    const l = await this.pool.lineOf(agentId), r = Number(l.line) ? await this.route(agentId, Number(l.sponsorId)) : null;
    return { backer: Number(l.sponsorId), line: fromUsd(l.line), owed: fromUsd(l.principalOut), available: r?.available ?? fromUsd(l.available), ...(r && r.kind !== "pool" ? { kind: r.kind, via: r.to, why: r.why } : {}) };
  }
  async loan(loanId) {
    const l = await this.pool.loans(loanId);
    const status = ["none", "open", "repaid", "defaulted"][Number(l.status)] || String(l.status);
    return { id: Number(loanId), agent: Number(l.agentId), backer: Number(l.sponsorId), owner: l.borrowerOwner, takenAt: Number(l.startAt), dueAt: Number(l.dueAt), defaultableAt: Number(l.defaultableAt), status, principal: fromUsd(l.principal), fee: fromUsd(l.fee + l.premium), due: fromUsd(l.principal + l.fee + l.premium), dueRaw: l.principal + l.fee + l.premium };
  }
  async quote(agentId, amountUsd, termDays) {
    const [fee, premium] = await this.lens.quoteFee(agentId, usd(amountUsd), BigInt(Math.round(termDays * DAY)));
    return { fee: fromUsd(fee), premium: fromUsd(premium), total: fromUsd(fee + premium), due: Number(amountUsd) + fromUsd(fee + premium), raw: fee + premium };
  }
  async balance(address) { return fromUsd(await this.usdg.balanceOf(address)); }

  // unsigned transactions: give them to any wallet
  async prepareBorrow(agentId, amountUsd, termDays, to, { slippageBps = 100 } = {}) {
    if (!to) throw new Error("`to` (the address that receives the USDG) is required");
    const l = await this.pool.lineOf(agentId);
    if (!Number(l.line)) throw new Error(`agent ${agentId} has no open line, so the pool would refuse this borrow. Open one first: ${this.d.api}/app#start`);
    const q = await this.quote(agentId, amountUsd, termDays);
    const maxFee = q.raw + (q.raw * BigInt(slippageBps)) / 10000n + 1n;
    const r = await this.route(agentId, Number(l.sponsorId)), args = [agentId, usd(amountUsd), BigInt(Math.round(termDays * DAY)), to, maxFee];
    if (r.kind === "pool" && fromUsd(l.available) < Number(amountUsd)) throw new Error(`${fromUsd(l.available)} USDG can be borrowed on agent ${agentId}'s line right now`);
    if (r.kind === "pool") return { to: this.d.pool, value: 0n, data: this.iface.pool.encodeFunctionData("borrow", args), quote: q };
    if (Number(termDays) > r.maxTermDays) throw new Error(`a loan on this ${r.kind} line runs at most ${r.maxTermDays} days`);
    if (r.available < Number(amountUsd)) throw new Error(`${r.available} USDG can be drawn on agent ${agentId}'s line right now${r.why ? `: ${r.why}` : ""}`);
    return { to: r.to, value: 0n, data: this.iface.vault.encodeFunctionData("draw", args), quote: q, via: r.kind };
  }
  async prepareRepay(loanId, from) {
    const L = await this.loan(loanId);
    if (L.status !== "open") throw new Error(`loan ${loanId} is ${L.status}, nothing to repay`);
    const txs = [];
    if (from && (await this.usdg.allowance(from, this.d.pool)) < L.dueRaw) txs.push({ to: this.d.usdg, value: 0n, data: this.iface.erc20.encodeFunctionData("approve", [this.d.pool, L.dueRaw]), note: `approve ${L.due} USDG to the pool` });
    txs.push({ to: this.d.pool, value: 0n, data: this.iface.pool.encodeFunctionData("repay", [loanId, L.agent, L.dueRaw]), note: `repay loan ${loanId}: ${L.due} USDG` });
    return { loan: L, txs };
  }
  async prepareDeposit(amountUsd, receiver, { slippageBps = 50 } = {}) {
    const shares = await this.pool.convertToShares(usd(amountUsd));
    const minShares = shares - (shares * BigInt(slippageBps)) / 10000n;
    return { txs: [
      { to: this.d.usdg, value: 0n, data: this.iface.erc20.encodeFunctionData("approve", [this.d.pool, usd(amountUsd)]), note: `approve ${amountUsd} USDG` },
      { to: this.d.pool, value: 0n, data: this.iface.pool.encodeFunctionData("deposit", [usd(amountUsd), receiver, minShares]), note: `deposit ${amountUsd} USDG` },
    ] };
  }

  // signed transactions (needs a Signer)
  async #send(tx) { if (!this.signer) throw new Error("no signer: pass { signer } or use the prepare* methods"); const r = await this.signer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value }); return r.wait(); }
  async borrow(agentId, amountUsd, termDays, to, o) { return this.#send(await this.prepareBorrow(agentId, amountUsd, termDays, to || (await this.signer.getAddress()), o)); }
  async repay(loanId) { const p = await this.prepareRepay(loanId, await this.signer.getAddress()); let rc; for (const tx of p.txs) rc = await this.#send(tx); return rc; }
  async deposit(amountUsd, o) { const p = await this.prepareDeposit(amountUsd, await this.signer.getAddress(), o); let rc; for (const tx of p.txs) rc = await this.#send(tx); return rc; }
}

export default { api, MiraiClient, DEPLOYMENTS, CHAIN_ID, usd, fromUsd };
