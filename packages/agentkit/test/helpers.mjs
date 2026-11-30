// Test doubles: a fake @miraifi/sdk (its API and chain client) and a fake AgentKit EVM wallet provider.
// Nothing here reaches a network or a chain.
import * as realSdk from "@miraifi/sdk";

export const ADDR = {
  registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  pool: "0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  owner: "0x1111111111111111111111111111111111111111",
  agentWallet: "0x2222222222222222222222222222222222222222",
  stranger: "0x3333333333333333333333333333333333333333",
  zero: "0x0000000000000000000000000000000000000000",
};
const real = new realSdk.MiraiClient(); // only its ethers interfaces are used (no network call)
export const poolIface = real.iface.pool;

export const DAY_MS = 86_400_000;
export const NOW = Date.parse("2026-11-30T15:00:00Z");
export const TODAY = Math.floor(Date.parse("2026-11-30T00:00:00Z") / 1000);

/** A fake SDK. `api` answers come from `answers`; the chain client from `chain`. Every call is recorded. */
export function fakeSdk({ answers = {}, chain = {} } = {}) {
  const calls = [];
  const notFound = () => Object.assign(new Error("unknown agent"), { status: 404 });
  const answer = (kind, id) => {
    calls.push([kind, id]);
    const a = answers[kind];
    if (a === 404) throw notFound();
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a(id) : a;
  };
  class MiraiClient {
    constructor(o) { calls.push(["client", o]); this.iface = real.iface; }
    async params() { calls.push(["params"]); return chain.params || { minLoan: 5, maxLoan: 500, minTermDays: 1, maxTermDays: 30, graceDays: 3, feeBps: 100 }; }
    async quote(agent, amount, days) { calls.push(["quote", agent, amount, days]); return chain.quote || { fee: 0.023334, premium: 0, total: 0.023334, due: Number(amount) + 0.023334, raw: 23334n }; }
    async line(agent) { calls.push(["line", agent]); return chain.line || { backer: 25748, line: 25, owed: 0, available: 25 }; }
    async loan(id) {
      calls.push(["loan", id]);
      if (chain.loan instanceof Error) throw chain.loan;
      return { id, agent: 25754, backer: 25748, owner: ADDR.owner, takenAt: TODAY, dueAt: TODAY + 14 * 86400, status: "open", principal: 5, fee: 0.023334, due: 5.023334, dueRaw: 5023334n, ...(chain.loan || {}) };
    }
    async prepareBorrow(agent, amount, days, to) {
      calls.push(["prepareBorrow", agent, amount, days, to]);
      return { to: ADDR.pool, value: 0n, data: "0xb0rr0w", quote: { fee: 0.023334, premium: 0, total: 0.023334, due: Number(amount) + 0.023334 } };
    }
    async prepareRepay(id, from) {
      calls.push(["prepareRepay", id, from]);
      return { loan: {}, txs: chain.repayTxs || [{ to: ADDR.usdg, data: "0xapprove", value: 0n, note: "approve 5.023334 USDG to the pool" }, { to: ADDR.pool, data: "0xrepay", value: 0n, note: "repay loan" }] };
    }
  }
  const sdk = {
    CHAIN_ID: 4663,
    DEPLOYMENTS: { 4663: { ...realSdk.DEPLOYMENTS[4663] } },
    MiraiClient,
    api: (base) => {
      calls.push(["api", base]);
      return { check: async (id) => answer("check", id), score: async (id) => answer("score", id), agentRecord: async (id) => answer("record", id) };
    },
  };
  return { sdk, calls };
}

/** A Borrowed log as the pool emits it. */
export function borrowedLog(loanId, agentId, dueAt, principal = 5_000_000n) {
  const { topics, data } = poolIface.encodeEventLog("Borrowed", [loanId, agentId, 25748, principal, 23334n, 14 * 86400, dueAt, ADDR.owner]);
  return { address: ADDR.pool, topics, data };
}

/**
 * A fake AgentKit EvmWalletProvider. `loans` lists the pool's loans oldest first: { agentId, startAt, principal }.
 * `fail` makes a read throw: { loans: true } or { ownerOf: true }.
 */
export function fakeWallet({
  address = ADDR.owner, chainId = "4663", owner = ADDR.owner, declared = ADDR.zero, operators = [], loans = [],
  balance = 100_000_000n, receipt = (hash) => ({ status: "success", logs: [borrowedLog(7, 25754, TODAY + 14 * 86400 + 54000)] }), fail = {},
} = {}) {
  const sent = [], reads = [];
  let n = 0;
  return {
    sent, reads,
    getAddress: () => address,
    getNetwork: () => ({ protocolFamily: "evm", chainId, networkId: chainId === "4663" ? "robinhood-mainnet" : "base-mainnet" }),
    getName: () => "fake_wallet",
    async readContract({ address: to, functionName, args = [] }) {
      reads.push([functionName, ...args.map(String)]);
      if (fail[functionName]) throw new Error(`${functionName} read failed`);
      switch (functionName) {
        case "ownerOf": return owner;
        case "getAgentWallet": return declared;
        case "isOperator": return operators.some((x) => x.toLowerCase() === String(args[2]).toLowerCase());
        case "loanCount": return BigInt(loans.length);
        case "loans": {
          const l = loans[Number(args[0]) - 1];
          return { agentId: BigInt(l.agentId), sponsorId: 25748n, borrowerOwner: owner, startAt: l.startAt, dueAt: l.startAt + 86400, status: 1, principal: BigInt(l.principal), fee: 0n, premium: 0n, term: 86400, defaultableAt: 0, repaidAt: 0, sponsorPaid: 0n };
        }
        case "balanceOf": return balance;
        default: throw new Error(`unexpected read ${functionName} on ${to}`);
      }
    },
    async sendTransaction(tx) { sent.push(tx); return `0x${String(++n).padStart(64, "0")}`; },
    async waitForTransactionReceipt(hash) { const r = typeof receipt === "function" ? receipt(hash) : receipt; if (r instanceof Error) throw r; return r; },
  };
}
