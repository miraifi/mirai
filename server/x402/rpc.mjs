// How the x402 module reaches the chain. By default it rides the site's own failover (server/chain.mjs): reads on
// the configured RPCs, logs on the logs RPC. X402_RPC points everything at one node instead (a local anvil in
// tests). Transactions (facilitator settlements) go to X402_SEND_RPC, else the logs RPC, else the public RPC.
import { JsonRpcProvider } from "ethers";
import { CHAIN_ID, RPC_URL } from "../../packages/x402/src/usdg.mjs";

const providers = new Map();
const provider = (url, chainId) => {
  const k = `${url}|${chainId}`;
  if (!providers.has(k)) providers.set(k, new JsonRpcProvider(url, chainId, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 }));
  return providers.get(k);
};

// one node for everything (tests, or an operator who wants a single endpoint)
export function chainFromUrl(url, { chainId = CHAIN_ID, logsChunk = 100_000 } = {}) {
  const p = provider(url, chainId);
  return { chainId, read: (fn) => fn(p), logs: (fn) => fn(p), sendProvider: () => p, logsChunk };
}

export async function defaultChain() {
  if (process.env.X402_RPC) return chainFromUrl(process.env.X402_RPC.split(",")[0].trim(), { chainId: Number(process.env.X402_CHAIN_ID || CHAIN_ID) });
  const { withRpc } = await import("../chain.mjs");
  const { config } = await import("../config.mjs");
  const c = config();
  const sendUrl = process.env.X402_SEND_RPC || c.logsRpc?.[0] || RPC_URL;
  return {
    chainId: CHAIN_ID,
    read: (fn) => withRpc(fn),
    logs: (fn) => withRpc(fn, { logs: true }),
    sendProvider: () => provider(sendUrl, CHAIN_ID),
    // rpc.mainnet.chain.robinhood.com takes 100k blocks per eth_getLogs when a topic position lists several values
    logsChunk: Number(process.env.X402_LOGS_CHUNK || 100_000),
  };
}
