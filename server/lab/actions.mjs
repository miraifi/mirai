// Every lab action, once: the HTTP API (/lab/api/<name>), the MCP server (/lab/mcp, one tool per action), the OpenAPI
// document and the pages all read this list. A "tx" action returns UNSIGNED transactions (to, data, value) for the
// caller's own wallet, after the lab's guards; a "sign" action returns EIP-712 typed data to sign; a "read" action
// reads the chain. Nothing here holds a key or sends a transaction.
import { getAddress, MaxUint256, formatUnits, parseUnits, keccak256, AbiCoder, verifyTypedData, ZeroAddress } from "ethers";
import { labConfig } from "./config.mjs";
import { contract, iface, getProvider, simulate, txResult, ABI } from "./chain.mjs";
import * as G from "./guards.mjs";
import * as ST from "./statements.mjs";

const { refuse, fmtUsd, rel } = G;
const coder = AbiCoder.defaultAbiCoder();
const s = (v) => (typeof v === "bigint" ? v.toString() : v);
const deep = (v) => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
const KIND = { 1: "line", 2: "backer", 3: "payee", 4: "cml", 5: "base token", 6: "price feed", 7: "trading status", 8: "range pool" };
const FULL = { lo: -887272, hi: 887272 };

// ───────────────────────── parameters ─────────────────────────
const p = {
  from: { name: "from", kind: "address", required: true, description: "The wallet that signs this step." },
  address: (name, description, o = {}) => ({ name, kind: "address", required: !o.optional, description, ...o }),
  uint: (name, description, o = {}) => ({ name, kind: "uint", required: o.default === undefined && !o.optional, description, ...o }),
  usd: (name, description, o = {}) => ({ name, kind: "usd", required: o.default === undefined && !o.optional, description, ...o }),
  amount: (name, description, o = {}) => ({ name, kind: "decimal", required: o.default === undefined && !o.optional, description, ...o }),
  text: (name, description, o = {}) => ({ name, kind: "text", required: o.default === undefined && !o.optional, description, ...o }),
  bool: (name, description, o = {}) => ({ name, kind: "bool", required: false, description, ...o }),
  b32: (name, description, o = {}) => ({ name, kind: "bytes32", required: !o.optional, description, ...o }),
  hex: (name, description, o = {}) => ({ name, kind: "hex", required: !o.optional, description, ...o }),
};
const P = {
  agentId: p.uint("agentId", "The ERC-8004 agent id in the lab's identity registry."),
  line: p.address("line", "A credit line made by the lab factory (create_line)."),
  backer: p.address("backer", "A backer made by the lab factory (create_backer)."),
  payee: p.address("payee", "A payee made by the lab factory (create_payee)."),
  cml: p.address("cml", "A credit-matched liquidity escrow made by the lab factory (create_cml)."),
  token: p.address("token", "A token launched on the lab launchpad."),
  loanId: p.uint("loanId", "The loan id at that line."),
  lockId: p.uint("lockId", "The lock id at the lab locker."),
  positionId: p.uint("positionId", "The position id at that escrow."),
  writer: p.address("writer", "The wallet that posts statements (not the agent's owner)."),
};

function schemaOf(param) {
  const d = { description: param.description };
  switch (param.kind) {
    case "address": return { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", ...d };
    case "uint": return { type: ["string", "integer"], pattern: "^[0-9]+$", ...d, ...(param.default !== undefined ? { default: String(param.default) } : {}) };
    case "usd": return { type: ["string", "number"], description: `${param.description} In tUSDG, e.g. "2.5".`, ...(param.default !== undefined ? { default: String(param.default) } : {}) };
    case "decimal": return { type: ["string", "number"], ...d, ...(param.default !== undefined ? { default: String(param.default) } : {}) };
    case "bool": return { type: "boolean", ...d, ...(param.default !== undefined ? { default: param.default } : {}) };
    case "bytes32": return { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", ...d };
    case "hex": return { type: "string", pattern: "^0x([0-9a-fA-F]{2})*$", ...d };
    default: return { type: "string", ...d, ...(param.default !== undefined ? { default: String(param.default) } : {}) };
  }
}
export function inputSchema(a) {
  return { type: "object", properties: Object.fromEntries(a.params.map((x) => [x.name, schemaOf(x)])), required: a.params.filter((x) => x.required).map((x) => x.name), additionalProperties: false };
}

function parseArgs(a, raw = {}) {
  const out = {};
  const known = new Set(a.params.map((x) => x.name));
  for (const k of Object.keys(raw)) if (!known.has(k)) refuse(`"${k}" is not a parameter of ${a.name}. It takes: ${[...known].join(", ") || "nothing"}.`);
  for (const x of a.params) {
    const v = raw[x.name];
    const empty = v === undefined || v === null || v === "";
    if (empty && x.default === undefined) { if (x.required) refuse(`${x.name} is missing: ${x.description}`); out[x.name] = null; continue; }
    const val = empty ? x.default : v;
    switch (x.kind) {
      case "address": out[x.name] = G.addr(val, x.name); break;
      case "uint": out[x.name] = G.uint(val, x.name, { min: x.min ?? 0n, max: x.max ?? MaxUint256 }); break;
      case "usd": out[x.name] = G.usd(val, x.name, { allowZero: x.allowZero }); break;
      case "decimal": { const t = String(val).trim(); if (!/^\d+(\.\d+)?$/.test(t)) refuse(`${x.name} must be a positive decimal number.`); out[x.name] = t; break; }
      case "bool": out[x.name] = G.bool(val, x.default ?? false); break;
      case "bytes32": out[x.name] = G.bytes32(val, x.name); break;
      case "hex": out[x.name] = G.hexBytes(val, x.name); break;
      default: out[x.name] = String(val);
    }
  }
  return out;
}

// ───────────────────────── context helpers ─────────────────────────
function need() {
  const c = labConfig();
  if (!c.deployed) refuse("The lab's contracts are not deployed on its chain yet, so there is nothing to read or prepare.");
  return c;
}
function writable() {
  const c = need();
  if (!c.writable) refuse(c.problems[0]);
  return c;
}
function step(label, name, to, fn, args, words) {
  return { label, to, data: iface(name).encodeFunctionData(fn, args), value: "0", call: { contract: name, function: fn, args: deep(args) }, words };
}
async function approveIfNeeded(token, owner, spender, amount, what) {
  const a = G.exactApproval(amount);
  const cur = await contract("ERC20", token).allowance(owner, spender);
  if (cur === a) return null;
  return step(`Approve exactly ${what}`, "ERC20", token, "approve", [spender, a], `Lets ${spender} take exactly ${what} from your wallet, no more.`);
}
async function walletFor(from, needs) {
  const c = labConfig();
  const [holds, eth] = await Promise.all([contract("ERC20", c.contracts.labUsd).balanceOf(from), getProvider().getBalance(from)]);
  const short = holds < needs;
  return { address: from, holds: fmtUsd(holds), needs: fmtUsd(needs), ethForGas: formatUnits(eth, 18), short,
    words: short ? `Your wallet holds ${fmtUsd(holds)} and this step needs ${fmtUsd(needs)}: mint test dollars first (mint_test_dollars, at most 5 a step).` : `Your wallet holds ${fmtUsd(holds)}; this step needs ${fmtUsd(needs)}.` };
}
async function kindOf(a) { return Number(await contract("LabFactory", labConfig().contracts.factory).kindOf(a)); }
async function mustBe(a, kind, label) {
  const k = await kindOf(a);
  if (k !== kind) refuse(`${a} is not a ${KIND[kind]} made by the lab factory${k ? ` (it is a ${KIND[k]})` : ""}. The lab only prepares calls to its own contracts. ${label || ""}`.trim());
}
async function labToken(t) {
  const c = labConfig();
  if (t === c.contracts.labUsd) return "labUsd";
  if (await contract("LabLaunchpad", c.contracts.launchpad).madeHere(t)) return "launch";
  if ((await kindOf(t)) === 5) return "base";
  refuse(`${t} is not a token the lab made. The lab moves only its test dollar, its launches' tokens and pool tokens, and the base tokens visitors make for ERC-8465.`);
}
async function owns(agentId, who) {
  const c = labConfig();
  let o;
  try { o = getAddress(await contract("LabIdentityRegistry", c.contracts.identity).ownerOf(agentId)); } catch { refuse(`Agent ${agentId} does not exist in the lab's identity registry.`); }
  return { owner: o, is: o === who };
}
// the latest block's time, read raw: ethers caches identical reads for a moment, and a time check must be fresh
const now = async () => Number(BigInt((await getProvider().send("eth_getBlockByNumber", ["latest", false])).timestamp));

async function finish(a, args, steps, extra = {}) {
  const c = labConfig();
  const sim = [];
  // simulate up to and including the first step that needs an earlier step's effect
  for (const [i, st] of steps.entries()) {
    const r = await simulate({ from: args.from, to: st.to, data: st.data });
    sim.push({ step: i + 1, ...r });
    if (!r.ok) {
      if (i === 0 || !steps.slice(0, i).some((x) => x.call.function === "approve" || x.call.function === "approveLender" || x.call.function === "approve721")) refuse(r.reason, { step: i + 1 });
      sim[i] = { step: i + 1, ok: null, reason: `checked after step ${i}: ${r.reason}` };
      break;
    }
    if (st.call.function === "approve") break;
  }
  return { action: a.name, draft: a.draft, chainId: c.chainId, from: args.from, steps, simulation: sim, nothingSent: true,
    note: `Nothing was sent. Sign and send these ${steps.length === 1 ? "step" : `${steps.length} steps in order`} from ${args.from} on chain ${c.chainId}, then read the result with GET /lab/api/tx?hash=…`, ...extra };
}

// ───────────────────────── the actions ─────────────────────────
export const ACTIONS = [];
const A = (name, def) => ACTIONS.push({ name, ...def });

// ── lab basics ──
A("lab_status", { draft: 0, kind: "read", title: "Lab status", summary: "The lab's chain, latest block, contract addresses, guards and drip.", params: [],
  async run() {
    const c = labConfig();
    const block = c.deployed ? await getProvider().getBlockNumber().catch(() => null) : null;
    return { chainId: c.chainId, chainName: c.chainName, block, writable: c.writable, problems: c.problems, deployed: c.deployed, contracts: c.contracts, explorer: c.explorer,
      guards: { stepCap: "5 tUSDG", approvals: "exact amounts only", tokens: "lab-made tokens only", writesOn: "chain 46630 only (mainnet never)" } };
  } });

A("wallet", { draft: 0, kind: "read", title: "Wallet", summary: "Test ETH and tUSDG of a wallet, the lab agents it owns and the lab contracts it made.", params: [p.address("address", "The wallet to read.")],
  async run(a) {
    const c = need();
    const idr = contract("LabIdentityRegistry", c.contracts.identity);
    const [eth, usd, n, made] = await Promise.all([getProvider().getBalance(a.address), contract("ERC20", c.contracts.labUsd).balanceOf(a.address), idr.balanceOf(a.address), contract("LabFactory", c.contracts.factory).madeBy(a.address)]);
    const agents = [];
    for (let i = 0n; i < n && i < 20n; i++) agents.push(String(await idr.tokenOfOwnerByIndex(a.address, i)));
    const kinds = await Promise.all(made.slice(-40).map(async (m) => ({ address: m, kind: KIND[await kindOf(m)] })));
    return { address: a.address, eth: formatUnits(eth, 18), tUSDG: formatUnits(usd, 6), agents, made: kinds };
  } });

A("tx_result", { draft: 0, kind: "read", title: "Read a transaction back", summary: "Waits for a transaction's receipt and says what it did, with the ids it created.", params: [p.b32("hash", "The transaction hash.")],
  async run(a) { need(); return txResult(a.hash); } });

A("check_interfaces", { draft: 0, kind: "read", title: "Check draft interfaces", summary: "Which of the ten drafts' ERC-165 interfaces a contract on the lab chain reports.", params: [p.address("address", "Any contract on the lab's chain.")],
  async run(a) {
    need();
    const ids = INTERFACE_IDS;
    const c165 = new (await import("ethers")).Contract(a.address, ["function supportsInterface(bytes4) view returns (bool)"], getProvider());
    const out = {};
    for (const [k, v] of Object.entries(ids)) out[k] = { id: v, supported: await c165.supportsInterface(v).catch(() => false) };
    return { address: a.address, interfaces: out };
  } });

A("mint_test_dollars", { draft: 0, kind: "tx", title: "Mint test dollars", summary: "Mints tUSDG, the lab's test dollar of no value, at most 5 a step.", params: [p.from, p.usd("amount", "How much, at most 5."), p.address("to", "Who receives them (default: from).", { optional: true })],
  async run(a) {
    const c = writable();
    G.capStep(a.amount, "This mint");
    return finish(this, a, [step(`Mint ${fmtUsd(a.amount)}`, "LabUSD", c.contracts.labUsd, "mint", [a.to || a.from, a.amount], "A test token of no value; anyone can mint it.")]);
  } });

A("pay_as_customer", { draft: 8458, kind: "tx", title: "Pay an agent as a customer", summary: "Sends tUSDG to an address from the test-dollar contract itself, so it counts as income from someone else (ERC-8458) or as revenue a payee sweeps (ERC-8464).", params: [p.from, p.address("to", "Who is paid: an agent wallet or a payee."), p.usd("amount", "How much, at most 5.")],
  async run(a) {
    const c = writable();
    G.capStep(a.amount, "This payment");
    return finish(this, a, [step(`Pay ${fmtUsd(a.amount)} to ${a.to}`, "LabUSD", c.contracts.labUsd, "payAsCustomer", [a.to, a.amount], "Mints to the test-dollar contract and pays it on: the transfer comes from neither the zero address nor the agent's owner.")]);
  } });

A("send_test_dollars", { draft: 0, kind: "tx", title: "Send test dollars", summary: "Sends tUSDG from your wallet to an address, at most 5 a step (funds a line, a backer or an escrow).", params: [p.from, p.address("to", "Who receives them."), p.usd("amount", "How much, at most 5.")],
  async run(a) {
    const c = writable();
    G.capStep(a.amount, "This transfer");
    return finish(this, a, [step(`Send ${fmtUsd(a.amount)}`, "ERC20", c.contracts.labUsd, "transfer", [a.to, a.amount], `Moves ${fmtUsd(a.amount)} from your wallet to ${a.to}.`)], { wallet: await walletFor(a.from, a.amount) });
  } });

A("register_agent", { draft: 0, kind: "tx", title: "Register a test agent", summary: "Registers an ERC-8004 identity in the lab's identity registry, owned by your wallet.", params: [p.from, p.text("name", "A short name for the agent.", { default: "lab-agent" })],
  async run(a) {
    const c = writable();
    const name = G.text(a.name, "name", { min: 3, max: 40 });
    const file = { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name, description: "MIRAI Lab test agent", image: "", services: [], x402Support: false };
    const uri = "data:application/json;base64," + Buffer.from(JSON.stringify(file)).toString("base64");
    return finish(this, a, [step(`Register agent "${name}"`, "LabIdentityRegistry", c.contracts.identity, "register(string)", [uri], "Mints an identity to your wallet; its agent wallet starts as your wallet.")]);
  } });

// ── ERC-8460 credit lines ──
A("create_line", { draft: 8460, kind: "tx", title: "Make your credit line", summary: "Makes a credit line you own: you fund it, set limits, and take the money back.", params: [p.from, p.uint("feeBps", "Fee in basis points per 30 days (100 = 1%), at most 1000.", { default: 100, max: 1000n }), p.uint("graceSeconds", "Grace after the due time before a default can be marked, 60 to 2592000.", { default: 120, min: 60n, max: 2592000n }), p.uint("maxTermSeconds", "Longest term, 60 to 7776000.", { default: 86400, min: 60n, max: 7776000n })],
  async run(a) {
    const c = writable();
    return finish(this, a, [step("Make a credit line", "LabFactory", c.contracts.factory, "createLine", [a.feeBps, a.graceSeconds, a.maxTermSeconds], `Fee ${Number(a.feeBps) / 100}% per 30 days, ${a.graceSeconds} s of grace, terms up to ${a.maxTermSeconds} s. You are its admin.`)]);
  } });

A("set_credit_limit", { draft: 8460, kind: "tx", title: "Set an agent's limit", summary: "Sets how much an agent can draw from your line without a backer (at most 5).", params: [p.from, P.line, P.agentId, p.usd("amount", "The limit, at most 5.", { allowZero: true })],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    G.capStep(a.amount, "This limit");
    return finish(this, a, [step(`Limit agent ${a.agentId} to ${fmtUsd(a.amount)}`, "LabCreditLine", a.line, "setCreditLimit", [a.agentId, a.amount], "Only the line's admin can set it.")]);
  } });

A("set_delegate", { draft: 8460, kind: "tx", title: "Name a delegate", summary: "The agent's owner names (or removes) another wallet that may borrow for the agent at this line, until the agent changes hands.", params: [p.from, P.line, P.agentId, p.address("account", "The delegate wallet."), p.bool("allowed", "true to name, false to remove.", { default: true })],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    if (!(await owns(a.agentId, a.from)).is) refuse(`Only agent ${a.agentId}'s owner can name a delegate.`);
    return finish(this, a, [step(`${a.allowed ? "Name" : "Remove"} delegate ${a.account}`, "LabCreditLine", a.line, "setDelegate", [a.agentId, a.account, a.allowed], "A delegate stops being one when the agent is transferred.")]);
  } });

A("quote_loan", { draft: 8460, kind: "read", title: "Quote a loan", summary: "The fee a draw would record, what the line can lend the agent now, and whether a wallet can draw.", params: [P.line, P.agentId, p.usd("amount", "How much."), p.uint("termSeconds", "The term in seconds.", { default: 3600 }), p.address("from", "A wallet to check as controller.", { optional: true })],
  async run(a) {
    need();
    await mustBe(a.line, 1);
    const l = contract("LabCreditLine", a.line);
    const [fee, avail, ctrl] = await Promise.all([l.quote(a.agentId, a.amount, a.termSeconds), l.availableCredit(a.agentId), a.from ? l.isController(a.agentId, a.from) : null]);
    return { fee: fmtUsd(fee), feeBaseUnits: s(fee), repay: fmtUsd(a.amount + fee), available: fmtUsd(avail), controller: ctrl };
  } });

A("borrow", { draft: 8460, kind: "tx", title: "Borrow", summary: "Draws on a line for an agent. The lab keeps the draw plus its fee within 5, so the repayment fits one step too.", params: [p.from, P.line, P.agentId, p.usd("amount", "How much to borrow."), p.uint("termSeconds", "The term in seconds (at least 60).", { default: 3600, min: 60n }), p.address("to", "Who receives the money (default: from).", { optional: true })],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    const l = contract("LabCreditLine", a.line);
    const [ctrl, avail, fee, open, maxTerm] = await Promise.all([l.isController(a.agentId, a.from), l.availableCredit(a.agentId), l.quote(a.agentId, a.amount, a.termSeconds), l.openLoanOf(a.agentId), l.maxTerm()]);
    if (!ctrl) refuse(`${a.from} cannot borrow for agent ${a.agentId}: only its owner or a delegate the owner named at this line can.`);
    if (open !== 0n) refuse(`Agent ${a.agentId} already has loan ${open} open at this line; the lab line allows one at a time. Repay it first.`);
    if (a.termSeconds > maxTerm) refuse(`This line lends for at most ${maxTerm} seconds.`);
    if (a.amount > avail) refuse(`The line can lend agent ${a.agentId} at most ${fmtUsd(avail)} now.`);
    G.capStep(a.amount + fee, "This loan with its fee");
    return finish(this, a, [step(`Borrow ${fmtUsd(a.amount)} for ${a.termSeconds} s`, "LabCreditLine", a.line, "borrow", [a.agentId, a.amount, a.termSeconds, a.to || a.from, fee], `Fee ${fmtUsd(fee)} (the most you allow); repay ${fmtUsd(a.amount + fee)} by the due time.`)]);
  } });

A("repay", { draft: 8460, kind: "tx", title: "Repay a loan", summary: "Repays a loan in full; anyone can repay any loan. An exact approval first when needed.", params: [p.from, P.line, P.loanId],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    const due = await contract("LabCreditLine", a.line).amountDue(a.loanId);
    if (due === 0n) refuse(`Loan ${a.loanId} is not open at this line.`);
    G.capStep(due, "This repayment");
    const steps = [await approveIfNeeded(c.contracts.labUsd, a.from, a.line, due, fmtUsd(due)), step(`Repay loan ${a.loanId}`, "LabCreditLine", a.line, "repay", [a.loanId, due], `Pays ${fmtUsd(due)}: principal and fee.`)].filter(Boolean);
    return finish(this, a, steps, { wallet: await walletFor(a.from, due) });
  } });

A("mark_default", { draft: 8460, kind: "tx", title: "Mark a default", summary: "Anyone marks a loan defaulted once its grace has passed. A backed loan charges its backer; the lab line records the default in the default registry.", params: [p.from, P.line, P.loanId],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    const li = await contract("LabCreditLine", a.line).loanInfo(a.loanId);
    if (Number(li.status) !== 1) refuse(`Loan ${a.loanId} is not open.`);
    const t = await now();
    if (t < Number(li.defaultableAt)) refuse(`Loan ${a.loanId} can be marked defaulted from ${li.defaultableAt} (${rel(li.defaultableAt, t)}).`);
    return finish(this, a, [step(`Mark loan ${a.loanId} defaulted`, "LabCreditLine", a.line, "markDefault", [a.loanId], "Names the owner at the draw; reported to the lab default registry.")]);
  } });

A("withdraw_line", { draft: 8460, kind: "tx", title: "Take money back from your line", summary: "The line's admin takes back what the line holds and does not keep for backers.", params: [p.from, P.line, p.usd("amount", "How much."), p.address("to", "Where it goes (default: from).", { optional: true })],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    const liq = await contract("LabCreditLine", a.line).liquidity();
    if (a.amount > liq) refuse(`The line can release at most ${fmtUsd(liq)}.`);
    return finish(this, a, [step(`Withdraw ${fmtUsd(a.amount)}`, "LabCreditLine", a.line, "withdraw", [a.to || a.from, a.amount], "Only the admin can.")]);
  } });

A("line_info", { draft: 8460, kind: "read", title: "Read a line", summary: "A line's terms and money, and for an agent: limit, credit available, open loan, backer and defaults.", params: [P.line, p.uint("agentId", "An agent to read at this line.", { optional: true })],
  async run(a) {
    need();
    await mustBe(a.line, 1);
    const l = contract("LabCreditLine", a.line);
    const [admin, fee, grace, maxTerm, liq, reserved, last, bal] = await Promise.all([l.admin(), l.feeBpsPer30Days(), l.graceSeconds(), l.maxTerm(), l.liquidity(), l.reservedForBackers(), l.lastLoanId(), contract("ERC20", labConfig().contracts.labUsd).balanceOf(a.line)]);
    const out = { line: a.line, admin, feeBpsPer30Days: Number(fee), graceSeconds: Number(grace), maxTermSeconds: Number(maxTerm), holds: fmtUsd(bal), liquidity: fmtUsd(liq), reservedForBackers: fmtUsd(reserved), loans: s(last) };
    if (a.agentId !== null) {
      const [lim, avail, open, backer, bl, nonce, unsettled] = await Promise.all([l.creditLimit(a.agentId), l.availableCredit(a.agentId), l.openLoanOf(a.agentId), l.backerOf(a.agentId), l.backedLine(a.agentId), l.consentNonce(a.agentId), l.unsettledDefaults(a.agentId)]);
      out.agent = { agentId: s(a.agentId), creditLimit: fmtUsd(lim), available: fmtUsd(avail), openLoan: s(open), backer, backedLine: fmtUsd(bl[0]), backedOutstanding: fmtUsd(bl[1]), consentNonce: s(nonce), unsettledDefaults: s(unsettled) };
      if (open !== 0n) out.agent.loan = await loanView(l, open);
    }
    return out;
  } });

async function loanView(l, id) {
  const [li, due, backer, rec] = await Promise.all([l.loanInfo(id), l.amountDue(id), l.backerOfLoan(id), l.defaultRecordOf(id)]);
  const t = await now();
  return { loanId: s(id), agentId: s(li.agentId), owner: li.owner, principal: fmtUsd(li.principal), fee: fmtUsd(li.fee), due: fmtUsd(due), issuedAt: Number(li.issuedAt), dueAt: Number(li.dueAt),
    defaultableAt: Number(li.defaultableAt), status: ["None", "Active", "Repaid", "Defaulted"][Number(li.status)], backer, defaultRecord: s(rec),
    words: Number(li.status) === 1 ? `Due ${rel(li.dueAt, t)}; can be marked defaulted ${rel(li.defaultableAt, t)}.` : undefined };
}
A("loan_info", { draft: 8460, kind: "read", title: "Read a loan", summary: "One loan as the line records it, with its status now.", params: [P.line, P.loanId],
  async run(a) { need(); await mustBe(a.line, 1); return loanView(contract("LabCreditLine", a.line), a.loanId); } });

// ── ERC-8467 backers ──
A("create_backer", { draft: 8467, kind: "tx", title: "Make your backer", summary: "Makes a backer you own, with its rules: the largest loan and longest term it lets through.", params: [p.from, p.usd("maxLoan", "Largest loan it allows, at most 5.", { default: "5" }), p.uint("maxTermSeconds", "Longest term it allows.", { default: 86400 })],
  async run(a) {
    const c = writable();
    G.capStep(a.maxLoan, "The largest loan");
    return finish(this, a, [step("Make a backer", "LabFactory", c.contracts.factory, "createBacker", [a.maxLoan, a.maxTermSeconds], `Lets through loans up to ${fmtUsd(a.maxLoan)} for up to ${a.maxTermSeconds} s.`)]);
  } });

A("set_backer_rules", { draft: 8467, kind: "tx", title: "Change your backer's rules", summary: "Largest loan, longest term, paused.", params: [p.from, P.backer, p.usd("maxLoan", "Largest loan, at most 5."), p.uint("maxTermSeconds", "Longest term."), p.bool("paused", "Refuse every draw.", { default: false })],
  async run(a) { writable(); await mustBe(a.backer, 2); G.capStep(a.maxLoan, "The largest loan"); return finish(this, a, [step("Set the backer's rules", "LabCreditBacker", a.backer, "setRules", [a.maxLoan, a.maxTermSeconds, a.paused], "Only its owner can.")]); } });

A("backer_allowance", { draft: 8467, kind: "tx", title: "Let a line charge your backer", summary: "Your backer approves a line for an exact amount: the most a default there can take from it.", params: [p.from, P.backer, P.line, p.usd("amount", "Exact allowance, at most 5.")],
  async run(a) {
    writable();
    await mustBe(a.backer, 2);
    await mustBe(a.line, 1);
    G.capStep(a.amount, "This allowance");
    return finish(this, a, [step(`Allow the line ${fmtUsd(a.amount)}`, "LabCreditBacker", a.backer, "approveLender", [a.line, G.exactApproval(a.amount)], "An exact approval from the backer to the line.")]);
  } });

A("backer_consent", { draft: 8467, kind: "sign", title: "Consent to a backer (owner signs)", summary: "The agent's owner signs, without a transaction, that a backer may stand behind its line for an amount (EIP-712 BackerConsent).", params: [p.from, P.line, P.agentId, P.backer, p.usd("amount", "The line the backer stands behind, at most 5."), p.uint("deadlineSeconds", "How long the consent is valid.", { default: 3600 })],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    await mustBe(a.backer, 2);
    G.capStep(a.amount, "This line");
    if (!(await owns(a.agentId, a.from)).is) refuse(`Only agent ${a.agentId}'s owner can consent.`);
    const nonce = await contract("LabCreditLine", a.line).consentNonce(a.agentId);
    const deadline = BigInt(await now()) + a.deadlineSeconds;
    const typedData = consentTyped(c.chainId, a.line, { lender: a.line, agentId: s(a.agentId), backer: a.backer, line: s(a.amount), nonce: s(nonce), deadline: s(deadline) });
    return { action: this.name, draft: 8467, kind: "sign", signer: a.from, typedData, nothingSent: true,
      next: { action: "back_agent", with: { line: a.line, agentId: s(a.agentId), backer: a.backer, amount: formatUnits(a.amount, 6), deadline: s(deadline), signature: "<the signature>" } },
      note: "Sign this with eth_signTypedData_v4 (no transaction, no gas). The backer's owner then sends back_agent with the signature." };
  } });
function consentTyped(chainId, line, message) {
  return { domain: { name: "Agent Credit Backers", version: "1", chainId, verifyingContract: line },
    types: { BackerConsent: [{ name: "lender", type: "address" }, { name: "agentId", type: "uint256" }, { name: "backer", type: "address" }, { name: "line", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "BackerConsent", message };
}

A("back_agent", { draft: 8467, kind: "tx", title: "Stand your backer behind an agent", summary: "Your backer calls the line's setBacker with the owner's signed consent.", params: [p.from, P.backer, P.line, P.agentId, p.usd("amount", "The line, as consented."), p.uint("deadline", "The consent's deadline (unix seconds)."), p.hex("signature", "The owner's EIP-712 signature.")],
  async run(a) {
    const c = writable();
    await mustBe(a.backer, 2);
    await mustBe(a.line, 1);
    const [{ owner }, nonce] = await Promise.all([owns(a.agentId, a.from), contract("LabCreditLine", a.line).consentNonce(a.agentId)]);
    const td = consentTyped(c.chainId, a.line, { lender: a.line, agentId: a.agentId, backer: a.backer, line: a.amount, nonce, deadline: a.deadline });
    let signer = "";
    try { signer = verifyTypedData(td.domain, td.types, td.message, a.signature); } catch {}
    if (signer !== owner) refuse(`The signature is not agent ${a.agentId}'s owner's consent for these values and the current nonce (${nonce}). Ask the owner to sign backer_consent again.`);
    if (BigInt(await now()) > a.deadline) refuse("The consent's deadline has passed. Ask the owner for a new one.");
    if ((await contract("LabCreditBacker", a.backer).owner()) !== a.from) refuse("Only the backer's owner can stand it behind an agent.");
    return finish(this, a, [step(`Back agent ${a.agentId} for ${fmtUsd(a.amount)}`, "LabCreditBacker", a.backer, "back", [a.line, a.agentId, a.amount, a.deadline, a.signature], "The line checks the consent and makes your backer the agent's backer.")]);
  } });

A("unback_agent", { draft: 8467, kind: "tx", title: "End your backing", summary: "Your backer leaves the agent's line (nothing may be outstanding under it).", params: [p.from, P.backer, P.line, P.agentId],
  async run(a) { writable(); await mustBe(a.backer, 2); return finish(this, a, [step(`Stop backing agent ${a.agentId}`, "LabCreditBacker", a.backer, "unback", [a.line, a.agentId], "The line tells the backer the whole line is released.")]); } });

A("remove_backer", { draft: 8467, kind: "tx", title: "Remove the backer (owner)", summary: "The agent's owner ends the backing (nothing may be outstanding).", params: [p.from, P.line, P.agentId],
  async run(a) { writable(); await mustBe(a.line, 1); return finish(this, a, [step(`Remove agent ${a.agentId}'s backer`, "LabCreditLine", a.line, "removeBacker", [a.agentId], "Also raises the consent nonce, so older consents stop working.")]); } });

A("revoke_consents", { draft: 8467, kind: "tx", title: "Revoke consents", summary: "The agent's owner voids every consent it signed and nobody has used.", params: [p.from, P.line, P.agentId],
  async run(a) { writable(); await mustBe(a.line, 1); if (!(await owns(a.agentId, a.from)).is) refuse("Only the agent's owner can revoke its consents."); return finish(this, a, [step("Revoke consents", "LabCreditLine", a.line, "revokeConsents", [a.agentId], "The backing, if any, stays as it is.")]); } });

A("pay_loss", { draft: 8467, kind: "tx", title: "Pay a backer's unpaid charge", summary: "After a default, anyone pays in the part of the principal the backer did not pay.", params: [p.from, P.line, P.loanId, p.usd("amount", "How much, at most 5.")],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    const [, unpaid] = await contract("LabCreditLine", a.line).lossInfo(a.loanId);
    const take = a.amount < unpaid ? a.amount : unpaid;
    if (take === 0n) refuse(`Nothing of loan ${a.loanId}'s charge is unpaid.`);
    G.capStep(take, "This payment");
    return finish(this, a, [await approveIfNeeded(c.contracts.labUsd, a.from, a.line, take, fmtUsd(take)), step(`Pay ${fmtUsd(take)} of the charge`, "LabCreditLine", a.line, "payLoss", [a.loanId, take], "Counts as paid by the backer.")].filter(Boolean), { wallet: await walletFor(a.from, take) });
  } });

A("recover_loan", { draft: 8467, kind: "tx", title: "Recover a defaulted loan", summary: "Pays toward a defaulted backed loan: first the backer's unpaid part, then back to the backer, then the fee.", params: [p.from, P.line, P.loanId, p.usd("amount", "How much, at most 5.")],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    const l = contract("LabCreditLine", a.line);
    const [li, loss] = await Promise.all([l.loanInfo(a.loanId), l.lossInfo(a.loanId)]);
    const cap = li.principal + li.fee - loss[2];
    const take = a.amount < cap ? a.amount : cap;
    if (take === 0n) refuse(`Loan ${a.loanId} is fully recovered, or it is not a defaulted backed loan.`);
    G.capStep(take, "This recovery");
    return finish(this, a, [await approveIfNeeded(c.contracts.labUsd, a.from, a.line, take, fmtUsd(take)), step(`Recover ${fmtUsd(take)}`, "LabCreditLine", a.line, "recover", [a.loanId, take], "What reaches the backer waits in the line until anyone pays it out (pay_backer).")].filter(Boolean), { wallet: await walletFor(a.from, take) });
  } });

A("pay_backer", { draft: 8467, kind: "tx", title: "Pay a backer its recoveries", summary: "Anyone pays a backer what recoveries credited to it.", params: [p.from, P.line, P.backer],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    const due = await contract("LabCreditLine", a.line).dueToBacker(a.backer);
    if (due === 0n) refuse("Nothing is due to that backer at this line.");
    return finish(this, a, [step(`Pay the backer ${fmtUsd(due)}`, "LabCreditLine", a.line, "payBacker", [a.backer], "Goes to the backer and to no other address.")]);
  } });

A("backer_info", { draft: 8467, kind: "read", title: "Read a backer", summary: "A backer's owner, rules, money, allowance to a line and what it stands behind there.", params: [P.backer, p.address("line", "A line to read it at.", { optional: true }), p.uint("agentId", "An agent at that line.", { optional: true })],
  async run(a) {
    const c = need();
    await mustBe(a.backer, 2);
    const b = contract("LabCreditBacker", a.backer);
    const [owner, maxLoan, maxTerm, paused, bal] = await Promise.all([b.owner(), b.maxLoan(), b.maxTerm(), b.paused(), contract("ERC20", c.contracts.labUsd).balanceOf(a.backer)]);
    const out = { backer: a.backer, owner, maxLoan: fmtUsd(maxLoan), maxTermSeconds: Number(maxTerm), paused, holds: fmtUsd(bal) };
    if (a.line) {
      out.allowanceToLine = fmtUsd(await contract("ERC20", c.contracts.labUsd).allowance(a.backer, a.line));
      if (a.agentId !== null) { out.standing = fmtUsd(await b.standing(a.line, a.agentId)); out.lossesPaid = fmtUsd(await b.lossesPaid(a.line, a.agentId)); }
    }
    return out;
  } });

A("loss_info", { draft: 8467, kind: "read", title: "Read a backed default", summary: "What the backer paid of its charge, what is unpaid, what was recovered and returned to it.", params: [P.line, P.loanId],
  async run(a) {
    need();
    await mustBe(a.line, 1);
    const l = contract("LabCreditLine", a.line);
    const [r, backer] = await Promise.all([l.lossInfo(a.loanId), l.backerOfLoan(a.loanId)]);
    return { loanId: s(a.loanId), backer, paid: fmtUsd(r[0]), unpaid: fmtUsd(r[1]), recovered: fmtUsd(r[2]), returned: fmtUsd(r[3]), dueToBacker: backer !== ZeroAddress ? fmtUsd(await l.dueToBacker(backer)) : "0 tUSDG" };
  } });

// ── ERC-8461 default registry ──
A("record_default", { draft: 8461, kind: "tx", title: "Record a default", summary: "Any lender records a default of an agent, with the owner the loan named, under its primary.", params: [p.from, P.agentId, p.address("owner", "The owner the defaulted loan recorded at its draw."), p.usd("principal", "The principal that defaulted."), p.address("line", "The lending contract (to derive the loan reference).", { optional: true }), p.uint("loanId", "The loan id there.", { optional: true }), p.b32("loanRef", "Or your own loan reference.", { optional: true })],
  async run(a) {
    const c = writable();
    let ref = a.loanRef;
    if (!ref) {
      if (!a.line || a.loanId === null) refuse("Give either line and loanId, or a loanRef.");
      ref = keccak256(coder.encode(["uint256", "address", "uint256"], [c.chainId, a.line, a.loanId]));
    }
    return finish(this, a, [step(`Record a default of agent ${a.agentId}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "recordDefault", [a.agentId, a.owner, c.contracts.labUsd, a.principal, ref], `Loan reference ${ref}. It can be voided within one day.`)], { loanRef: ref });
  } });

A("record_cure", { draft: 8461, kind: "tx", title: "Record a cure", summary: "The reporter (or its primary) records that a default was cured, with what was recovered.", params: [p.from, p.uint("recordId", "The record id."), p.usd("recovered", "What came back.", { allowZero: true })],
  async run(a) { const c = writable(); return finish(this, a, [step(`Cure record ${a.recordId}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "recordCure", [a.recordId, a.recovered], "A record is cured once and never changes again.")]); } });

A("void_record", { draft: 8461, kind: "tx", title: "Void a record", summary: "The reporter (or its primary) voids a record within the void window, for a default recorded in error.", params: [p.from, p.uint("recordId", "The record id.")],
  async run(a) {
    const c = writable();
    const reg = contract("LabDefaultRegistry", c.contracts.defaultRegistry);
    const [r, w] = await Promise.all([reg.getRecord(a.recordId).catch(() => refuse(`There is no record ${a.recordId}.`)), reg.voidWindow()]);
    const t = await now();
    if (Number(r.recordedAt) + Number(w) <= t) refuse(`The window to void record ${a.recordId} closed ${rel(Number(r.recordedAt) + Number(w), t)}.`);
    return finish(this, a, [step(`Void record ${a.recordId}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "voidRecord", [a.recordId], "Frees its loan reference again.")]);
  } });

A("set_primary", { draft: 8461, kind: "tx", title: "Propose a primary", summary: "A reporter proposes the address its new records are stored under (zero or itself to be its own).", params: [p.from, p.address("primary", "The proposed primary.")],
  async run(a) { const c = writable(); return finish(this, a, [step(`Propose ${a.primary}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "setPrimary", [a.primary], "Takes effect when the primary accepts.")]); } });
A("accept_primary", { draft: 8461, kind: "tx", title: "Accept a reporter", summary: "The proposed primary accepts a reporter.", params: [p.from, p.address("reporter", "The reporter that proposed you.")],
  async run(a) { const c = writable(); return finish(this, a, [step(`Accept ${a.reporter}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "acceptPrimary", [a.reporter], "Records already written keep their primary.")]); } });
A("drop_reporter", { draft: 8461, kind: "tx", title: "Drop a reporter", summary: "A primary makes a reporter its own primary again.", params: [p.from, p.address("reporter", "The reporter.")],
  async run(a) { const c = writable(); return finish(this, a, [step(`Drop ${a.reporter}`, "LabDefaultRegistry", c.contracts.defaultRegistry, "dropReporter", [a.reporter], "")]); } });

A("cure_line_default", { draft: 8461, kind: "tx", title: "Cure your line's default record", summary: "Your line reported a default when it was marked; as its admin, record the cure with what came back.", params: [p.from, P.line, P.loanId],
  async run(a) {
    writable();
    await mustBe(a.line, 1);
    if ((await contract("LabCreditLine", a.line).defaultRecordOf(a.loanId)) === 0n) refuse(`Loan ${a.loanId} has no default record from this line.`);
    return finish(this, a, [step(`Cure loan ${a.loanId}'s record`, "LabCreditLine", a.line, "cureDefault", [a.loanId], "Recovered = what the backer paid plus what recoveries took.")]);
  } });

A("defaults_of", { draft: 8461, kind: "read", title: "Count defaults", summary: "Open, cured and provisional defaults of an agent (or an owner) under the primaries you trust, and the records.", params: [p.uint("agentId", "The agent.", { optional: true }), p.address("owner", "Or an owner.", { optional: true }), p.text("trusted", "Comma-separated primaries you trust (default: every reporter seen).", { optional: true })],
  async run(a) {
    const c = need();
    if (a.agentId === null && !a.owner) refuse("Give an agentId or an owner.");
    const reg = contract("LabDefaultRegistry", c.contracts.defaultRegistry);
    const ids = a.agentId !== null ? await reg.recordsOfAgent(a.agentId, 0, 50) : await reg.recordsOfOwner(a.owner, 0, 50);
    const records = await Promise.all(ids.map(async (id) => { const r = await reg.getRecord(id); return { recordId: s(id), reporter: r.reporter, primary: r.primary, agentId: s(r.agentId), owner: r.owner, principal: fmtUsd(r.principal), loanRef: r.loanRef, recordedAt: Number(r.recordedAt), curedAt: Number(r.curedAt), voidedAt: Number(r.voidedAt), recovered: fmtUsd(r.recovered) }; }));
    const trusted = a.trusted ? a.trusted.split(",").map((x) => G.addr(x.trim(), "trusted primary")) : [...new Set(records.map((r) => r.primary))];
    const [open, cured, provisional] = a.agentId !== null ? await reg.agentDefaults(a.agentId, trusted) : await reg.ownerDefaults(a.owner, trusted);
    return { trusted, open: s(open), cured: s(cured), provisional: s(provisional), records, words: `${open} open, ${cured} cured, ${provisional} provisional (still voidable) under ${trusted.length} trusted primar${trusted.length === 1 ? "y" : "ies"}.` };
  } });

// ── ERC-8464 payees ──
A("create_payee", { draft: 8464, kind: "tx", title: "Make the agent's payee", summary: "Makes a repay-first payee for an agent: the address where it is paid.", params: [p.from, P.agentId],
  async run(a) { const c = writable(); await owns(a.agentId, a.from); return finish(this, a, [step(`Make a payee for agent ${a.agentId}`, "LabFactory", c.contracts.factory, "createPayee", [a.agentId], "Its owner is always the agent's current owner.")]); } });

A("add_creditor", { draft: 8464, kind: "tx", title: "Add a creditor", summary: "The agent's owner adds a creditor, junior to those before, with the share of each sweep it may take.", params: [p.from, P.payee, p.address("creditor", "A creditor contract, e.g. your lab line."), p.uint("maxShareBps", "The most it may take of a sweep, 1 to 10000.", { default: 5000, min: 1n, max: 10000n })],
  async run(a) {
    writable();
    await mustBe(a.payee, 3);
    const agentId = await contract("LabRepayFirstPayee", a.payee).agentId();
    if (!(await owns(agentId, a.from)).is) refuse(`Only agent ${agentId}'s owner can add a creditor.`);
    return finish(this, a, [step(`Add creditor ${a.creditor}`, "LabRepayFirstPayee", a.payee, "addCreditor", [a.creditor, a.maxShareBps], `Up to ${Number(a.maxShareBps) / 100}% of each sweep, repaid before anything reaches the owner.`)]);
  } });

A("remove_creditor", { draft: 8464, kind: "tx", title: "Remove a creditor", summary: "The owner removes a creditor that has no claim (a creditor can always remove itself).", params: [p.from, P.payee, p.address("creditor", "The creditor.")],
  async run(a) {
    writable();
    await mustBe(a.payee, 3);
    if (a.from !== a.creditor) {
      const agentId = await contract("LabRepayFirstPayee", a.payee).agentId();
      const claim = await new (await import("ethers")).Contract(a.creditor, ABI.LabCreditLine, getProvider()).hasClaim(agentId).catch(() => true);
      if (claim) refuse("This creditor still has a claim on the agent (a loan open or a default not settled), so the owner cannot remove it.");
    }
    return finish(this, a, [step(`Remove creditor ${a.creditor}`, "LabRepayFirstPayee", a.payee, "removeCreditor", [a.creditor], "Its reserves end.")]);
  } });

A("set_beneficiary", { draft: 8464, kind: "tx", title: "Set where revenue goes", summary: "The owner names where a sweep forwards what creditors leave (it holds while that owner holds the agent).", params: [p.from, P.payee, p.address("beneficiary", "The address.")],
  async run(a) { writable(); await mustBe(a.payee, 3); return finish(this, a, [step(`Forward to ${a.beneficiary}`, "LabRepayFirstPayee", a.payee, "setBeneficiary", [a.beneficiary], "")]); } });

A("sweep_payee", { draft: 8464, kind: "tx", title: "Sweep the payee", summary: "Anyone sweeps: creditors first (up to their shares, the rest reserved), then the beneficiary.", params: [p.from, P.payee],
  async run(a) { const c = writable(); await mustBe(a.payee, 3); return finish(this, a, [step("Sweep tUSDG", "LabRepayFirstPayee", a.payee, "sweep", [c.contracts.labUsd], "Let the wallet estimate gas: each creditor is called with a fixed gas allowance.")]); } });

A("payee_info", { draft: 8464, kind: "read", title: "Read a payee", summary: "A payee's agent, beneficiary, balance, and each creditor with its share, what it is owed and its reserve.", params: [p.address("payee", "The payee.", { optional: true }), p.uint("agentId", "Or the agent (its latest lab payee).", { optional: true })],
  async run(a) {
    const c = need();
    let payee = a.payee;
    if (!payee) { if (a.agentId === null) refuse("Give a payee or an agentId."); payee = await contract("LabFactory", c.contracts.factory).payeeOfAgent(a.agentId); if (payee === ZeroAddress) refuse(`Agent ${a.agentId} has no lab payee yet.`); }
    await mustBe(payee, 3);
    const pe = contract("LabRepayFirstPayee", payee);
    const [agentId, ben, list, bal] = await Promise.all([pe.agentId(), pe.beneficiary(), pe.creditors(), contract("ERC20", c.contracts.labUsd).balanceOf(payee)]);
    const creditors = await Promise.all(list.map(async (cr) => {
      const [share, res] = await Promise.all([pe.maxShareBps(cr), pe.reserved(cr, c.contracts.labUsd)]);
      const owed = await new (await import("ethers")).Contract(cr, ABI.LabCreditLine, getProvider()).amountOwed(agentId, c.contracts.labUsd).catch(() => 0n);
      return { creditor: cr, maxShareBps: Number(share), owed: fmtUsd(owed), reserved: fmtUsd(res) };
    }));
    return { payee, agentId: s(agentId), beneficiary: ben, holds: fmtUsd(bal), creditors };
  } });

// ── ERC-8459 / ERC-8462 / ERC-8463 launches ──
A("launch_token", { draft: 8459, kind: "tx", title: "Launch a token", summary: "Launches a token with a pool of your tUSDG, locks the pool's liquidity (ERC-8463), declares the launch (ERC-8462) and opens its creator fee stream (ERC-8459). With an agentId, sign the creator authorization first.", params: [p.from, p.text("name", "Token name.", { default: "Lab Coin" }), p.text("symbol", "Token symbol.", { default: "LABC" }), p.usd("quoteIn", "Your tUSDG for the pool, at most 5.", { default: "5" }), p.uint("lockSeconds", "How long the liquidity stays locked (60 to 31536000).", { default: 600, min: 60n, max: 31536000n }), p.address("feeRecipient", "Who receives the creator fees (default: from).", { optional: true }), p.uint("agentId", "Attach your ERC-8004 identity (optional; needs a signature).", { optional: true }), p.uint("deadline", "The authorization's deadline (from the signing step).", { optional: true }), p.hex("signature", "Your EIP-712 creator authorization (from the signing step).", { optional: true })],
  async run(a) {
    const c = writable();
    const name = G.text(a.name, "name", { min: 2, max: 32 });
    const symbol = G.text(a.symbol, "symbol", { min: 2, max: 10, pattern: /^[A-Za-z0-9]+$/ });
    G.capStep(a.quoteIn, "This launch");
    const pad = contract("LabLaunchpad", c.contracts.launchpad);
    let identity = ZeroAddress, agentId = 0n, deadline = 0n, sig = "0x";
    if (a.agentId !== null) {
      if (!(await owns(a.agentId, a.from)).is) refuse(`You do not own agent ${a.agentId}, so you cannot attach it to your launch.`);
      const [token, , launchId] = await pad.predictLaunch(a.from, name, symbol);
      if (!a.signature) {
        const dl = BigInt(await now()) + 3600n;
        const typedData = authTyped(c, { declarationId: launchId, venue: c.contracts.launchpad, token, creator: a.from, identityRegistry: c.contracts.identity, agentId: s(a.agentId), deadline: s(dl) });
        return { action: this.name, draft: 8462, kind: "sign", signer: a.from, typedData, nothingSent: true,
          next: { action: "launch_token", with: { name, symbol, quoteIn: formatUnits(a.quoteIn, 6), lockSeconds: s(a.lockSeconds), agentId: s(a.agentId), deadline: s(dl), signature: "<the signature>" } },
          note: "Sign this creator authorization (ERC-8462, no gas), then prepare launch_token again with deadline and signature. It names your next launch's token address, which the launchpad derives from your wallet, name and symbol." };
      }
      if (a.deadline === null) refuse("Give the deadline from the signing step with the signature.");
      const td = authTyped(c, { declarationId: launchId, venue: c.contracts.launchpad, token, creator: a.from, identityRegistry: c.contracts.identity, agentId: a.agentId, deadline: a.deadline });
      let signer = "";
      try { signer = verifyTypedData(td.domain, td.types, td.message, a.signature); } catch {}
      if (signer !== a.from) refuse("The signature is not your authorization for this launch (name, symbol, identity or deadline differ, or you launched since). Sign again.");
      identity = c.contracts.identity; agentId = a.agentId; deadline = a.deadline; sig = a.signature;
    }
    const params = [name, symbol, a.quoteIn, a.lockSeconds, a.feeRecipient || ZeroAddress, identity, agentId, deadline, sig];
    const steps = [await approveIfNeeded(c.contracts.labUsd, a.from, c.contracts.launchpad, a.quoteIn, fmtUsd(a.quoteIn)),
      step(`Launch ${symbol}`, "LabLaunchpad", c.contracts.launchpad, "launch", [params], `1,000,000 ${symbol}: 2% to you, 98% in a pool with your ${fmtUsd(a.quoteIn)}; the pool tokens locked for ${a.lockSeconds} s with you as beneficiary; 1% of each trade to the fee stream.`)].filter(Boolean);
    return finish(this, a, steps, { wallet: await walletFor(a.from, a.quoteIn) });
  } });
function authTyped(c, message) {
  return { domain: { name: "Launch Declarations", version: "1", chainId: c.chainId, verifyingContract: c.contracts.declarations },
    types: { CreatorAuthorization: [{ name: "declarationId", type: "bytes32" }, { name: "venue", type: "address" }, { name: "token", type: "address" }, { name: "creator", type: "address" }, { name: "identityRegistry", type: "address" }, { name: "agentId", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "CreatorAuthorization", message: deep(message) };
}

A("buy_token", { draft: 8459, kind: "tx", title: "Buy a launched token", summary: "Buys with tUSDG through the launchpad; 1% goes to the token's creator fee stream in the same transaction.", params: [p.from, P.token, p.usd("quoteIn", "tUSDG to spend, at most 5."), p.uint("slippageBps", "How far the price may move, in basis points.", { default: 300, max: 5000n })],
  async run(a) {
    const c = writable();
    G.capStep(a.quoteIn, "This buy");
    const pad = contract("LabLaunchpad", c.contracts.launchpad);
    const [out, fee] = await pad.quoteBuy(a.token, a.quoteIn).catch(() => refuse("That token was not launched on the lab launchpad."));
    const min = (out * (10000n - a.slippageBps)) / 10000n;
    return finish(this, a, [await approveIfNeeded(c.contracts.labUsd, a.from, c.contracts.launchpad, a.quoteIn, fmtUsd(a.quoteIn)), step(`Buy with ${fmtUsd(a.quoteIn)}`, "LabLaunchpad", c.contracts.launchpad, "buy", [a.token, a.quoteIn, min, a.from], `About ${formatUnits(out, 18)} tokens; creator fee ${fmtUsd(fee)}.`)].filter(Boolean), { wallet: await walletFor(a.from, a.quoteIn) });
  } });

A("sell_token", { draft: 8459, kind: "tx", title: "Sell a launched token", summary: "Sells for tUSDG through the launchpad; 1% of the proceeds goes to the creator fee stream.", params: [p.from, P.token, p.amount("amount", "Tokens to sell (18 decimals)."), p.uint("slippageBps", "How far the price may move, in basis points.", { default: 300, max: 5000n })],
  async run(a) {
    const c = writable();
    await labToken(a.token);
    const amt = G.units(a.amount, 18, "amount");
    const pad = contract("LabLaunchpad", c.contracts.launchpad);
    const [net, fee] = await pad.quoteSell(a.token, amt);
    const min = (net * (10000n - a.slippageBps)) / 10000n;
    return finish(this, a, [await approveIfNeeded(a.token, a.from, c.contracts.launchpad, amt, `${a.amount} tokens`), step(`Sell ${a.amount} tokens`, "LabLaunchpad", c.contracts.launchpad, "sell", [a.token, amt, min, a.from], `About ${fmtUsd(net)}; creator fee ${fmtUsd(fee)}.`)].filter(Boolean));
  } });

A("claim_creator_fees", { draft: 8459, kind: "tx", title: "Claim creator fees", summary: "Anyone claims a token's creator fees; they always go to its fee recipient.", params: [p.from, P.token],
  async run(a) {
    const c = writable();
    const pad = contract("LabLaunchpad", c.contracts.launchpad);
    const [amt, to] = await Promise.all([pad.claimable(a.token, c.contracts.labUsd), pad.feeRecipient(a.token)]);
    if (amt === 0n) refuse("Nothing to claim yet: the stream earns 1% of each trade through the launchpad.");
    return finish(this, a, [step(`Claim ${fmtUsd(amt)}`, "LabLaunchpad", c.contracts.launchpad, "claim", [a.token, c.contracts.labUsd], `Pays ${to}, whoever sends it.`)]);
  } });

A("set_fee_recipient", { draft: 8459, kind: "tx", title: "Name a new fee recipient", summary: "Only the current recipient can name a new one (so a stream can be pledged).", params: [p.from, P.token, p.address("recipient", "The new recipient, e.g. a payee that repays lenders first.")],
  async run(a) {
    const c = writable();
    const cur = await contract("LabLaunchpad", c.contracts.launchpad).feeRecipient(a.token);
    if (cur !== a.from) refuse(`Only the current fee recipient (${cur}) can name a new one.`);
    return finish(this, a, [step(`Recipient → ${a.recipient}`, "LabLaunchpad", c.contracts.launchpad, "setFeeRecipient", [a.token, a.recipient], "No admin can change it back.")]);
  } });

A("launch_info", { draft: 8459, kind: "read", title: "Read a launch", summary: "A launched token's pool, creator fee stream, liquidity lock and declarations.", params: [P.token],
  async run(a) {
    const c = need();
    const pad = contract("LabLaunchpad", c.contracts.launchpad);
    const l = await pad.launchOf(a.token);
    if (l.pair === ZeroAddress) refuse("That token was not launched on the lab launchpad.");
    const pair = contract("LabPair", l.pair);
    const [res, rec, acc, cl, lock, decl] = await Promise.all([pair.getReserves(), pad.feeRecipient(a.token), pad.accruedTotal(a.token, c.contracts.labUsd), pad.claimable(a.token, c.contracts.labUsd), contract("LabLiquidityLocker", c.contracts.locker).getLiquidityLock(l.lockId), declarationView(l.launchId)]);
    const t = await now();
    return { token: a.token, creator: l.creator, pair: l.pair, reserves: { token: formatUnits(res[0], 18), tUSDG: formatUnits(res[1], 6) },
      fees: { recipient: rec, accrued: fmtUsd(acc), claimable: fmtUsd(cl) },
      lock: { lockId: s(l.lockId), amount: s(lock.amount), unlockAt: s(lock.unlockAt), beneficiary: lock.beneficiary, words: lock.amount === 0n ? "released" : lock.unlockAt === 2n ** 64n - 1n ? "permanent" : `unlocks ${rel(lock.unlockAt, t)}` },
      declaration: decl };
  } });

async function declarationView(id) {
  const d = contract("LabLaunchDeclarations", labConfig().contracts.declarations);
  const [dec, al, li, fe] = await Promise.all([d.getDeclaration(id), d.allocationsOf(id, 0, 20), d.liquidityOf(id, 0, 20), d.feeRecipientsOf(id, 0, 20)]);
  return { declarationId: id, kind: ["None", "Erc8376", "Venue"][Number(dec.kind)], token: dec.token, creator: dec.creator, venue: dec.venue, identityRegistry: dec.identityRegistry, agentId: s(dec.agentId), declaredAt: Number(dec.declaredAt),
    allocations: al.map((x) => ({ holder: x.holder, amount: s(x.amount), vestStart: Number(x.vestStart), vestEnd: Number(x.vestEnd) })),
    liquidity: li.map((x) => ({ liquidityLocks: x.liquidityLocks, lockId: s(x.lockId), lender: x.lender, asset: x.asset, financed: s(x.financed), dueAt: Number(x.dueAt) })),
    feeRecipients: fe.map((x) => ({ feeRights: x.feeRights, recipient: x.recipient })) };
}

A("lock_pool_tokens", { draft: 8463, kind: "tx", title: "Lock pool tokens", summary: "Locks pool tokens of a lab pair until a time; anyone can release them to the beneficiary after it.", params: [p.from, p.address("pair", "A lab pair (its pool token)."), p.amount("amount", "Pool tokens (18 decimals)."), p.uint("lockSeconds", "How long, at least 60.", { default: 600, min: 60n }), p.address("beneficiary", "Who gets them at release (default: from).", { optional: true })],
  async run(a) {
    const c = writable();
    if (!(await contract("LabLaunchpad", c.contracts.launchpad).isLabPair(a.pair))) refuse("That is not a pair the lab launchpad made.");
    const amt = G.units(a.amount, 18, "amount");
    const unlockAt = BigInt(await now()) + a.lockSeconds;
    return finish(this, a, [await approveIfNeeded(a.pair, a.from, c.contracts.locker, amt, `${a.amount} pool tokens`), step("Lock pool tokens", "LabLiquidityLocker", c.contracts.locker, "lockPoolTokens", [a.pair, amt, unlockAt, a.beneficiary || a.from], `Until ${unlockAt} (${rel(unlockAt)}).`)].filter(Boolean));
  } });

A("extend_lock", { draft: 8463, kind: "tx", title: "Extend a lock", summary: "The beneficiary moves a lock's unlock time later, or makes it permanent.", params: [p.from, P.lockId, p.uint("addSeconds", "Seconds to add to the current unlock time.", { default: 600 }), p.bool("permanent", "Lock it for good instead.", { default: false })],
  async run(a) {
    const c = writable();
    const l = await contract("LabLiquidityLocker", c.contracts.locker).getLiquidityLock(a.lockId).catch(() => refuse(`There is no lock ${a.lockId}.`));
    if (l.beneficiary !== a.from) refuse(`Only the lock's beneficiary (${l.beneficiary}) can extend it.`);
    const target = a.permanent ? 2n ** 64n - 1n : BigInt(l.unlockAt) + a.addSeconds;
    return finish(this, a, [step(a.permanent ? "Make the lock permanent" : `Extend to ${target}`, "LabLiquidityLocker", c.contracts.locker, "extendLiquidityLock", [a.lockId, target], a.permanent ? "It can never be released after this." : "")]);
  } });

A("release_lock", { draft: 8463, kind: "tx", title: "Release a lock", summary: "Anyone releases a lapsed lock; the liquidity goes to its beneficiary only.", params: [p.from, P.lockId],
  async run(a) {
    const c = writable();
    const l = await contract("LabLiquidityLocker", c.contracts.locker).getLiquidityLock(a.lockId).catch(() => refuse(`There is no lock ${a.lockId}.`));
    if (l.amount === 0n) refuse("This lock was already released.");
    if (l.unlockAt === 2n ** 64n - 1n) refuse("This lock is permanent.");
    const t = await now();
    if (t < Number(l.unlockAt)) refuse(`The liquidity is locked until ${l.unlockAt} (${rel(l.unlockAt, t)}).`);
    return finish(this, a, [step(`Release lock ${a.lockId}`, "LabLiquidityLocker", c.contracts.locker, "releaseLiquidityLock", [a.lockId], `Sends it to ${l.beneficiary}.`)]);
  } });

A("collect_lock_fees", { draft: 8463, kind: "tx", title: "Collect a locked position's fees", summary: "Anyone collects a locked position's fees for its fee recipient (pool-token locks keep fees inside).", params: [p.from, P.lockId],
  async run(a) { const c = writable(); return finish(this, a, [step(`Collect fees of lock ${a.lockId}`, "LabLiquidityLocker", c.contracts.locker, "collectLiquidityLockFees", [a.lockId], "Pays the lock's fee recipient; the liquidity stays.")]); } });

A("lock_position", { draft: 8463, kind: "tx", title: "Lock a range position", summary: "Locks a position of the lab's position manager: liquidity held, fees still collectable.", params: [p.from, p.uint("positionTokenId", "The position token id."), p.uint("lockSeconds", "How long, at least 60.", { default: 600, min: 60n }), p.address("beneficiary", "Who gets it at release (default: from).", { optional: true }), p.address("feeRecipient", "Who gets its fees (default: from).", { optional: true })],
  async run(a) {
    const c = writable();
    const unlockAt = BigInt(await now()) + a.lockSeconds;
    return finish(this, a, [
      step(`Approve the locker for position ${a.positionTokenId}`, "LabRangePositions", c.contracts.positions, "approve", [c.contracts.locker, a.positionTokenId], "Lets the locker take this one position."),
      step("Lock the position", "LabLiquidityLocker", c.contracts.locker, "lockPosition", [c.contracts.positions, a.positionTokenId, unlockAt, a.beneficiary || a.from, a.feeRecipient || a.from], `Until ${unlockAt}.`)]);
  } });

A("lock_info", { draft: 8463, kind: "read", title: "Read a lock", summary: "A lock as it is now, and its pool's locked figures.", params: [P.lockId],
  async run(a) {
    const c = need();
    const lk = contract("LabLiquidityLocker", c.contracts.locker);
    const l = await lk.getLiquidityLock(a.lockId).catch(() => refuse(`There is no lock ${a.lockId}.`));
    const [perm, timed, earliest] = await lk.lockedLiquidity(l.pool, l.poolId);
    const t = await now();
    return { lockId: s(a.lockId), pool: l.pool, poolId: l.poolId, position: l.position, positionId: s(l.positionId), amount: s(l.amount), unlockAt: s(l.unlockAt), beneficiary: l.beneficiary, feeRecipient: l.feeRecipient,
      words: l.amount === 0n ? "released" : l.unlockAt === 2n ** 64n - 1n ? "permanent" : t >= Number(l.unlockAt) ? "lapsed: anyone can release it" : `locked, unlocks ${rel(l.unlockAt, t)}`,
      pool_: { permanent: s(perm), timed: s(timed), earliestUnlock: s(earliest) } };
  } });

A("declare_venue_creator", { draft: 8462, kind: "tx", title: "Declare a launch as its own venue", summary: "Open a venue-scoped declaration for a token with you as creator and venue (no signature needed).", params: [p.from, P.token, p.uint("agentId", "Your ERC-8004 identity (optional).", { optional: true })],
  async run(a) {
    const c = writable();
    await labToken(a.token);
    let reg = ZeroAddress, id = 0n;
    if (a.agentId !== null) { if (!(await owns(a.agentId, a.from)).is) refuse(`You do not own agent ${a.agentId}.`); reg = c.contracts.identity; id = a.agentId; }
    return finish(this, a, [step("Declare the creator", "LabLaunchDeclarations", c.contracts.declarations, "declareVenueCreator", [a.token, a.from, reg, id, 0, "0x"], "You authorize by being the caller.")]);
  } });

A("declare_allocation", { draft: 8462, kind: "tx", title: "Declare an allocation", summary: "The venue declares supply allocated outside the sale and how it vests.", params: [p.from, p.b32("declarationId", "The declaration."), p.address("holder", "Who holds it."), p.amount("amount", "Tokens (18 decimals)."), p.uint("vestStart", "Vesting start (unix seconds, 0 = free at launch).", { default: 0 }), p.uint("vestEnd", "Vesting end.", { default: 0 })],
  async run(a) { const c = writable(); return finish(this, a, [step("Declare an allocation", "LabLaunchDeclarations", c.contracts.declarations, "declareAllocation", [a.declarationId, a.holder, G.units(a.amount, 18), a.vestStart, a.vestEnd], "Facts add up and are never withdrawn.")]); } });

A("declare_liquidity", { draft: 8462, kind: "tx", title: "Declare liquidity", summary: "The venue declares the lock that holds the launch's liquidity, and who financed it.", params: [p.from, p.b32("declarationId", "The declaration."), P.lockId, p.address("lender", "Who financed it (optional).", { optional: true }), p.usd("financed", "How much was financed.", { optional: true }), p.uint("dueAt", "When the financing is due (unix seconds).", { default: 0 })],
  async run(a) {
    const c = writable();
    const lender = a.lender || ZeroAddress;
    return finish(this, a, [step("Declare liquidity", "LabLaunchDeclarations", c.contracts.declarations, "declareLiquidity", [a.declarationId, c.contracts.locker, a.lockId, lender, lender === ZeroAddress ? ZeroAddress : c.contracts.labUsd, a.financed || 0n, lender === ZeroAddress ? 0n : a.dueAt], "Stored as given; the contract does not call them.")]);
  } });

A("declare_fee_recipient", { draft: 8462, kind: "tx", title: "Declare the fee recipient", summary: "The venue declares where the token's creator fees are accounted and who receives them.", params: [p.from, p.b32("declarationId", "The declaration."), p.address("recipient", "The recipient.")],
  async run(a) { const c = writable(); return finish(this, a, [step("Declare the fee recipient", "LabLaunchDeclarations", c.contracts.declarations, "declareFeeRecipient", [a.declarationId, c.contracts.launchpad, a.recipient], "")]); } });

A("declarations", { draft: 8462, kind: "read", title: "Read declarations", summary: "Every declaration of a token (or by a creator), with its facts.", params: [p.address("token", "A token.", { optional: true }), p.address("creator", "Or a creator.", { optional: true }), p.b32("declarationId", "Or one declaration.", { optional: true })],
  async run(a) {
    const c = need();
    const d = contract("LabLaunchDeclarations", c.contracts.declarations);
    let ids;
    if (a.declarationId) ids = [a.declarationId];
    else if (a.token) ids = await d.declarationIdsOf(a.token, 0, 20);
    else if (a.creator) ids = await d.declarationIdsBy(a.creator, 0, 20);
    else refuse("Give a token, a creator or a declarationId.");
    return { declarations: await Promise.all(ids.map((x) => declarationView(x))) };
  } });

// ── ERC-8465 credit-matched liquidity ──
const answerOf = (price) => { const t = String(price).trim(); if (!/^\d+(\.\d{1,8})?$/.test(t)) refuse("The price must be a decimal number of tUSDG per base token, at most 8 decimals."); const v = parseUnits(t, 8); if (v === 0n) refuse("The price must be above zero."); return v; };

A("create_market", { draft: 8465, kind: "tx", title: "Make a mock market", summary: "A base token of no value (1,000,000 to you), a price feed and a trading status you set, and a range pool of it against tUSDG.", params: [p.from, p.text("name", "Base token name.", { default: "Lab Stock" }), p.text("symbol", "Base token symbol.", { default: "LSTK" }), p.amount("price", "Its price in tUSDG.", { default: "0.01" })],
  async run(a) {
    const c = writable();
    const name = G.text(a.name, "name", { min: 2, max: 32 }), symbol = G.text(a.symbol, "symbol", { min: 2, max: 10, pattern: /^[A-Za-z0-9]+$/ });
    return finish(this, a, [step(`Make ${symbol} at ${a.price} tUSDG`, "LabFactory", c.contracts.factory, "createMarket", [name, symbol, answerOf(a.price)], "The feed has 8 decimals; you set its price and status.")]);
  } });

A("set_feed_price", { draft: 8465, kind: "tx", title: "Set your feed's price", summary: "Sets the price your mock feed reports (updated now).", params: [p.from, p.address("feed", "Your feed."), p.amount("price", "tUSDG per base token.")],
  async run(a) { writable(); await mustBe(a.feed, 6); return finish(this, a, [step(`Price ${a.price} tUSDG`, "LabPriceFeed", a.feed, "setAnswer", [answerOf(a.price)], "Only its maker can.")]); } });

A("set_trading_status", { draft: 8465, kind: "tx", title: "Set the trading status", summary: "Sets your mock status source: Trading, SessionBreak, Halted or Terminal (since now).", params: [p.from, p.address("statusSource", "Your status source."), p.text("status", "Trading, SessionBreak, Halted or Terminal.", { default: "Trading" })],
  async run(a) {
    writable();
    await mustBe(a.statusSource, 7);
    const v = ["Unknown", "Trading", "SessionBreak", "Halted", "Terminal"].indexOf(a.status);
    if (v < 1) refuse("The status must be Trading, SessionBreak, Halted or Terminal.");
    return finish(this, a, [step(`Status ${a.status}`, "LabTradingStatus", a.statusSource, "setStatus", [v], "")]);
  } });

A("create_cml", { draft: 8465, kind: "tx", title: "Make your escrow (lender)", summary: "Makes a credit-matched liquidity escrow with you as lender and its terms.", params: [p.from, p.uint("ltvBps", "Quote lent per base value, in basis points (under 10000).", { default: 5000, min: 1n, max: 9999n }), p.uint("unwindBps", "Unwind line: value below owed × this / 10000 (above 10000).", { default: 11000, min: 10001n, max: 60000n }), p.uint("gapBps", "Price gap tested at opening.", { default: 1000, max: 9999n }), p.uint("chargeBps", "The lender's charge on the quote lent.", { default: 100, max: 2000n }), p.uint("termSeconds", "Due time after opening (0 = none).", { default: 604800 }), p.uint("handoverDelay", "Seconds without a price before a hand-over (at least 1209600).", { default: 1209600, min: 1209600n }), p.uint("maxPriceAge", "Oldest price it uses, in seconds.", { default: 86400, min: 1n }), p.address("lenderFallback", "Where the lender's base goes at an unwind (default: from).", { optional: true })],
  async run(a) {
    const c = writable();
    const terms = [a.maxPriceAge, a.unwindBps, a.gapBps, a.ltvBps, a.chargeBps, a.termSeconds, a.handoverDelay];
    return finish(this, a, [step("Make an escrow", "LabFactory", c.contracts.factory, "createCml", [a.lenderFallback || ZeroAddress, terms], "You are its lender: fund it with send_test_dollars, then name a pool and its feed.")]);
  } });

A("cml_set_pool", { draft: 8465, kind: "tx", title: "Name a pool's feed (lender)", summary: "The lender names the price feed (and status source) for new positions in a pool.", params: [p.from, P.cml, p.address("pool", "A lab range pool against tUSDG."), p.address("feed", "Its price feed."), p.address("statusSource", "Its trading status (optional).", { optional: true })],
  async run(a) { writable(); await mustBe(a.cml, 4); return finish(this, a, [step("Name the pool's feed", "LabCreditMatchedLiquidity", a.cml, "setPool", [a.pool, a.feed, a.statusSource || ZeroAddress], "The feed must have a usable price now.")]); } });

A("cml_open", { draft: 8465, kind: "tx", title: "Open a position (holder)", summary: "Pairs your base tokens with quote the lender lends, in a full-range position the escrow holds.", params: [p.from, P.cml, p.address("pool", "The range pool."), p.amount("baseIn", "Base tokens (18 decimals)."), p.usd("quoteToBorrow", "tUSDG to borrow into the position, at most 5."), p.uint("agentId", "Your agent (optional).", { optional: true })],
  async run(a) {
    writable();
    await mustBe(a.cml, 4);
    G.capStep(a.quoteToBorrow, "This loan");
    const base = await contract("LabRangePool", a.pool).token0().catch(() => refuse("That is not a lab range pool."));
    await labToken(base);
    const amt = G.units(a.baseIn, 18, "baseIn");
    const lim = await contract("LabCreditMatchedLiquidity", a.cml).quoteLimit(a.pool, amt);
    if (a.quoteToBorrow > lim) refuse(`The escrow lends at most ${fmtUsd(lim)} against ${a.baseIn} base now (price from its feed, the lender's ratio, and what it holds).`);
    return finish(this, a, [await approveIfNeeded(base, a.from, a.cml, amt, `${a.baseIn} base tokens`), step("Open the position", "LabCreditMatchedLiquidity", a.cml, "open", [a.pool, amt, a.quoteToBorrow, FULL.lo, FULL.hi, a.agentId || 0n], "Base it does not take comes back to you.")].filter(Boolean));
  } });

A("cml_apply_fees", { draft: 8465, kind: "tx", title: "Apply fees", summary: "Anyone applies a position's quote fees: the lender first, up to what is owed, the rest to the holder.", params: [p.from, P.cml, P.positionId],
  async run(a) { writable(); await mustBe(a.cml, 4); return finish(this, a, [step(`Apply fees of position ${a.positionId}`, "LabCreditMatchedLiquidity", a.cml, "applyFees", [a.positionId], "Reads no price.")]); } });

A("cml_close", { draft: 8465, kind: "tx", title: "Close a position (holder)", summary: "The holder repays what it owes and takes its position token back.", params: [p.from, P.cml, P.positionId],
  async run(a) {
    const c = writable();
    await mustBe(a.cml, 4);
    const pos = await contract("LabCreditMatchedLiquidity", a.cml).position(a.positionId);
    if (Number(pos.status) !== 1) refuse(`Position ${a.positionId} is not open.`);
    if (pos.holder !== a.from) refuse("Only the position's holder can close it.");
    const steps = [];
    if (pos.owed > 0n) { G.capStep(pos.owed, "This repayment"); steps.push(await approveIfNeeded(c.contracts.labUsd, a.from, a.cml, pos.owed, fmtUsd(pos.owed))); }
    steps.push(step(`Close position ${a.positionId}`, "LabCreditMatchedLiquidity", a.cml, "close", [a.positionId], `Repays ${fmtUsd(pos.owed)}.`));
    return finish(this, a, steps.filter(Boolean), { wallet: await walletFor(a.from, pos.owed) });
  } });

A("cml_unwind", { draft: 8465, kind: "tx", title: "Unwind or hand over", summary: "Anyone unwinds a position under its line or due (at the feed's price), or hands it over when no price came for the delay.", params: [p.from, P.cml, P.positionId],
  async run(a) {
    writable();
    await mustBe(a.cml, 4);
    const e = contract("LabCreditMatchedLiquidity", a.cml);
    let words;
    try {
      const [v, o, u] = await e.health(a.positionId);
      if (!u) refuse(`Position ${a.positionId} is not unwindable: worth ${fmtUsd(v)} at the feed's price against ${fmtUsd(o)} owed, and not due.`);
      words = `Unwinds at the feed's price: worth ${fmtUsd(v)}, owed ${fmtUsd(o)}.`;
    } catch (err) {
      if (err instanceof G.Refusal) throw err;
      if (!(await e.handoverDue(a.positionId))) refuse("There is no usable price for this position, and a hand-over is not due yet.");
      words = "No usable price: hands the position over without one.";
    }
    return finish(this, a, [step(`Unwind position ${a.positionId}`, "LabCreditMatchedLiquidity", a.cml, "unwind", [a.positionId], words)]);
  } });

A("cml_withdraw", { draft: 8465, kind: "tx", title: "Take quote back (lender)", summary: "The lender takes back quote the escrow holds.", params: [p.from, P.cml, p.usd("amount", "How much."), p.address("to", "Where (default: from).", { optional: true })],
  async run(a) { writable(); await mustBe(a.cml, 4); return finish(this, a, [step(`Withdraw ${fmtUsd(a.amount)}`, "LabCreditMatchedLiquidity", a.cml, "withdraw", [a.to || a.from, a.amount], "Only the lender can.")]); } });

A("swap_range_pool", { draft: 8465, kind: "tx", title: "Trade in a range pool", summary: "Swaps tUSDG for base (or base for tUSDG) in a lab range pool; the positions earn 0.3%.", params: [p.from, p.address("pool", "The range pool."), p.amount("amountIn", "What you put in."), p.bool("baseIn", "true to sell base, false to buy it with tUSDG.", { default: false })],
  async run(a) {
    const c = writable();
    if ((await kindOf(a.pool)) !== 8) refuse("That is not a range pool the lab factory made.");
    const pool = contract("LabRangePool", a.pool);
    const tIn = a.baseIn ? await pool.token0() : c.contracts.labUsd;
    const amt = a.baseIn ? G.units(a.amountIn, 18) : G.usd(a.amountIn, "amountIn");
    if (!a.baseIn) G.capStep(amt, "This trade");
    return finish(this, a, [await approveIfNeeded(tIn, a.from, a.pool, amt, a.baseIn ? `${a.amountIn} base` : fmtUsd(amt)), step("Swap", "LabRangePool", a.pool, "swap", [a.baseIn, amt, 1n, a.from], "Minimum out: anything above zero (test tokens).")].filter(Boolean));
  } });

A("cml_info", { draft: 8465, kind: "read", title: "Read an escrow", summary: "An escrow's lender, terms and quote; a position with its health; the quote limit for some base.", params: [P.cml, p.uint("positionId", "A position.", { optional: true }), p.address("pool", "A pool for the quote limit.", { optional: true }), p.amount("baseIn", "Base tokens for the quote limit.", { optional: true })],
  async run(a) {
    const c = need();
    await mustBe(a.cml, 4);
    const e = contract("LabCreditMatchedLiquidity", a.cml);
    const [lender, fb, t, bal, n] = await Promise.all([e.lender(), e.lenderFallback(), e.terms(), contract("ERC20", c.contracts.labUsd).balanceOf(a.cml), e.positionCount()]);
    const out = { cml: a.cml, lender, lenderFallback: fb, holds: fmtUsd(bal), positions: s(n), terms: { maxPriceAge: Number(t[0]), unwindBps: Number(t[1]), gapBps: Number(t[2]), ltvBps: Number(t[3]), chargeBps: Number(t[4]), termSeconds: Number(t[5]), handoverDelay: Number(t[6]) } };
    if (a.pool && a.baseIn) out.quoteLimit = fmtUsd(await e.quoteLimit(a.pool, G.units(a.baseIn, 18)));
    if (a.positionId !== null) {
      const p0 = await e.position(a.positionId);
      out.position = { holder: p0.holder, agentId: s(p0.agentId), pool: p0.pool, tokenId: s(p0.tokenId), priceFeed: p0.priceFeed, statusSource: p0.statusSource, openedAt: Number(p0.openedAt), dueAt: Number(p0.dueAt), baseIn: formatUnits(p0.baseIn, 18), quoteLent: fmtUsd(p0.quoteLent), owed: fmtUsd(p0.owed), status: ["None", "Open", "Closed", "Unwound", "HandedOver"][Number(p0.status)] };
      if (Number(p0.status) === 1) {
        try { const [v, o, u] = await e.health(a.positionId); out.health = { valueInQuote: fmtUsd(v), owed: fmtUsd(o), unwindable: u }; } catch { out.health = { usablePrice: false, handoverDue: await e.handoverDue(a.positionId) }; }
      }
    }
    return out;
  } });

A("market_info", { draft: 8465, kind: "read", title: "Read a range pool", summary: "A lab range pool's tokens, reserves and own price (which the escrow never uses for value).", params: [p.address("pool", "The range pool.")],
  async run(a) {
    need();
    const pool = contract("LabRangePool", a.pool);
    const [t0, r0, r1, liq, price] = await Promise.all([pool.token0(), pool.reserve0(), pool.reserve1(), pool.liquidity(), pool.poolPrice()]).catch(() => refuse("That is not a lab range pool."));
    return { pool: a.pool, base: t0, reserves: { base: formatUnits(r0, 18), tUSDG: formatUnits(r1, 6) }, liquidity: s(liq), poolPrice: `${formatUnits(price, 6)} tUSDG per base` };
  } });

// ── ERC-8458 income statements ──
A("set_income_writer", { draft: 8458, kind: "tx", title: "Name your income writer", summary: "The agent's owner names, in its ERC-8004 metadata, the writer whose statements readers read first.", params: [p.from, P.agentId, P.writer],
  async run(a) {
    const c = writable();
    const o = await owns(a.agentId, a.from);
    if (!o.is) refuse(`Only agent ${a.agentId}'s owner can name its writer.`);
    if (a.writer === o.owner) refuse("The writer cannot be the agent's owner: the registry refuses an owner's feedback.");
    return finish(this, a, [step(`Name ${a.writer} as income writer`, "LabIdentityRegistry", c.contracts.identity, "setMetadata", [a.agentId, "incomeWriter", coder.encode(["address"], [a.writer])], "Key incomeWriter = abi.encode(writer).")]);
  } });

A("income_statement", { draft: 8458, kind: "tx", title: "Post an income statement (writer)", summary: "Builds the next statement of your chain about an agent from the test dollar's logs (every payment to its agent wallet, one leaf each) and prepares the giveFeedback that posts it.", params: [p.from, P.agentId, p.uint("toBlock", "Last block to cover (default: latest).", { optional: true })],
  async run(a) {
    const c = writable();
    const st = await ST.buildIncomeStatement({ agentId: a.agentId, writer: a.from, toBlock: a.toBlock });
    const k = st.call;
    return finish(this, a, [step(`Post statement ${st.seq}`, "LabReputationRegistry", c.contracts.reputation, "giveFeedback", [k.agentId, k.value, k.valueDecimals, k.tag1, k.tag2, k.endpoint, k.feedbackURI, k.feedbackHash], `${st.file.income.received.count} payment(s), ${fmtUsd(st.file.income.received.amount)} in the window; income to date ${fmtUsd(st.file.value)}.`)],
      { statement: { file: st.file, bytes: st.size, feedbackHash: st.hash, root: st.root, leaves: st.leaves } });
  } });

A("income_statements", { draft: 8458, kind: "read", title: "Check an agent's income", summary: "Walks a writer's income statements about an agent (the named writer by default) and rebuilds every leaf from the token's logs.", params: [P.agentId, p.address("writer", "The writer (default: the agent's named writer).", { optional: true }), p.bool("rebuild", "Full rebuild (default) or a light check.", { default: true })],
  async run(a) {
    const c = need();
    let writer = a.writer;
    if (!writer) {
      const v = await contract("LabIdentityRegistry", c.contracts.identity).getMetadata(a.agentId, "incomeWriter").catch(() => "0x");
      if (v.length !== 66 || !/^0x0{24}/.test(v)) refuse("The agent names no income writer: give one.");
      writer = getAddress("0x" + v.slice(26));
    }
    const r = await ST.readIncomeChain({ agentId: a.agentId, writer, rebuild: a.rebuild });
    return { ...r, statements: r.statements.map((x) => ({ seq: x.file.income.seq, index: x.index, block: x.block, tx: x.tx, value: x.file.value, received: x.file.income.received, window: x.file.income.window, checks: x.checks, rebuilt: x.rebuilt })) };
  } });

A("prove_payment", { draft: 8458, kind: "read", title: "Prove one payment", summary: "The Merkle proof that a transfer is in a statement, checked by the on-chain verifier, with the call that emits PaymentProven.", params: [P.agentId, P.writer, p.b32("txHash", "The payment's transaction."), p.uint("logIndex", "Its log index (optional).", { optional: true }), p.uint("seq", "Which statement (default: latest).", { optional: true })],
  async run(a) {
    const c = need();
    const pr = await ST.incomeProof({ agentId: a.agentId, writer: a.writer, seq: a.seq, tx: a.txHash, log: a.logIndex === null ? null : Number(a.logIndex) });
    const pay = pr.payment;
    const tuple = [pay.chainId, pay.asset, pay.agentId, pay.owner, pay.payer, pay.payTo, pay.amount, pay.paidAt, pay.txHash, pay.logIndex];
    const onChain = await contract("LabIncomeVerifier", c.contracts.incomeVerifier).check(pr.root, pr.proof, tuple);
    return { ...pr, onChain, unsigned: { to: c.contracts.incomeVerifier, data: iface("LabIncomeVerifier").encodeFunctionData("verifyPayment", [pr.root, pr.proof, tuple]), value: "0", note: "Optional: sending it emits PaymentProven." } };
  } });

// ── ERC-8466 credit history ──
A("credit_statement", { draft: 8466, kind: "tx", title: "Post a credit statement (writer)", summary: "Builds the next credit statement of your chain about an agent from a lab line's Borrowed/Repaid/Defaulted logs and prepares the giveFeedback that posts it.", params: [p.from, P.line, P.agentId, p.uint("toBlock", "Last block to cover (default: latest).", { optional: true })],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    const st = await ST.buildCreditStatement({ line: a.line, agentId: a.agentId, writer: a.from, toBlock: a.toBlock });
    const k = st.call, cr = st.file.credit;
    return finish(this, a, [step(`Post credit statement ${st.seq}`, "LabReputationRegistry", c.contracts.reputation, "giveFeedback", [k.agentId, k.value, k.valueDecimals, k.tag1, k.tag2, k.endpoint, k.feedbackURI, k.feedbackHash], `${cr.leaves} loan(s) closed in the window: ${cr.closed.onTime.count} on time, ${cr.closed.late.count} late, ${cr.closed.defaulted.count} defaulted.`)],
      { statement: { file: st.file, bytes: st.size, feedbackHash: st.hash, root: st.root } });
  } });

A("credit_default_entry", { draft: 8466, kind: "tx", title: "Post a default entry (writer)", summary: "Prepares the credit.defaulted entry for a loan that defaulted at a lab line (due within 24 hours of the default).", params: [p.from, P.line, P.agentId, P.loanId],
  async run(a) {
    const c = writable();
    await mustBe(a.line, 1);
    const st = await ST.buildCreditDefault({ line: a.line, agentId: a.agentId, writer: a.from, loanId: a.loanId });
    const k = st.call;
    return finish(this, a, [step(`Post default of loan ${a.loanId}`, "LabReputationRegistry", c.contracts.reputation, "giveFeedback", [k.agentId, k.value, k.valueDecimals, k.tag1, k.tag2, k.endpoint, k.feedbackURI, k.feedbackHash], "")], { statement: { file: st.file, bytes: st.size, feedbackHash: st.hash } });
  } });

A("credit_history", { draft: 8466, kind: "read", title: "Check an agent's credit history", summary: "Walks a writer's credit statements about an agent, rebuilds them from the line's logs, and scans past the last window for defaults with no entry.", params: [P.agentId, P.writer, p.bool("rebuild", "Full rebuild (default) or a light check.", { default: true })],
  async run(a) {
    need();
    const r = await ST.readCreditChain({ agentId: a.agentId, writer: a.writer, rebuild: a.rebuild });
    return { ...r, statements: r.statements.map((x) => ({ seq: x.file.credit.seq, index: x.index, block: x.block, tx: x.tx, value: x.file.value, closed: x.file.credit.closed, window: x.file.credit.window, checks: x.checks, rebuilt: x.rebuilt })) };
  } });

A("prove_loan", { draft: 8466, kind: "read", title: "Prove one loan", summary: "The Merkle proof that a closed loan is in a credit statement, checked by the lab's leaf verifier.", params: [P.agentId, P.writer, P.loanId, p.uint("seq", "Which statement (default: latest).", { optional: true })],
  async run(a) {
    const c = need();
    const pr = await ST.creditProof({ agentId: a.agentId, writer: a.writer, seq: a.seq, loanId: a.loanId });
    const l = pr.leaf;
    const onChain = await contract("LabCreditLeafVerifier", c.contracts.creditLeafVerifier).verifyLoan(pr.root, pr.proof, [l.chainId, l.source, l.agentId, l.loanId, l.amount, l.dueAt, l.closedAt, l.outcome, l.txHash, l.logIndex]);
    return { ...pr, onChain };
  } });

// ── interface ids (ERC-165), computed the Solidity way: XOR of the selectors declared in each interface ──
function ifaceId(sigs) {
  let x = 0n;
  for (const sg of sigs) x ^= BigInt(keccak256(Buffer.from(sg)).slice(0, 10));
  return "0x" + x.toString(16).padStart(8, "0");
}
export const INTERFACE_IDS = {
  "ERC-8460 IAgentCreditLine": ifaceId(["identityRegistry()", "asset()", "isController(uint256,address)", "availableCredit(uint256)", "quote(uint256,uint256,uint64)", "borrow(uint256,uint256,uint64,address,uint256)", "amountDue(uint256)", "repay(uint256,uint256)", "markDefault(uint256)", "loanInfo(uint256)"]),
  "ERC-8467 IBackedCreditLine": ifaceId(["backerOf(uint256)", "backedLine(uint256)", "backerOfLoan(uint256)", "consentNonce(uint256)", "lossInfo(uint256)", "dueToBacker(address)", "payLoss(uint256,uint256)", "recover(uint256,uint256)", "payBacker(address)", "setBacker(uint256,address,uint256,uint256,bytes)", "removeBacker(uint256)", "revokeConsents(uint256)"]),
  "ERC-8467 ICreditBacker": ifaceId(["canBorrow(address,uint256,uint256,uint64,uint256,address,address,address)", "onBorrow(address,uint256,uint256)", "onDefault(address,uint256,uint256,uint256,uint256)", "onRelease(address,uint256,uint256,uint8)"]),
  "ERC-8461 IAgentDefaultRegistry": ifaceId(["identityRegistry()", "voidWindow()", "primaryOf(address)", "setPrimary(address)", "acceptPrimary(address)", "dropReporter(address)", "recordDefault(uint256,address,address,uint256,bytes32)", "recordCure(uint256,uint256)", "voidRecord(uint256)", "getRecord(uint256)", "agentDefaults(uint256,address[])", "ownerDefaults(address,address[])", "recordsOfAgent(uint256,uint256,uint256)", "recordsOfOwner(address,uint256,uint256)"]),
  "ERC-8459 ICreatorFeeRights": ifaceId(["feeRecipient(address)", "accruedTotal(address,address)", "claimable(address,address)", "claim(address,address)", "setFeeRecipient(address,address)"]),
  "ERC-8463 ILiquidityLocks": ifaceId(["getLiquidityLock(uint256)", "liquidityLocksOfPool(address,bytes32,uint256,uint256)", "lockedLiquidity(address,bytes32)", "extendLiquidityLock(uint256,uint64)", "releaseLiquidityLock(uint256)", "collectLiquidityLockFees(uint256)"]),
  "ERC-8462 ILaunchDeclarations": ifaceId(["launchDirectory()", "declareListedCreator(bytes32,address,uint256,uint256,bytes)", "declareVenueCreator(address,address,address,uint256,uint256,bytes)", "venueNonce(address,address,address)", "declareAllocation(bytes32,address,uint256,uint64,uint64)", "declareLiquidity(bytes32,address,uint256,address,address,uint256,uint64)", "declareFeeRecipient(bytes32,address,address)", "getDeclaration(bytes32)", "allocationsOf(bytes32,uint256,uint256)", "liquidityOf(bytes32,uint256,uint256)", "feeRecipientsOf(bytes32,uint256,uint256)", "declarationIdsOf(address,uint256,uint256)", "declarationIdsBy(address,uint256,uint256)"]),
  "ERC-8464 IRepayFirstPayee": ifaceId(["identityRegistry()", "agentId()", "beneficiary()", "creditors()", "maxShareBps(address)", "reserved(address,address)", "addCreditor(address,uint16)", "removeCreditor(address)", "setBeneficiary(address)", "sweep(address)"]),
  "ERC-8465 ICreditMatchedLiquidity": ifaceId(["quoteToken()", "identityRegistry()", "lenderFallback()", "oracleOf(address)", "quoteLimit(address,uint256)", "open(address,uint256,uint256,int24,int24,uint256)", "position(uint256)", "health(uint256)", "applyFees(uint256)", "close(uint256)", "unwind(uint256)"]),
  "ERC-8458 IIncomeStatementVerifier": ifaceId(["leafHash((uint256,address,uint256,address,address,address,uint256,uint64,bytes32,uint32))", "verifyPayment(bytes32,bytes32[],(uint256,address,uint256,address,address,address,uint256,uint64,bytes32,uint32))"]),
};

// ───────────────────────── running ─────────────────────────
export const byName = new Map(ACTIONS.map((a) => [a.name, a]));

/** Runs one action with raw arguments; throws Refusal with words when the lab refuses. */
export async function runAction(name, raw = {}) {
  const a = byName.get(name);
  if (!a) refuse(`There is no lab action named "${name}". GET /lab/api/actions lists them.`);
  const args = parseArgs(a, raw || {});
  if (a.kind !== "read" && args.from) {
    const c = labConfig();
    if (raw.chainId !== undefined) refuse("Do not pass chainId: the lab prepares transactions for its own chain only.");
    if (c.chainId === 4663) refuse("The lab never prepares a mainnet transaction.");
  }
  return a.run(args);
}

export function describe(a) {
  return { name: a.name, draft: a.draft, kind: a.kind, title: a.title, summary: a.summary, params: a.params.map((x) => ({ name: x.name, kind: x.kind, required: Boolean(x.required), default: x.default !== undefined ? String(x.default) : undefined, description: x.description })) };
}
