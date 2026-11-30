// Statement files for two drafts that live in the ERC-8004 reputation registry:
//   ERC-8458 income statements (tag1 "revenues", tag2 "x402.statement"): incoming transfers to the agent wallet;
//   ERC-8466 credit statements (tag1 "credit.statement" / "credit.defaulted"): loans closed at a lender's contract.
// Files are canonical JSON (RFC 8785 subset: integers, strings, null, objects, arrays), carried in the entry as a
// base64 data URI, hashed with keccak256. Trees are binary Merkle trees over leaf hashes, pairs hashed sorted, an odd
// last node carried up, the empty root zero. Builders read only the chain; checkers rebuild from the chain.
import { AbiCoder, keccak256, getAddress, toUtf8Bytes, toUtf8String, concat, id as topicOf, zeroPadValue, toBeHex, ZeroHash } from "ethers";
import { labConfig } from "./config.mjs";
import { contract, iface, logs, blockTime, headBlock } from "./chain.mjs";
import { refuse } from "./guards.mjs";

const coder = AbiCoder.defaultAbiCoder();
export const URI_PREFIX = "data:application/json;base64,";
export const MAX_FILE = 8192;

// ── canonical JSON ──
export function canonical(v) {
  if (v === null) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error("only non-negative safe integers are allowed in a statement file");
    return String(v);
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  throw new Error("unsupported value in a statement file");
}
export function encodeFile(obj) {
  const text = canonical(obj);
  const bytes = toUtf8Bytes(text);
  if (bytes.length > MAX_FILE) throw new Error(`the file is ${bytes.length} bytes, above the 8,192 bytes a statement may take`);
  return { text, uri: URI_PREFIX + Buffer.from(bytes).toString("base64"), hash: keccak256(bytes), size: bytes.length };
}
/** Reader side: the URI must be exactly the prefix and canonical base64 of canonical JSON. */
export function decodeEntry(uri, hash) {
  if (typeof uri !== "string" || !uri.startsWith(URI_PREFIX)) return { ok: false, why: "the feedback URI is not a base64 JSON data URI" };
  const b64 = uri.slice(URI_PREFIX.length);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return { ok: false, why: "the base64 is not canonical" };
  const buf = Buffer.from(b64, "base64");
  if (buf.toString("base64") !== b64) return { ok: false, why: "the base64 is not canonical" };
  if (keccak256(buf) !== String(hash).toLowerCase()) return { ok: false, why: "the feedback hash does not match the file" };
  let text, obj;
  try { text = toUtf8String(buf); obj = JSON.parse(text); } catch { return { ok: false, why: "the file is not UTF-8 JSON" }; }
  try { if (canonical(obj) !== text) return { ok: false, why: "the file is not in canonical form" }; } catch (e) { return { ok: false, why: e.message }; }
  if (buf.length > MAX_FILE) return { ok: false, why: "the file is above 8,192 bytes" };
  return { ok: true, file: obj, size: buf.length };
}

// ── trees ──
const pair = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
export function merkleRoot(leaves) {
  if (!leaves.length) return ZeroHash;
  let level = leaves.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? pair(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}
export function merkleProof(leaves, index) {
  const proof = [];
  let level = leaves.slice(), i = index;
  while (level.length > 1) {
    const sib = i ^ 1;
    if (sib < level.length) proof.push(level[sib]);
    const next = [];
    for (let j = 0; j < level.length; j += 2) next.push(j + 1 < level.length ? pair(level[j], level[j + 1]) : level[j]);
    level = next;
    i = Math.floor(i / 2);
  }
  return proof;
}
export function verifyProof(root, leaf, proof) {
  let h = leaf;
  for (const p of proof) h = pair(h, p);
  return h === root;
}
const dbl = (enc) => keccak256(keccak256(enc));
export function incomeLeafHash(p) {
  return dbl(coder.encode(["uint256", "address", "uint256", "address", "address", "address", "uint256", "uint64", "bytes32", "uint32"],
    [p.chainId, p.asset, p.agentId, p.owner, p.payer, p.payTo, p.amount, p.paidAt, p.tx, p.log]));
}
export function creditLeafHash(l) {
  return dbl(coder.encode(["uint256", "address", "uint256", "uint256", "uint256", "uint64", "uint64", "uint8", "bytes32", "uint32"],
    [l.chainId, l.source, l.agentId, l.loan, l.amount, l.dueAt, l.closedAt, l.outcome, l.tx, l.log]));
}

const caip10 = (chainId, a) => `eip155:${chainId}:${getAddress(a)}`;
const caip19 = (chainId, a) => `eip155:${chainId}/erc20:${getAddress(a)}`;
const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const pos = (l) => [l.blockNumber, l.index];
const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
const topicAddr = (a) => zeroPadValue(getAddress(a), 32);
const topicUint = (n) => toBeHex(BigInt(n), 32);

// ── reading entries of one writer about one agent ──
export async function entriesOf(agentId, writer) {
  const c = labConfig();
  const rep = iface("LabReputationRegistry");
  const topic = rep.getEvent("NewFeedback").topicHash;
  const head = await headBlock();
  const raw = await logs({ address: c.contracts.reputation, topics: [topic, topicUint(agentId), topicAddr(writer)], fromBlock: c.fromBlock, toBlock: head });
  const list = raw.map((l) => {
    const ev = rep.parseLog(l);
    return { index: Number(ev.args.feedbackIndex), value: ev.args.value, valueDecimals: Number(ev.args.valueDecimals), tag1: ev.args.tag1, tag2: ev.args.tag2,
      uri: ev.args.feedbackURI, hash: ev.args.feedbackHash, block: l.blockNumber, tx: l.transactionHash };
  });
  const last = Number(await contract("LabReputationRegistry", c.contracts.reputation).getLastIndex(agentId, writer));
  return { list, last, head };
}

async function changeLogs(agentId, fromBlock, toBlock) {
  const c = labConfig();
  const idr = iface("LabIdentityRegistry");
  const tTransfer = idr.getEvent("Transfer").topicHash;
  const tMeta = idr.getEvent("MetadataSet").topicHash;
  const a = await logs({ address: c.contracts.identity, topics: [tTransfer, null, null, topicUint(agentId)], fromBlock, toBlock });
  const b = await logs({ address: c.contracts.identity, topics: [tMeta, topicUint(agentId), topicOf("agentWallet")], fromBlock, toBlock });
  return [...a, ...b].sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
}

/** Seq 1 starts where the agent exists: its mint block when the mint is that block's first log, else the next block. */
async function firstSince(agentId) {
  const c = labConfig();
  const t = iface("LabIdentityRegistry").getEvent("Transfer").topicHash;
  const head = await headBlock();
  const l = await logs({ address: c.contracts.identity, topics: [t, ZeroHash, null, topicUint(agentId)], fromBlock: c.fromBlock, toBlock: head });
  if (!l.length) refuse(`Agent ${agentId} was not registered in the lab's identity registry.`);
  return l[0].index === 0 ? l[0].blockNumber : l[0].blockNumber + 1;
}

// ═══════════════════════════ ERC-8458 income statements ═══════════════════════════

/** An income window from `fromBlock` to `toBlock` per the draft: it starts at log 0 of `fromBlock`, or at the agent's
 *  last change log there when log 0 is one (or when `atChange`, right after a window cut at a change log), and it ends
 *  just before the next change log, or at the end of `toBlock`. Owner and wallet are read at the end of `fromBlock`
 *  when it starts at a change log, else at the end of the block before. */
export async function incomeWindow(agentId, fromBlock, toBlock, atChange = false) {
  const ch = await changeLogs(agentId, fromBlock, toBlock);
  const inFrom = ch.filter((l) => l.blockNumber === fromBlock);
  const startsAtChange = atChange || (inFrom.length > 0 && inFrom[0].index === 0);
  if (startsAtChange && !inFrom.length) refuse("The previous window ended at a change of the agent that is not in the next block.");
  const start = startsAtChange ? pos(inFrom[inFrom.length - 1]) : [fromBlock, 0];
  const next = ch.find((l) => before(start, pos(l)));
  let end = [toBlock, null];
  if (next) end = next.index === 0 ? [next.blockNumber - 1, null] : [next.blockNumber, next.index - 1];
  return { start, end, stateBlock: startsAtChange ? fromBlock : fromBlock - 1, startsAtChange };
}

async function stateAt(agentId, block) {
  const c = labConfig();
  const idr = contract("LabIdentityRegistry", c.contracts.identity);
  const owner = getAddress(await idr.ownerOf(agentId, { blockTag: block }));
  const w = await idr.getAgentWallet(agentId, { blockTag: block });
  return { owner, payTo: /^0x0{40}$/i.test(w) ? null : getAddress(w) };
}

async function incomeLeaves(agentId, w, owner, payTo) {
  if (!payTo) return [];
  const c = labConfig();
  const t = iface("ERC20").getEvent("Transfer").topicHash;
  const raw = await logs({ address: c.contracts.labUsd, topics: [t, null, topicAddr(payTo)], fromBlock: w.start[0], toBlock: w.end[0] });
  const leaves = [];
  for (const l of raw) {
    const p = pos(l);
    if (before(p, w.start)) continue;
    if (w.end[1] !== null && l.blockNumber === w.end[0] && l.index > w.end[1]) continue;
    if (l.topics.length !== 3) continue;
    const from = getAddress("0x" + l.topics[1].slice(26));
    const amount = BigInt(l.data);
    if (amount === 0n || /^0x0{40}$/i.test(from) || from === payTo || from === owner) continue;
    leaves.push({ payer: from, amount: amount.toString(), paidAt: await blockTime(l.blockNumber), block: l.blockNumber, tx: l.transactionHash, log: l.index });
  }
  return leaves;
}

const incomeHashes = (leaves, base) => leaves.map((x) => incomeLeafHash({ ...base, payer: x.payer, amount: x.amount, paidAt: x.paidAt, tx: x.tx, log: x.log }));

/** The next statement of `writer`'s chain about `agentId`, as a file and the giveFeedback call that posts it. */
export async function buildIncomeStatement({ agentId, writer, toBlock }) {
  const c = labConfig();
  const idr = contract("LabIdentityRegistry", c.contracts.identity);
  const ownerNow = getAddress(await idr.ownerOf(agentId).catch(() => refuse(`Agent ${agentId} does not exist in the lab registry.`)));
  if (ownerNow === getAddress(writer)) refuse("The writer cannot be the agent's owner: the reputation registry refuses an owner's feedback. Post from another wallet.");
  const head = await headBlock();
  const to = Math.min(Number(toBlock ?? head), head);
  const prev = (await readIncomeChain({ agentId, writer, rebuild: false })).statements.at(-1);
  let fromBlock, since, seq = 1, prevHash = null, prevValue = 0n, atChange = false;
  if (prev) {
    const pw = prev.file.income.window;
    seq = prev.file.income.seq + 1;
    prevHash = prev.hash;
    prevValue = BigInt(prev.file.value);
    since = prev.file.income.since;
    atChange = pw.toLog !== null;
    fromBlock = atChange ? pw.toBlock : pw.toBlock + 1;
  } else {
    since = await firstSince(agentId);
    fromBlock = since;
  }
  if (fromBlock > to) refuse("No new block to cover yet: the last statement already runs to the latest block. Wait for a block.");
  const w = await incomeWindow(agentId, fromBlock, to, atChange);
  const { owner, payTo } = await stateAt(agentId, w.stateBlock);
  const leaves = await incomeLeaves(agentId, w, owner, payTo);
  const base = { chainId: c.chainId, asset: c.contracts.labUsd, agentId, owner, payTo: payTo || "0x0000000000000000000000000000000000000000" };
  const root = merkleRoot(incomeHashes(leaves, base));
  const received = leaves.reduce((s, x) => s + BigInt(x.amount), 0n);
  const value = prevValue + received;
  const file = {
    agentRegistry: caip10(c.chainId, c.contracts.identity), agentId: String(agentId), clientAddress: caip10(c.chainId, writer), createdAt: isoNow(),
    value: value.toString(), valueDecimals: 6, tag1: "revenues", tag2: "x402.statement",
    income: {
      v: "erc8004-income/v1", asset: caip19(c.chainId, c.contracts.labUsd), decimals: 6, since, seq, prev: prevHash,
      window: { fromBlock: w.start[0], fromLog: w.start[1], toBlock: w.end[0], toLog: w.end[1], toTime: await blockTime(w.end[0]) },
      owner, payTo, received: { count: leaves.length, amount: received.toString() }, payers: new Set(leaves.map((x) => x.payer)).size,
      root, anchors: leaves.slice(-5).map(({ payer, amount, paidAt, block, tx, log }) => ({ payer, amount, paidAt, block, tx, log })),
    },
  };
  const enc = encodeFile(file);
  return { file, leaves, root, seq, ...enc, call: { agentId: String(agentId), value: value.toString(), valueDecimals: 6, tag1: "revenues", tag2: "x402.statement", endpoint: "", feedbackURI: enc.uri, feedbackHash: enc.hash } };
}

/** Walks a writer's income chain about an agent: entry bytes, chain links, windows, and (rebuild) every leaf. */
export async function readIncomeChain({ agentId, writer, rebuild = true }) {
  const c = labConfig();
  const { list, last, head } = await entriesOf(agentId, writer);
  const fails = [], statements = [];
  const indices = list.map((e) => e.index).sort((a, b) => a - b);
  if (indices.length !== last || indices.some((v, i) => v !== i + 1)) fails.push(`entries 1 to ${last} are not all present`);
  let prev = null;
  for (const e of list.filter((x) => x.tag1 === "revenues" && x.tag2 === "x402.statement")) {
    const d = decodeEntry(e.uri, e.hash);
    if (!d.ok) { fails.push(`entry ${e.index}: ${d.why}`); continue; }
    const f = d.file, inc = f.income || {};
    const checks = [];
    if (f.agentRegistry !== caip10(c.chainId, c.contracts.identity)) checks.push("agentRegistry differs from the registry read");
    if (f.agentId !== String(agentId)) checks.push("agentId differs from the entry");
    if (f.clientAddress !== caip10(c.chainId, writer)) checks.push("clientAddress differs from the writer");
    if (f.value !== e.value.toString() || f.valueDecimals !== e.valueDecimals) checks.push("value differs from the entry");
    if (inc.v !== "erc8004-income/v1") checks.push("unknown version");
    if (inc.asset !== caip19(c.chainId, c.contracts.labUsd) || inc.decimals !== 6) checks.push("asset or decimals differ");
    if (!prev && (inc.seq !== 1 || inc.prev !== null)) checks.push("the first statement is not seq 1 with no prev");
    if (prev) {
      const pi = prev.file.income;
      if (inc.seq !== pi.seq + 1) checks.push("seq does not follow the previous one");
      if (inc.prev !== prev.hash) checks.push("prev is not the previous statement's hash");
      if (inc.since !== pi.since) checks.push("since changed");
      if (BigInt(f.value) !== BigInt(prev.file.value) + BigInt(inc.received?.amount ?? 0)) checks.push("value is not the previous value plus what was received");
      const wantBlock = pi.window.toLog === null ? pi.window.toBlock + 1 : pi.window.toBlock;
      if (inc.window.fromBlock !== wantBlock) checks.push("the window does not start right after the previous one");
    } else if (BigInt(f.value) !== BigInt(inc.received?.amount ?? 0)) checks.push("value of seq 1 is not what it received");
    if (inc.window.toBlock >= e.block) checks.push("the window does not end before the block the entry was posted in");
    else if (inc.window.toTime !== await blockTime(inc.window.toBlock)) checks.push("toTime is not the time of toBlock");
    if ((inc.received?.count === 0) !== (inc.root === ZeroHash)) checks.push("root must be zero exactly when nothing was received");
    if (rebuild && checks.length === 0) {
      const atChange = Boolean(prev && prev.file.income.window.toLog !== null);
      const ww = await incomeWindow(agentId, inc.window.fromBlock, inc.window.toBlock, atChange);
      if (ww.start[1] !== inc.window.fromLog || ww.end[0] !== inc.window.toBlock || ww.end[1] !== inc.window.toLog) checks.push("the window does not start and end where the agent's change logs put it");
      const w = { start: [inc.window.fromBlock, inc.window.fromLog], end: [inc.window.toBlock, inc.window.toLog] };
      const leaves = await incomeLeaves(agentId, w, inc.owner, inc.payTo);
      const base = { chainId: c.chainId, asset: c.contracts.labUsd, agentId, owner: inc.owner, payTo: inc.payTo || "0x0000000000000000000000000000000000000000" };
      const root = merkleRoot(incomeHashes(leaves, base));
      const amount = leaves.reduce((s, x) => s + BigInt(x.amount), 0n);
      if (root !== inc.root) checks.push("the root does not match the transfers rebuilt from the token's logs");
      if (leaves.length !== inc.received.count || amount.toString() !== inc.received.amount) checks.push("the received totals do not match the rebuild");
      if (new Set(leaves.map((x) => x.payer)).size !== inc.payers) checks.push("the payer count does not match the rebuild");
      const st = await stateAt(agentId, ww.stateBlock).catch(() => null);
      if (st && (st.owner !== inc.owner || st.payTo !== inc.payTo)) checks.push("owner or payTo differ from the registry at the window's start");
    }
    if (checks.length) fails.push(`seq ${inc.seq}: ${checks.join("; ")}`);
    statements.push({ index: e.index, block: e.block, tx: e.tx, hash: e.hash, file: f, checks, rebuilt: rebuild && checks.length === 0 });
    prev = statements.at(-1);
  }
  const end = prev ? prev.file.income.window : null;
  return {
    agentId: String(agentId), writer: getAddress(writer), statements, ok: fails.length === 0, fails,
    income: prev ? prev.file.value : null, level: rebuild ? "full" : "light", head,
    endsAt: end ? { toBlock: end.toBlock, toLog: end.toLog, toTime: end.toTime } : null,
    words: !statements.length ? "No statement from this writer: no data (not the same as no income)."
      : fails.length ? `This writer's chain fails: ${fails[0]}` : `Income through block ${end.toBlock}: ${(Number(prev.file.value) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} tUSDG, ${rebuild ? "rebuilt from the token's logs" : "as the writer claims (light check)"}.`,
  };
}

export async function incomeProof({ agentId, writer, seq, tx, log }) {
  const c = labConfig();
  const chain = await readIncomeChain({ agentId, writer, rebuild: false });
  const s = chain.statements.find((x) => x.file.income.seq === Number(seq)) || chain.statements.at(-1);
  if (!s) refuse("This writer has no statement about that agent yet.");
  const inc = s.file.income;
  const leaves = await incomeLeaves(agentId, { start: [inc.window.fromBlock, inc.window.fromLog], end: [inc.window.toBlock, inc.window.toLog] }, inc.owner, inc.payTo);
  const i = leaves.findIndex((x) => x.tx.toLowerCase() === String(tx).toLowerCase() && (log === undefined || log === null || x.log === Number(log)));
  if (i < 0) refuse("That transfer is not a payment of this statement's window.");
  const base = { chainId: c.chainId, asset: c.contracts.labUsd, agentId, owner: inc.owner, payTo: inc.payTo };
  const hashes = incomeHashes(leaves, base);
  const x = leaves[i];
  return {
    seq: inc.seq, root: inc.root, proof: merkleProof(hashes, i), leafHash: hashes[i],
    payment: { chainId: String(c.chainId), asset: c.contracts.labUsd, agentId: String(agentId), owner: inc.owner, payer: x.payer, payTo: inc.payTo, amount: x.amount, paidAt: x.paidAt, txHash: x.tx, logIndex: x.log },
  };
}

// ═══════════════════════════ ERC-8466 credit statements ═══════════════════════════

const LINE_EVENTS = {
  open: "Borrowed(uint256 indexed loanId, uint256 indexed agentId, address indexed to, uint256 principal, uint256 fee, uint64 dueAt)",
  repaid: "Repaid(uint256 indexed loanId, uint256 indexed agentId, address indexed payer, uint256 principal, uint256 fee)",
  defaulted: "Defaulted(uint256 indexed loanId, uint256 indexed agentId, address indexed owner, uint256 principal)",
};

async function lineSource(line) {
  const c = labConfig();
  const fac = iface("LabFactory");
  const t = fac.getEvent("Made").topicHash;
  const head = await headBlock();
  const made = await logs({ address: c.contracts.factory, topics: [t, null, topicAddr(line)], fromBlock: c.fromBlock, toBlock: head });
  if (!made.length) refuse("That line was not made by the lab factory.");
  return { chainId: c.chainId, contract: getAddress(line), blocks: [made[0].blockNumber, null], events: LINE_EVENTS, fields: { amount: "principal", dueAt: "dueAt" } };
}

async function loanLogs(line, agentId, fromBlock, toBlock) {
  const li = iface("LabCreditLine");
  const get = (name) => logs({ address: line, topics: [li.getEvent(name).topicHash, null, topicUint(agentId)], fromBlock, toBlock });
  const [opens, repaid, defaulted] = await Promise.all([get("Borrowed"), get("Repaid"), get("Defaulted")]);
  return { opens, closes: [...repaid, ...defaulted].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index), li };
}

async function creditLeaves(source, agentId, fromBlock, toBlock) {
  const { opens: allOpens, li } = await loanLogs(source.contract, agentId, source.blocks[0], toBlock);
  const { closes } = await loanLogs(source.contract, agentId, fromBlock, toBlock);
  const openOf = new Map(allOpens.map((l) => [li.parseLog(l).args.loanId.toString(), l]));
  const leaves = [];
  for (const l of closes) {
    const ev = li.parseLog(l);
    const id = ev.args.loanId.toString();
    const o = openOf.get(id);
    if (!o) continue;
    const dueAt = Number(li.parseLog(o).args.dueAt);
    const closedAt = await blockTime(l.blockNumber);
    const outcome = ev.name === "Defaulted" ? 3 : closedAt <= dueAt ? 1 : 2;
    leaves.push({ src: 0, cls: "unsecured", loan: id, amount: ev.args.principal.toString(), dueAt, closedAt, outcome, block: l.blockNumber, tx: l.transactionHash, log: l.index, openBlock: o.blockNumber, openTx: o.transactionHash, openLog: o.index });
  }
  const opened = allOpens.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
  const closedIds = new Set((await loanLogs(source.contract, agentId, source.blocks[0], toBlock)).closes.map((l) => li.parseLog(l).args.loanId.toString()));
  const outstanding = allOpens.filter((l) => !closedIds.has(li.parseLog(l).args.loanId.toString()));
  const sum = (arr) => arr.reduce((s, l) => s + li.parseLog(l).args.principal, 0n).toString();
  return { leaves, opened: { count: opened.length, amount: sum(opened) }, outstanding: { count: outstanding.length, amount: sum(outstanding) } };
}

const creditHashes = (leaves, source, agentId) => leaves.map((x) => creditLeafHash({ ...x, chainId: source.chainId, source: source.contract, agentId }));
function tally(leaves) {
  const z = () => ({ count: 0, amount: "0" });
  const closed = { onTime: z(), late: z(), defaulted: z(), recovered: z() };
  const classes = {};
  const key = { 1: "onTime", 2: "late", 3: "defaulted", 4: "recovered" };
  for (const x of leaves) {
    for (const t of [closed, (classes[x.cls] ||= { onTime: z(), late: z(), defaulted: z(), recovered: z() })]) {
      const k = t[key[x.outcome]];
      k.count += 1;
      k.amount = (BigInt(k.amount) + BigInt(x.amount)).toString();
    }
  }
  return { closed, classes };
}

export async function buildCreditStatement({ line, agentId, writer, toBlock }) {
  const c = labConfig();
  const ownerNow = getAddress(await contract("LabIdentityRegistry", c.contracts.identity).ownerOf(agentId).catch(() => refuse(`Agent ${agentId} does not exist in the lab registry.`)));
  if (ownerNow === getAddress(writer)) refuse("The writer cannot own the agent it writes about: the reputation registry refuses it. Post from another wallet.");
  const source = await lineSource(line);
  const head = await headBlock();
  const to = Math.min(Number(toBlock ?? head), head);
  const prev = (await readCreditChain({ agentId, writer, rebuild: false })).statements.at(-1);
  const seq = prev ? prev.file.credit.seq + 1 : 1;
  const fromBlock = prev ? prev.file.credit.window.toBlock + 1 : source.blocks[0];
  if (fromBlock > to) refuse("No new block to cover yet: the last statement already runs to the latest block.");
  const { leaves, opened, outstanding } = await creditLeaves(source, agentId, fromBlock, to);
  const { closed, classes } = tally(leaves);
  const keys = Object.keys(classes);
  const file = {
    agentRegistry: caip10(c.chainId, c.contracts.identity), agentId: String(agentId), clientAddress: caip10(c.chainId, writer), createdAt: isoNow(),
    value: closed.onTime.amount, valueDecimals: 6, tag1: "credit.statement", tag2: keys.length === 1 ? keys[0] : keys.length ? "mixed" : "unsecured",
    credit: {
      v: "erc8004-credit/v1", lender: { name: "MIRAI Lab line" }, asset: caip19(c.chainId, c.contracts.labUsd), decimals: 6, sources: [source], seq, prev: prev ? prev.hash : null,
      window: { fromBlock, toBlock: to, toTime: await blockTime(to) }, opened, closed, classes, outstanding, leaves: leaves.length,
      root: merkleRoot(creditHashes(leaves, source, agentId)), anchors: leaves.slice(-5),
    },
  };
  const enc = encodeFile(file);
  return { file, leaves, root: file.credit.root, seq, ...enc, call: { agentId: String(agentId), value: file.value, valueDecimals: 6, tag1: file.tag1, tag2: file.tag2, endpoint: "", feedbackURI: enc.uri, feedbackHash: enc.hash } };
}

export async function buildCreditDefault({ line, agentId, writer, loanId }) {
  const c = labConfig();
  const source = await lineSource(line);
  const head = await headBlock();
  const { leaves } = await creditLeaves(source, agentId, source.blocks[0], head);
  const leaf = leaves.find((x) => x.loan === String(loanId) && x.outcome === 3);
  if (!leaf) refuse(`Loan ${loanId} of agent ${agentId} has not defaulted at this line.`);
  const file = {
    agentRegistry: caip10(c.chainId, c.contracts.identity), agentId: String(agentId), clientAddress: caip10(c.chainId, writer), createdAt: isoNow(),
    value: leaf.amount, valueDecimals: 6, tag1: "credit.defaulted", tag2: leaf.cls,
    credit: { v: "erc8004-credit/v1", lender: { name: "MIRAI Lab line" }, asset: caip19(c.chainId, c.contracts.labUsd), decimals: 6, sources: [source], leaf },
  };
  const enc = encodeFile(file);
  return { file, ...enc, call: { agentId: String(agentId), value: leaf.amount, valueDecimals: 6, tag1: "credit.defaulted", tag2: leaf.cls, endpoint: "", feedbackURI: enc.uri, feedbackHash: enc.hash } };
}

export async function readCreditChain({ agentId, writer, rebuild = true }) {
  const c = labConfig();
  const { list, last, head } = await entriesOf(agentId, writer);
  const fails = [], statements = [], defaults = [];
  const indices = list.map((e) => e.index).sort((a, b) => a - b);
  if (indices.length !== last || indices.some((v, i) => v !== i + 1)) fails.push(`entries 1 to ${last} are not all present`);
  let prev = null;
  for (const e of list) {
    if (e.tag1 !== "credit.statement" && e.tag1 !== "credit.defaulted") continue;
    const d = decodeEntry(e.uri, e.hash);
    if (!d.ok) { fails.push(`entry ${e.index}: ${d.why}`); continue; }
    const f = d.file, cr = f.credit || {};
    if (e.tag1 === "credit.defaulted") { defaults.push({ index: e.index, loan: cr.leaf?.loan, block: e.block }); continue; }
    const checks = [];
    if (f.agentRegistry !== caip10(c.chainId, c.contracts.identity) || f.agentId !== String(agentId) || f.clientAddress !== caip10(c.chainId, writer)) checks.push("the file's registry, agent or writer differ from the entry");
    if (f.value !== e.value.toString() || f.valueDecimals !== e.valueDecimals || f.tag2 !== e.tag2) checks.push("value or tags differ from the entry");
    if (f.value !== cr.closed?.onTime?.amount) checks.push("value is not the principal repaid on time");
    if (!prev && (cr.seq !== 1 || cr.prev !== null)) checks.push("the first statement is not seq 1 with no prev");
    if (prev) {
      if (cr.seq !== prev.file.credit.seq + 1) checks.push("seq does not follow the previous one");
      if (cr.prev !== prev.hash) checks.push("prev is not the previous statement's hash");
      if (cr.window.fromBlock !== prev.file.credit.window.toBlock + 1) checks.push("the windows are not back to back");
      if (canonical(cr.sources[0]?.events) !== canonical(prev.file.credit.sources[0]?.events)) checks.push("a source's declaration changed");
    } else if (cr.sources?.some((s) => s.blocks[0] < cr.window.fromBlock)) checks.push("seq 1 starts after a source's first block");
    if (cr.window.toBlock >= e.block) checks.push("the window does not end before the block the entry was posted in");
    else if (cr.window.toTime !== await blockTime(cr.window.toBlock)) checks.push("toTime is not the time of toBlock");
    if ((cr.leaves === 0) !== (cr.root === ZeroHash)) checks.push("root must be zero exactly when there is no leaf");
    if (rebuild && checks.length === 0) {
      const source = cr.sources[0];
      const r = await creditLeaves(source, agentId, cr.window.fromBlock, cr.window.toBlock);
      const t = tally(r.leaves);
      if (merkleRoot(creditHashes(r.leaves, source, agentId)) !== cr.root) checks.push("the root does not match the loans rebuilt from the line's logs");
      if (canonical(t.closed) !== canonical(cr.closed)) checks.push("the closed totals do not match the rebuild");
      if (canonical(r.opened) !== canonical(cr.opened) || canonical(r.outstanding) !== canonical(cr.outstanding)) checks.push("opened or outstanding do not match the rebuild");
    }
    if (checks.length) fails.push(`seq ${cr.seq}: ${checks.join("; ")}`);
    statements.push({ index: e.index, block: e.block, tx: e.tx, hash: e.hash, file: f, checks, rebuilt: rebuild && checks.length === 0 });
    prev = statements.at(-1);
  }
  // past the last window: a default with no credit.defaulted entry for 24 hours or more fails the writer
  const pending = [];
  if (rebuild && prev) {
    const source = prev.file.credit.sources[0];
    const r = await creditLeaves(source, agentId, prev.file.credit.window.toBlock + 1, head);
    const now = await blockTime(head);
    for (const x of r.leaves.filter((l) => l.outcome === 3)) {
      if (defaults.some((d) => d.loan === x.loan)) continue;
      if (now - x.closedAt >= 86400) fails.push(`loan ${x.loan} defaulted after the last statement and has no credit.defaulted entry after 24 hours`);
      else pending.push({ loan: x.loan, defaultedAt: x.closedAt, words: "awaiting its credit.defaulted entry (the writer has 24 hours)" });
    }
  }
  const sum = (k) => statements.reduce((s, x) => s + BigInt(x.file.credit.closed[k].amount), 0n).toString();
  const end = prev ? prev.file.credit.window : null;
  return {
    agentId: String(agentId), writer: getAddress(writer), statements, defaults, pending, ok: fails.length === 0, fails, level: rebuild ? "full" : "light", head,
    totals: statements.length ? { onTime: sum("onTime"), late: sum("late"), defaulted: sum("defaulted") } : null,
    endsAt: end ? { toBlock: end.toBlock, toTime: end.toTime } : null,
    words: !statements.length ? "No credit statement from this writer: no data (not a clean record)."
      : fails.length ? `This writer's chain fails: ${fails[0]}` : `Credit history through block ${end.toBlock}, ${rebuild ? "rebuilt from the sources the writer declares (a reader decides whether those are the lender's)" : "as the writer claims (light check)"}.`,
  };
}

export async function creditProof({ agentId, writer, seq, loanId }) {
  const chain = await readCreditChain({ agentId, writer, rebuild: false });
  const s = chain.statements.find((x) => x.file.credit.seq === Number(seq)) || chain.statements.at(-1);
  if (!s) refuse("This writer has no credit statement about that agent yet.");
  const cr = s.file.credit, source = cr.sources[0];
  const { leaves } = await creditLeaves(source, agentId, cr.window.fromBlock, cr.window.toBlock);
  const i = leaves.findIndex((x) => x.loan === String(loanId));
  if (i < 0) refuse(`Loan ${loanId} did not close in that statement's window.`);
  const hashes = creditHashes(leaves, source, agentId);
  const x = leaves[i];
  return { seq: cr.seq, root: cr.root, proof: merkleProof(hashes, i), leafHash: hashes[i],
    leaf: { chainId: String(source.chainId), source: source.contract, agentId: String(agentId), loanId: x.loan, amount: x.amount, dueAt: x.dueAt, closedAt: x.closedAt, outcome: x.outcome, txHash: x.tx, logIndex: x.log } };
}
