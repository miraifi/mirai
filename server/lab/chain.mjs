// Chain access for the lab: one JSON-RPC provider for the lab's chain, the lab's ABIs, revert reasons in words,
// and receipts read back into what changed.
import { readFileSync } from "node:fs";
import { JsonRpcProvider, Contract, Interface, formatUnits, getAddress } from "ethers";
import { labConfig } from "./config.mjs";
import { rel } from "./guards.mjs";

export const ABI = JSON.parse(readFileSync(new URL("./abi.json", import.meta.url), "utf8"));
export const ERC20 = [
  "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)", "function symbol() view returns (string)", "function name() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];

let provider = null, providerKey = "";
export function getProvider() {
  const c = labConfig();
  const key = `${c.rpc}|${c.chainId}`;
  if (!provider || providerKey !== key) {
    provider = new JsonRpcProvider(c.rpc, c.chainId, { staticNetwork: true, batchMaxCount: 1 });
    providerKey = key;
  }
  return provider;
}
export function setProvider(p) { provider = p; providerKey = "custom"; }

export const contract = (name, address) => new Contract(address, name === "ERC20" ? ERC20 : ABI[name], getProvider());
export const iface = (name) => new Interface(name === "ERC20" ? ERC20 : ABI[name]);

// one interface with every event and error of the lab, first definition of each signature wins
const ALL = (() => {
  const seen = new Set(), frags = [];
  for (const abi of [...Object.values(ABI), ERC20.map((s) => s)]) {
    const i = new Interface(abi);
    i.forEachEvent((e) => { const s = e.format("full"); if (!seen.has("e" + e.topicHash)) { seen.add("e" + e.topicHash); frags.push(s); } });
    i.forEachError((e) => { if (!seen.has("x" + e.selector)) { seen.add("x" + e.selector); frags.push(e.format("full")); } });
  }
  return new Interface(frags);
})();
export const allEvents = ALL;

// ── revert reasons in words ──
const WORDS = {
  LabNotController: (a) => `This wallet cannot draw on agent ${a[0]}'s line: only the agent's owner, or a delegate the owner named at this line, can borrow.`,
  LabAboveAvailableCredit: (a) => `That is more than the line can lend now: ${usd(a[1])} is available.`,
  LabFeeAboveMax: (a) => `The fee is now ${usd(a[0])}, above the most you allowed (${usd(a[1])}). Prepare the step again.`,
  LabTermOutOfBounds: (a) => `The term must be between ${a[1]} and ${a[2]} seconds at this line.`,
  LabLoanAlreadyOpen: (a) => `The agent already has loan ${a[0]} open at this line. The lab line allows one open loan per agent: repay it first.`,
  LabBackerRefused: () => "The agent's backer refused this draw (amount or term outside its rules, or it is paused).",
  LabLoanNotActive: (a) => `Loan ${a[0]} is not open: it was repaid, defaulted, or never issued.`,
  LabDueAboveMax: (a) => `The amount due is ${usd(a[0])}, more than the ${usd(a[1])} you allowed.`,
  LabNotYetDefaultable: (a) => `This loan can be marked defaulted only from ${a[0]} (${rel(a[0])}).`,
  LabNotAdmin: () => "Only the person who made this line can do that.",
  LabAboveLiquidity: (a) => `The line holds only ${usd(a[1])} it can release.`,
  LabCallerNotBacker: () => "A backer is set by the backer contract itself: use your backer's back step.",
  LabNotACreditBacker: () => "That address is not a credit backer (it does not report the ERC-8467 backer interface).",
  LabBadConsent: () => "The owner's consent does not match: it was signed for other values, already used, or revoked. Sign a new one.",
  LabConsentExpired: () => "The owner's consent has expired. Sign a new one.",
  LabOutstandingNotZero: (a) => `The agent still owes ${usd(a[0])} under this backer: it must be repaid first.`,
  LabLineBelowOutstanding: () => "The new line would be below what the agent owes under it now.",
  LabNoBacker: () => "This agent has no backer at this line.",
  LabNotBackerOrOwner: () => "Only the backer or the agent's owner can end a backing.",
  LabNotOwner: () => "Only the owner can do that.",
  LabNotBackedDefault: (a) => `Loan ${a[0]} is not a defaulted loan drawn under a backer.`,
  LabNothingToTake: () => "Nothing is left to pay for this loan.",
  LabNothingDue: () => "Nothing is due to this backer.",
  LabNoRecord: () => "This loan has no default record to cure.",
  LabZeroAmount: () => "The amount must be more than zero.",
  LabAboveStepCap: (a) => `${usd(a[0])} is above the lab's 5 tUSDG a step.`,
  LabBadLock: () => "A lock lasts at least 60 seconds and at most 365 days, or for good.",
  LabNotLaunched: () => "That token was not launched on the lab's launchpad.",
  LabSlippage: () => "The price moved past your limit before the trade went through. Prepare it again.",
  LabNotRecipient: () => "Only the current fee recipient can name a new one.",
  LabStillLocked: (a) => `The liquidity is locked until ${a[0]} (${rel(a[0])}).`,
  LabPermanentLock: () => "This lock is permanent: it can never be released.",
  LabNotBeneficiary: () => "Only the lock's beneficiary can extend it.",
  LabUnlockNotLater: () => "The new unlock time must be later than the current one (and later than now).",
  LabReleased: () => "This lock was already released.",
  LabNoSuchLock: () => "There is no lock with that id.",
  LabNotPosition: () => "Fees are collected only for locked positions; pool tokens keep their fees inside.",
  LabNotVenue: () => "Only the declaration's venue can declare under it.",
  LabNotAuthorized: () => "The creator did not authorize this declaration (no matching signature).",
  LabAuthorizationExpired: () => "The creator's authorization has expired.",
  LabBadIdentity: () => "The creator does not hold that identity (not its owner, nor its agent wallet).",
  LabAlreadyDeclared: () => "A declaration already exists under that id.",
  LabDuplicateLoanRef: (a) => `This loan is already recorded (record ${a[0]}).`,
  LabVoidWindowOver: () => "The window to void this record has closed.",
  LabNotReporterOrPrimary: () => "Only the record's reporter or its primary can change it.",
  LabAlreadyCured: () => "This record is already cured.",
  LabAlreadyVoided: () => "This record was voided.",
  LabNotProposed: () => "That reporter did not propose you as its primary.",
  LabNotPrimary: () => "Only the reporter's primary can drop it.",
  LabCreditorHasClaim: () => "The creditor still has a claim on the agent, so the owner cannot remove it.",
  LabAlreadyCreditor: () => "That address is already a creditor.",
  LabBadShare: () => "A creditor's share is 1 to 10000 basis points.",
  LabTooManyCreditors: () => "This payee already has the most creditors it takes (8).",
  LabAboveQuoteLimit: (a) => `The escrow lends at most ${usd(a[1])} against that much base now.`,
  LabWouldBeUnwindable: () => "The position would be close to its unwind line at opening (after the price gap): borrow less.",
  LabPriceNotUsable: () => "The price feed has no usable price now (stale, not trading, or out of range).",
  LabNotUnwindable: () => "The position is not unwindable: its value still covers the loan by the margin and it is not due.",
  LabHandoverNotDue: () => "There is no usable price, and a hand-over is not due yet.",
  LabNotHolder: () => "Only the position's holder can close it.",
  LabNotOpen: () => "That position is not open.",
  LabNotLender: () => "Only the lender can do that.",
  LabFullRangeOnly: () => "Lab positions are full range only.",
  LabSelfFeedback: () => "The registry refuses feedback from the agent's owner or its operators: post from another wallet (the writer).",
  LabNotAgentOwner: () => "Only the agent's owner (or an operator it approved) can do that.",
  LabNotEnoughGasForCall: () => "The transaction ran short of gas for a call the draft gives a fixed allowance: let the wallet estimate gas, or raise the limit.",
  ERC20InsufficientBalance: (a) => `Not enough tokens: the wallet holds ${a[1]} base units and the step needs ${a[2]}.`,
  ERC20InsufficientAllowance: () => "The approval is too small for this step. Send the approval step first.",
};
const usd = (v) => `${formatUnits(BigInt(v), 6).replace(/\.?0+$/, "")} tUSDG`;

export function revertWords(err) {
  const data = findData(err);
  if (data && data.length >= 10) {
    try {
      const e = ALL.parseError(data);
      if (e) {
        const f = WORDS[e.name];
        return f ? f(e.args.toArray()) : `${e.name.replace(/^Lab/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}.`;
      }
    } catch {}
    if (data.startsWith("0x08c379a0")) { try { return ALL.getAbiCoder().decode(["string"], "0x" + data.slice(10))[0]; } catch {} }
  }
  const m = err?.shortMessage || err?.reason || err?.message || "The transaction would fail.";
  return String(m).replace(/^execution reverted:?\s*/i, "").slice(0, 200);
}
function findData(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.revert?.data]) {
    if (typeof d === "string" && d.startsWith("0x")) return d;
    if (d && typeof d.data === "string") return d.data;
  }
  const m = /data="(0x[0-9a-fA-F]*)"/.exec(e?.message || "");
  return m ? m[1] : "";
}

// ── simulation and receipts ──
export async function simulate({ from, to, data, value = "0" }) {
  try {
    await getProvider().call({ from, to, data, value: BigInt(value || 0) });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: revertWords(e) };
  }
}

const stringify = (v) => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(stringify) : v && typeof v === "object" && typeof v.toArray === "function" ? stringify(v.toArray()) : v);

export function decodeLogs(logs) {
  const out = [];
  for (const l of logs) {
    let ev = null;
    try { ev = ALL.parseLog({ topics: l.topics, data: l.data }); } catch {}
    if (!ev) { out.push({ address: l.address, event: "unknown", topic: l.topics[0] }); continue; }
    const args = {};
    ev.fragment.inputs.forEach((inp, i) => { args[inp.name || String(i)] = stringify(ev.args[i]); });
    out.push({ address: getAddress(l.address), event: ev.name, args, logIndex: l.index ?? l.logIndex });
  }
  return out;
}

const KINDS = { 1: "line", 2: "backer", 3: "payee", 4: "cml" };
/** What a receipt created or changed, as values the next step can use. */
export function findings(events, lab) {
  const f = {};
  for (const e of events) {
    const a = e.args || {};
    switch (e.event) {
      case "Made": if (KINDS[a.kind]) f[KINDS[a.kind]] = a.instance; break;
      case "MarketMade": Object.assign(f, { base: a.base, feed: a.feed, statusSource: a.status, pool: a.pool }); break;
      case "Registered": f.agentId = a.agentId; break;
      case "Borrowed": f.loanId = a.loanId; break;
      case "Launched": Object.assign(f, { token: a.token, pair: a.pair, lockId: a.lockId, declarationId: a.launchId }); break;
      case "LiquidityLockCreated": f.lockId = a.lockId; break;
      case "PositionOpened": f.positionId = a.positionId; break;
      case "Minted": if (e.address === lab?.positions) f.positionTokenId = a.tokenId; break;
      case "DefaultRecorded": f.recordId = a.recordId; break;
      case "CreatorDeclared": f.declarationId = a.declarationId; break;
      case "NewFeedback": f.feedbackIndex = a.feedbackIndex; break;
    }
  }
  return f;
}

export async function txResult(hash, { wait = 20000 } = {}) {
  const p = getProvider();
  let rc = await p.getTransactionReceipt(hash);
  const until = Date.now() + wait;
  while (!rc && Date.now() < until) { await new Promise((r) => setTimeout(r, 1000)); rc = await p.getTransactionReceipt(hash); }
  if (!rc) return { hash, status: "pending", words: "Not in a block yet. Read it again in a few seconds." };
  const events = decodeLogs(rc.logs);
  const lab = labConfig().contracts;
  const status = rc.status === 1 ? "success" : "reverted";
  let reason;
  if (status === "reverted") {
    try {
      const tx = await p.getTransaction(hash);
      await p.call({ from: tx.from, to: tx.to, data: tx.data, value: tx.value, blockTag: rc.blockNumber - 1 });
    } catch (e) { reason = revertWords(e); }
  }
  return {
    hash, status, block: rc.blockNumber, from: rc.from, to: rc.to, gasUsed: rc.gasUsed.toString(),
    events, found: findings(events, lab), ...(reason ? { reason } : {}),
    words: status === "success" ? `In block ${rc.blockNumber}: ${events.filter((e) => e.event !== "unknown").map((e) => e.event).join(", ") || "no events"}.` : `Reverted in block ${rc.blockNumber}${reason ? ": " + reason : "."}`,
  };
}

// ── logs in chunks, block times ──
/** The head block, read raw: ethers caches block numbers for a moment, and a log scan must reach the newest block. */
export async function headBlock() {
  return Number(BigInt(await getProvider().send("eth_blockNumber", [])));
}
export async function logs({ address, topics, fromBlock, toBlock }) {
  const p = getProvider(), chunk = labConfig().logsChunk;
  const out = [];
  for (let a = fromBlock; a <= toBlock; a += chunk) {
    const b = Math.min(toBlock, a + chunk - 1);
    out.push(...(await p.getLogs({ address, topics, fromBlock: a, toBlock: b })));
  }
  return out.sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
}
const times = new Map();
export async function blockTime(n) {
  if (times.has(n)) return times.get(n);
  const b = await getProvider().getBlock(n);
  const t = Number(b.timestamp);
  if (times.size > 20000) times.clear();
  times.set(n, t);
  return t;
}
