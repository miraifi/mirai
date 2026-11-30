// MIRAI Lab: which chain the lab writes to, where to read it, and where its contracts are.
// Writes go to one chain only: the Robinhood Chain testnet (46630), or a local anvil (31337) when LAB_LOCAL=1 (tests).
// Mainnet (4663) is refused for writes in every case. Addresses come from contracts/deployments/lab-<chainId>.json,
// written by contracts/script/DeployLab.s.sol. Env: LAB_CHAIN_ID, LAB_RPC, LAB_LOCAL, LAB_DEPLOYMENTS, LAB_EXPLORER,
// LAB_PUBLIC_URL, LAB_LOGS_CHUNK.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress } from "ethers";

export const TESTNET = 46630;
export const LOCAL = 31337;
export const MAINNET = 4663;

const DEFAULT_RPC = { [TESTNET]: "https://rpc.testnet.chain.robinhood.com", [LOCAL]: "http://127.0.0.1:8552" };
const DEFAULT_EXPLORER = { [TESTNET]: "https://explorer.testnet.chain.robinhood.com" };
const KEYS = [
  "labUsd", "identity", "reputation", "defaultRegistry", "lineImpl", "backerImpl", "payeeImpl", "cmlImpl", "positions", "factory",
  "kit", "locker", "directory", "declarations", "launchpad", "incomeVerifier", "creditLeafVerifier",
];

let cache = null, at = 0;

export function labConfig(env = process.env) {
  if (cache && Date.now() - at < 5000 && cache._env === env) return cache;
  const local = env.LAB_LOCAL === "1";
  let chainId = Number(env.LAB_CHAIN_ID || (local ? LOCAL : TESTNET));
  const problems = [];
  if (chainId === MAINNET) problems.push("The lab never writes to Robinhood Chain mainnet (4663).");
  if (chainId !== TESTNET && !(local && chainId === LOCAL)) problems.push(`Chain ${chainId} is not the lab's chain: the lab writes to the Robinhood Chain testnet (46630) only.`);
  const file = env.LAB_DEPLOYMENTS
    ? fileURLToPath(new URL("../../" + env.LAB_DEPLOYMENTS, import.meta.url))
    : fileURLToPath(new URL(`../../contracts/deployments/lab-${chainId}.json`, import.meta.url));
  let dep = {};
  try { dep = JSON.parse(readFileSync(file, "utf8")); } catch { problems.push("The lab's contracts are not deployed on this chain yet."); }
  const contracts = {};
  for (const k of KEYS) contracts[k] = dep[k] && isAddress(dep[k]) ? getAddress(dep[k]) : "";
  cache = {
    _env: env,
    chainId,
    chainName: chainId === TESTNET ? "Robinhood Chain testnet" : chainId === LOCAL ? "Local test chain (anvil)" : `Chain ${chainId}`,
    local,
    rpc: env.LAB_RPC || DEFAULT_RPC[chainId] || "",
    explorer: (env.LAB_EXPLORER ?? DEFAULT_EXPLORER[chainId] ?? "").replace(/\/+$/, ""),
    publicUrl: (env.LAB_PUBLIC_URL || "https://miraifi.family").replace(/\/+$/, ""),
    logsChunk: Number(env.LAB_LOGS_CHUNK || (chainId === LOCAL ? 100000 : 9000)),
    fromBlock: Number(dep.fromBlock || 0),
    contracts,
    deployed: Boolean(contracts.factory && contracts.launchpad && contracts.labUsd),
    writable: problems.length === 0,
    problems,
    stepCap: 5_000_000n, // 5 test dollars (6 decimals)
    decimals: 6,
  };
  at = Date.now();
  return cache;
}

export function resetLabConfig() { cache = null; }
