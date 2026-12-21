// x402 income for the MIRAI Score: USDG paid by EIP-3009 into each MIRAI agent's payment wallet, read from the chain
// from the pool's first block, whoever settled it (any facilitator). The payment wallet is the one the agent declares
// in the ERC-8004 registry (getAgentWallet), else its owner.
//
// A transfer counts when the same transaction carries USDG's AuthorizationUsed for the payer (so it was a signed
// authorization, as x402 uses), not a plain transfer. Money the agent's side (payment wallet or owner) sent back to a
// payer, at any time and by any USDG transfer, is taken off that payer's payments, oldest first. A wallet several
// MIRAI agents share splits each payment evenly between them.
//
// State lives in dataDir/x402-income.json and is read incrementally: each address keeps the last block scanned.
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { Interface, getAddress, zeroPadValue, ZeroAddress } from "ethers";
import { USDG, TOPICS, FROM_BLOCK } from "../../packages/x402/src/usdg.mjs";

const REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const REG = new Interface(["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)"]);
const pad = (a) => zeroPadValue(String(a).toLowerCase(), 32);
const unpad = (t) => ("0x" + String(t).slice(26)).toLowerCase();
const ZERO = ZeroAddress.toLowerCase();

async function defaultAgents() {
  const { snapshot } = await import("../pool.mjs");
  return Object.keys(snapshot().agents || {}).map(Number);
}

/**
 * @param {{ chain: { read: Function, logs: Function, logsChunk?: number }, dataDir?: string, agents?: () => Promise<number[]>,
 *           registry?: string, fromBlock?: number, confirmations?: number, log?: Console }} o
 */
export function createIncomeReader(o) {
  const chain = o.chain;
  const agents = o.agents || defaultAgents;
  const registry = o.registry || REGISTRY;
  const fromBlock = o.fromBlock ?? FROM_BLOCK;
  const confirmations = o.confirmations ?? 3;
  const chunk = Math.max(1, Number(chain.logsChunk) || 100_000) - 1;
  let span = chunk + 1;   // blocks per eth_getLogs; shrinks when a node refuses a range, grows back after
  const log = o.log || console;
  const FILE = o.dataDir ? join(o.dataDir, "x402-income.json") : "";
  let S = fresh();
  let version = 0, cache = { version: -1, map: {} }, busy = false, dirty = false, timer = null, walletsAt = 0;

  function fresh() { return { v: 1, fromBlock, ids: [], wallets: {}, cursors: { in: {}, out: {} }, pending: [], payments: [], out: [], blocks: {}, head: 0 }; }

  const ready = (async () => {
    if (!FILE) return;
    try { const j = JSON.parse(await readFile(FILE, "utf8")); if (j?.v === 1 && j.fromBlock === fromBlock) S = { ...fresh(), ...j }; } catch {}
  })();
  async function save() {
    if (!dirty || !FILE) return;
    dirty = false;
    await writeFile(FILE + ".tmp", JSON.stringify(S)).then(() => rename(FILE + ".tmp", FILE)).catch((e) => console.warn("[x402] could not save:", e.message));
  }
  const touch = () => { dirty = true; version++; };
  const tries = new Map();
  let seenCache = null;   // tx:logIndex already stored, so a rescan never counts a log twice
  const seenSets = () => (seenCache ||= { in: new Set([...S.pending, ...S.payments].map((x) => `${x.tx}:${x.li}`)), out: new Set(S.out.map((x) => `${x.tx}:${x.li}`)) });

  const call = async (fn, args) => REG.decodeFunctionResult(fn, await chain.read((p) => p.call({ to: registry, data: REG.encodeFunctionData(fn, args) })))[0];

  // agent → { pay, owner, explicit }
  async function refreshWallets(force = false, max = 200) {
    const ids = [...new Set((await agents()).map(Number).filter((x) => Number.isInteger(x) && x >= 0))];
    if (!ids.length && S.ids.length) return;   // the pool index is not loaded yet: keep the last list
    S.ids = ids;
    const stale = Date.now() - 6 * 3600_000;
    let n = 0;
    for (const id of ids) {
      const w = S.wallets[id];
      if (!force && w && w.at > stale) continue;
      if (n++ >= max) break;
      try {
        const owner = String(await call("ownerOf", [id])).toLowerCase();
        let wallet = ZERO;
        try { wallet = String(await call("getAgentWallet", [id])).toLowerCase(); } catch {}
        const explicit = wallet !== ZERO;
        S.wallets[id] = { pay: explicit ? wallet : owner, owner, explicit, at: Date.now() };
        touch();
      } catch { /* unknown id or a read failure: try again next pass */ }
    }
  }

  function addressSets() {
    const inSet = new Set(), outSet = new Set();
    for (const id of S.ids) { const w = S.wallets[id]; if (!w) continue; inSet.add(w.pay); outSet.add(w.pay); outSet.add(w.owner); }
    inSet.delete(ZERO); outSet.delete(ZERO);
    return { in: [...inSet], out: [...outSet] };
  }

  // one eth_getLogs per call; returns false when every address is scanned up to the head
  async function scanStep(dir, addrs, head) {
    const cur = S.cursors[dir];
    for (const a of addrs) if (cur[a] == null) cur[a] = fromBlock - 1;
    const behind = addrs.filter((a) => cur[a] < head);
    if (!behind.length) return false;
    const low = Math.min(...behind.map((a) => cur[a]));
    const group = behind.filter((a) => cur[a] === low).slice(0, 25);
    const from = low + 1, to = Math.min(head, low + span);
    const topics = dir === "in" ? [TOPICS.Transfer, null, group.map(pad)] : [TOPICS.Transfer, group.map(pad), null];
    let logs;
    try { logs = await chain.logs((p) => p.getLogs({ address: USDG.address, topics, fromBlock: from, toBlock: to })); }
    catch (e) {
      // too many results or a range the node will not serve: narrow the window and try again on the next step
      if (span <= 500) throw e;
      span = Math.max(500, Math.floor(span / 4));
      return true;
    }
    if (span < chunk + 1) span = Math.min(chunk + 1, span * 2);
    const seen = seenSets();
    for (const l of logs) {
      const rec = { from: unpad(l.topics[1]), to: unpad(l.topics[2]), value: BigInt(l.data).toString(), block: l.blockNumber, tx: l.transactionHash, li: l.index ?? l.logIndex };
      const k = `${rec.tx}:${rec.li}`;
      if (dir === "in") { if (rec.from !== ZERO && !seen.in.has(k)) { seen.in.add(k); S.pending.push(rec); } }
      else if (!seen.out.has(k)) { seen.out.add(k); S.out.push(rec); }
    }
    for (const a of group) cur[a] = to;
    if (S.out.length > 200_000) { S.out = S.out.slice(-200_000); seenCache = null; }
    touch();
    return true;
  }

  async function blockTime(n) {
    if (S.blocks[n]) return S.blocks[n];
    const b = await chain.read((p) => p.getBlock(n));
    S.blocks[n] = b.timestamp;
    return b.timestamp;
  }

  // keep only transfers that came with the payer's EIP-3009 AuthorizationUsed in the same transaction
  async function classify(max = 60) {
    const txs = [...new Set(S.pending.map((x) => x.tx))].slice(0, max);
    for (const tx of txs) {
      const rc = await chain.read((p) => p.getTransactionReceipt(tx)).catch(() => null);
      if (!rc) {
        // a receipt that never comes (a node that lost it, a reorg): give up on it after a few tries
        const n = (tries.get(tx) || 0) + 1;
        tries.set(tx, n);
        if (n >= 20) { S.pending = S.pending.filter((x) => x.tx !== tx); tries.delete(tx); touch(); }
        continue;
      }
      const usdgLogs = rc.logs.filter((l) => l.address.toLowerCase() === USDG.address.toLowerCase());
      const auths = usdgLogs.filter((l) => l.topics[0] === TOPICS.AuthorizationUsed).map((l) => ({ who: unpad(l.topics[1]), li: l.index ?? l.logIndex, taken: false }));
      const mine = S.pending.filter((x) => x.tx === tx).sort((a, b) => a.li - b.li);
      for (const t of mine) {
        const a = auths.filter((x) => !x.taken && x.who === t.from && x.li < t.li).pop();
        if (!a) continue;
        a.taken = true;
        S.payments.push({ ...t, at: await blockTime(t.block) });
      }
      S.pending = S.pending.filter((x) => x.tx !== tx);
      touch();
    }
    const keep = new Set(S.payments.map((p) => p.block));
    for (const k of Object.keys(S.blocks)) if (!keep.has(Number(k))) delete S.blocks[k];
  }

  async function tick({ budget = 40 } = {}) {
    if (busy) return { busy: true };
    busy = true;
    let more = false;
    try {
      await ready;
      if (Date.now() - walletsAt > 10 * 60_000 || !S.ids.length) { await refreshWallets(); walletsAt = Date.now(); }
      const head = (await chain.logs((p) => p.getBlockNumber())) - confirmations;
      S.head = head;
      const sets = addressSets();
      let used = 0;
      for (const dir of ["in", "out"]) {
        while (used < budget && (await scanStep(dir, sets[dir], head))) used++;
        if (used >= budget) more = true;
      }
      await classify();
      if (S.pending.length) more = true;
    } catch (e) { log.warn("[x402 income]", e?.shortMessage || e?.message || e); }
    finally { busy = false; await save(); }
    return { more };
  }

  function start() {
    const loop = async () => { const r = await tick(); timer = setTimeout(loop, r.more ? 3_000 : 60_000); timer.unref?.(); };
    loop();
  }
  const stop = () => { clearTimeout(timer); timer = null; };

  // { [agentId]: [{ from, usdg, at }] } in the shape server/score.mjs takes as `income`
  function incomeFor() {
    if (cache.version === version) return cache.map;
    const map = {};
    const shared = new Map();
    for (const id of S.ids) { const w = S.wallets[id]; if (w) shared.set(w.pay, (shared.get(w.pay) || 0) + 1); }
    const back = new Map();
    for (const t of S.out) { const k = `${t.from}>${t.to}`; back.set(k, (back.get(k) || 0n) + BigInt(t.value)); }
    for (const id of S.ids) {
      const w = S.wallets[id];
      if (!w) continue;
      const side = new Set([w.pay, w.owner]);
      const byPayer = new Map();
      for (const p of S.payments) {
        if (p.to !== w.pay || side.has(p.from)) continue;
        if (!byPayer.has(p.from)) byPayer.set(p.from, []);
        byPayer.get(p.from).push(p);
      }
      const k = shared.get(w.pay) || 1;
      const list = [];
      for (const [payer, pays] of byPayer) {
        let owed = 0n;
        for (const s of side) owed += back.get(`${s}>${payer}`) || 0n;
        for (const p of pays.sort((a, b) => a.block - b.block || a.li - b.li)) {
          let v = BigInt(p.value);
          const cut = owed < v ? owed : v;
          v -= cut; owed -= cut;
          if (v > 0n) list.push({ from: getAddress(payer), usdg: Number(v) / 1e6 / k, at: p.at });
        }
      }
      if (list.length) map[id] = list.sort((a, b) => a.at - b.at);
    }
    cache = { version, map };
    return map;
  }

  function agentIncome(id) {
    const w = S.wallets[id];
    if (!w) return null;
    const list = incomeFor()[id] || [];
    return { agent: Number(id), wallet: getAddress(w.pay), owner: getAddress(w.owner), walletDeclared: w.explicit, payments: list, payers: new Set(list.map((p) => p.from)).size, usdg: Math.round(list.reduce((s, p) => s + p.usdg, 0) * 1e6) / 1e6 };
  }

  function status() {
    const all = [...Object.values(S.cursors.in), ...Object.values(S.cursors.out)];
    return { fromBlock, head: S.head, scannedTo: all.length ? Math.min(...all) : null, agents: S.ids.length, wallets: Object.keys(S.cursors.in).length, pending: S.pending.length, payments: S.payments.length };
  }

  return { start, stop, tick, refreshWallets, classify, incomeFor, agentIncome, walletsFor: () => Object.fromEntries(Object.entries(S.wallets).map(([id, w]) => [id, getAddress(w.pay)])), status, ready, state: () => S };
}
