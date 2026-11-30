// On-chain reads the provider makes through the AgentKit wallet provider (viem's readContract): who controls an
// agent, what the pool lent it today, the wallet's USDG. ABIs are the minimal JSON fragments of the deployed contracts.

export const CHAIN_ID = 4663;
export const USDG_DECIMALS = 6;
export const ZERO = "0x0000000000000000000000000000000000000000";

export const REGISTRY_ABI = [
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "agentId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "getAgentWallet", stateMutability: "view", inputs: [{ name: "agentId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
];

export const POOL_ABI = [
  { type: "function", name: "loanCount", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "function", name: "loans", stateMutability: "view", inputs: [{ name: "loanId", type: "uint256" }],
    outputs: [{
      name: "", type: "tuple", components: [
        { name: "agentId", type: "uint256" }, { name: "sponsorId", type: "uint256" }, { name: "borrowerOwner", type: "address" },
        { name: "startAt", type: "uint40" }, { name: "dueAt", type: "uint40" }, { name: "status", type: "uint8" },
        { name: "principal", type: "uint64" }, { name: "fee", type: "uint64" }, { name: "premium", type: "uint64" },
        { name: "term", type: "uint32" }, { name: "defaultableAt", type: "uint40" }, { name: "repaidAt", type: "uint40" },
        { name: "sponsorPaid", type: "uint64" },
      ],
    }],
  },
  { type: "function", name: "isOperator", stateMutability: "view", inputs: [{ name: "identityId", type: "uint256" }, { name: "owner_", type: "address" }, { name: "operator", type: "address" }], outputs: [{ name: "", type: "bool" }] },
];

export const ERC20_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
];

/** A refusal: nothing was sent, and its message is the whole answer. */
export class Refusal extends Error {}

export const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
export const dayStart = (day) => BigInt(Date.parse(`${day}T00:00:00Z`) / 1000);

/** Millionths of USDG from a plain decimal (at most 6 places), read exactly: a longer one is refused, never rounded. */
export function micro(value, label) {
  const s = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Refusal(`${label} must be a plain amount of USDG, such as 5 or 12.5. Nothing was sent.`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > USDG_DECIMALS) throw new Refusal(`${label} ${s} has more than 6 decimals; USDG counts in millionths. Nothing was sent.`);
  return BigInt(whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
}

/** Millionths of USDG as a plain decimal string. */
export function fromMicro(m) {
  const v = BigInt(m), neg = v < 0n, a = neg ? -v : v;
  const frac = String(a % 1_000_000n).padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / 1_000_000n}${frac ? "." + frac : ""}`;
}

/** A field of a decoded struct, whether viem answered an object or a positional array. */
const field = (struct, name, index) => (struct && struct[name] !== undefined ? struct[name] : struct?.[index]);

export function readers(walletProvider, d) {
  const read = (address, abi, functionName, args = []) => walletProvider.readContract({ address, abi, functionName, args });
  return {
    ownerOf: async (id) => String(await read(d.registry, REGISTRY_ABI, "ownerOf", [BigInt(id)])),
    agentWallet: async (id) => String(await read(d.registry, REGISTRY_ABI, "getAgentWallet", [BigInt(id)])),
    isOperator: async (id, owner, who) => Boolean(await read(d.pool, POOL_ABI, "isOperator", [BigInt(id), owner, who])),
    loanCount: async () => BigInt(await read(d.pool, POOL_ABI, "loanCount")),
    loan: async (loanId) => {
      const l = await read(d.pool, POOL_ABI, "loans", [BigInt(loanId)]);
      return { agentId: BigInt(field(l, "agentId", 0)), startAt: BigInt(field(l, "startAt", 3)), principal: BigInt(field(l, "principal", 6)) };
    },
    balance: async (who) => BigInt(await read(d.usdg, ERC20_ABI, "balanceOf", [who])),
  };
}

/**
 * Who this wallet is for the agent: "owner", "wallet" (the agent's declared ERC-8004 wallet) or "operator" (named by
 * the owner on the pool). Refuses otherwise: the pool would revert, and the answer says why first.
 */
export async function roleOf(r, agentId, me, did) {
  const [owner, declared] = await Promise.all([r.ownerOf(agentId), r.agentWallet(agentId)]);
  if (same(owner, me)) return { role: "owner", owner, declared };
  if (!same(declared, ZERO) && same(declared, me)) return { role: "wallet", owner, declared };
  if (await r.isOperator(agentId, owner, me)) return { role: "operator", owner, declared };
  throw new Refusal(`This wallet (${me}) is not agent #${agentId}'s owner (${owner}), its declared ERC-8004 wallet or an operator the owner named on the pool. Nothing was ${did}.`);
}

/**
 * What the pool lent `agentId` since 00:00 UTC of `day`, in millionths of USDG. Loans are numbered in the order they
 * were opened and stamped with the block time, so the scan walks back from the newest loan until one opened before
 * the day. Every loan of the agent counts, whoever took it, so a restart does not open a whole day's room again.
 * A failed read, or more than `maxScan` loans to walk, refuses: the day could not be counted.
 */
export async function lentToday(r, agentId, day, { maxScan = 2000, batch = 20 } = {}) {
  const start = dayStart(day), id = BigInt(agentId);
  let lent = 0n;
  try {
    let next = await r.loanCount(), walked = 0;
    while (next > 0n) {
      const ids = [];
      for (let k = 0; k < batch && next > 0n; k++, next--) ids.push(next);
      const rows = await Promise.all(ids.map((x) => r.loan(x)));
      for (const l of rows) {
        if (l.startAt < start) return lent;
        if (l.agentId === id) lent += l.principal;
      }
      walked += ids.length;
      if (walked >= maxScan && next > 0n) throw new Error(`more than ${maxScan} loans opened today`);
    }
    return lent;
  } catch (e) {
    throw new Refusal(`The day limit could not be checked: agent #${agentId}'s loans of ${day} could not be read from the pool (${String(e?.message || e).slice(0, 160)}). Nothing was borrowed.`);
  }
}

/** Throws unless a receipt says the transaction succeeded. */
export function assertMined(receipt, what, hash) {
  const s = receipt?.status;
  if (s === "success" || s === 1 || s === 1n || s === "0x1") return;
  if (s === "reverted" || s === 0 || s === 0n || s === "0x0") throw Object.assign(new Error(`the ${what} transaction ${hash} reverted on chain and moved nothing`), { reverted: true });
  throw new Error(`the ${what} transaction ${hash} has no status in its receipt: check it on https://robinhoodchain.blockscout.com/tx/${hash} before acting on it`);
}
