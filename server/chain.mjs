// RPC access with failover. Calls go to config.rpc (in order), logs to config.logsRpc in chunks the free tiers accept.
import { JsonRpcProvider, Contract, Interface } from "ethers";
import { config } from "./config.mjs";

const providers = new Map();
const prov = (url, chainId) => {
  const k = url + "|" + chainId;
  if (!providers.has(k)) providers.set(k, new JsonRpcProvider(url, chainId, { staticNetwork: true, batchMaxCount: 1 }));
  return providers.get(k);
};
const bad = new Map(); // url → until
const usable = (urls) => { const now = Date.now(); const ok = urls.filter((u) => (bad.get(u) || 0) < now); return ok.length ? ok : urls; };

export async function withRpc(fn, { logs = false } = {}) {
  const c = config();
  let last;
  for (const url of usable(logs ? c.logsRpc : c.rpc)) {
    try { return await fn(prov(url, c.chainId)); }
    catch (e) { last = e; if (!isRevert(e)) bad.set(url, Date.now() + 60_000); else throw e; }
  }
  throw last || new Error("no rpc");
}
export const isRevert = (e) => e?.code === "CALL_EXCEPTION" || /revert/i.test(e?.shortMessage || e?.message || "");
export const blockNumber = () => withRpc((p) => p.getBlockNumber());

const MC = new Interface(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])"]);
// calls: [{ target, iface, fn, args }] → [{ ok, value }]
export async function multicall(calls, chunk = 400) {
  const c = config();
  const out = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const part = calls.slice(i, i + chunk);
    if (!c.contracts.multicall) {
      for (const k of part) {
        try { const r = await withRpc((p) => p.call({ to: k.target, data: k.iface.encodeFunctionData(k.fn, k.args || []) })); out.push({ ok: true, value: k.iface.decodeFunctionResult(k.fn, r) }); }
        catch { out.push({ ok: false }); }
      }
      continue;
    }
    const data = MC.encodeFunctionData("aggregate3", [part.map((k) => ({ target: k.target, allowFailure: true, callData: k.iface.encodeFunctionData(k.fn, k.args || []) }))]);
    const raw = await withRpc((p) => p.call({ to: c.contracts.multicall, data }));
    const [res] = MC.decodeFunctionResult("aggregate3", raw);
    res.forEach((r, j) => {
      if (!r.success) return out.push({ ok: false });
      try { out.push({ ok: true, value: part[j].iface.decodeFunctionResult(part[j].fn, r.returnData) }); } catch { out.push({ ok: false }); }
    });
  }
  return out;
}

// logs in chunks; returns parsed [{ name, args, blockNumber, tx, logIndex, address }]. address: one, or a list
export async function getLogs({ address, iface, from, to }) {
  const c = config();
  const out = [];
  for (let a = from; a <= to; a += c.logsChunk + 1) {
    const b = Math.min(to, a + c.logsChunk);
    const logs = await withRpc((p) => p.getLogs({ address, fromBlock: a, toBlock: b }), { logs: true });
    for (const l of logs) {
      let ev = null;
      try { ev = iface.parseLog(l); } catch {}
      if (ev) out.push({ name: ev.name, args: ev.args, blockNumber: l.blockNumber, tx: l.transactionHash, logIndex: l.index ?? l.logIndex, address: l.address });
    }
  }
  return out;
}

export const contract = (addr, abi) => withRpc(async (p) => new Contract(addr, abi, p));
