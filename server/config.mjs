// One place the owner edits: config/site.json (brand, CA, links, RPCs) and config/deployments.json (addresses per chain).
// Re-read every few seconds so edits need no restart. CHAIN_ID=31337 points the site at a local anvil (test only).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAddress, getAddress } from "ethers";
import { v2Public } from "./v2config.mjs";

const DIR = fileURLToPath(new URL("../config/", import.meta.url));
// LOCAL_DEPLOYMENTS lets a second local chain (e.g. the film rig) use its own address file
const LOCAL = process.env.LOCAL_DEPLOYMENTS ? fileURLToPath(new URL("../" + process.env.LOCAL_DEPLOYMENTS, import.meta.url)) : fileURLToPath(new URL("../contracts/deployments/local.json", import.meta.url));
let cache = null, at = 0;
const read = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } };
const A = (a) => (a && isAddress(a) ? getAddress(a) : "");
const KEYS = ["registry", "usdg", "multicall", "pool", "lens", "inviteBond", "treasury", "stockVault", "stockVaultV1", "seatVault", "seatOracle", "seatVault2", "seatMarket", "seatSeller", "stockVault3", "stockFunder3", "feeSplitter", "seatFunder", "stockFunder", "poolPrice", "stockToken", "seatToken", "computeDesk", "timelock", "guard", "safe", "reputation"];

export function config() {
  if (cache && Date.now() - at < 3000) return cache;
  const site = read(DIR + "site.json");
  const deps = read(DIR + "deployments.json");
  const chainId = Number(process.env.CHAIN_ID || 4663);
  const local = chainId === 31337;
  const d = local ? { ...read(LOCAL), multicall: "" } : deps[String(chainId)] || {};
  const c = {};
  for (const k of KEYS) c[k] = A(d[k]);
  cache = {
    brand: site.brand || "MIRAI",
    tokenSymbol: site.tokenSymbol || "MIRAI",
    ca: A(site.ca),
    x: site.x || "", telegram: site.telegram || "", github: site.github || "",
    palette: site.palette || "A", font: site.font || "",
    explorer: local ? "" : (site.explorer || "").replace(/\/+$/, ""),
    chainId, local,
    chainName: process.env.CHAIN_NAME || (chainId === 4663 ? "Robinhood Chain" : local ? "Local test chain" : `Chain ${chainId}`),
    // MIRAI_RPC (server .env only, never in site.json or the browser): a keyed endpoint tried first for reads; logs stay on logsRpc
    rpc: local ? [process.env.LOCAL_RPC || "http://127.0.0.1:8545"] : [...String(process.env.MIRAI_RPC || "").split(",").map((u) => u.trim()).filter((u) => /^https:\/\//.test(u)), ...(site.rpc || [])],
    logsRpc: local ? [process.env.LOCAL_RPC || "http://127.0.0.1:8545"] : site.logsRpc || site.rpc || [],
    logsChunk: local ? 50000 : Number(site.logsChunk || 9500),
    contracts: c,
    seatFundHold: Boolean(d.seatFundHold), // true while the first seat vault is being emptied: money added now would miss the move
    vaultsV3Block: Number(d.vaultsV3Block || 0), // where the third-generation vaults start, for log readers
    fromBlock: Number(process.env.FROM_BLOCK || d.fromBlock || d.deployBlock || 0),
    deployed: Boolean(c.pool && c.lens),
  };
  at = Date.now();
  return cache;
}

// what the browser may see (served as /config.js)
export function publicConfig(dev) {
  const c = config();
  return {
    brand: c.brand, tokenSymbol: c.tokenSymbol, ca: c.ca, palette: c.palette, font: c.font, x: c.x, telegram: c.telegram, github: c.github, explorer: c.explorer,
    chainId: c.chainId, chainName: c.chainName, local: c.local, contracts: c.contracts, deployed: c.deployed,
    walletRpc: c.local ? c.rpc[0] : "https://robinhood-rpc.publicnode.com",
    dev: Boolean(dev),
    v2: v2Public(),
  };
}
