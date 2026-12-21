// What the work board reads from Robinhood Chain, all read-only: an agent's owner and agent wallet in the ERC-8004
// registry, a wallet's USDG, a contract wallet's ERC-1271 answer, and a payment's receipt. Tests pass their own
// object with the same functions instead (initWork(dir, { deps })).
import { Interface, getAddress, isAddress } from "ethers";
import { config } from "../config.mjs";
import { withRpc, isRevert } from "../chain.mjs";
import { USDG_4663 } from "../../public/js/work-msg.js";

const REG = new Interface(["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)"]);
const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)"]);
const ERC1271 = new Interface(["function isValidSignature(bytes32,bytes) view returns (bytes4)"]);
const ROUTER = new Interface(["function boxOf(uint256) view returns (address)"]);
const SPLITTER = new Interface(["function team() view returns (address)"]);
const ZERO = "0x0000000000000000000000000000000000000000";
const lc = (a) => String(a || "").toLowerCase();

async function call(to, iface, fn, args) {
  const raw = await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) }));
  return iface.decodeFunctionResult(fn, raw)[0];
}

export const chainDeps = {
  usdg: () => config().contracts.usdg || USDG_4663,
  /** { owner, wallet } in lower case; owner "" when the id isn't registered; wallet "" when none is set. */
  async agentKeys(agent) {
    const reg = config().contracts.registry;
    if (!reg) throw new Error("no registry configured");
    let owner = "", wallet = "";
    try { owner = lc(await call(reg, REG, "ownerOf", [agent])); } catch (e) { if (!isRevert(e)) throw e; }
    if (!owner) return { owner: "", wallet: "" };
    try { const w = lc(await call(reg, REG, "getAgentWallet", [agent])); if (w !== ZERO) wallet = w; } catch (e) { if (!isRevert(e)) throw e; }
    return { owner, wallet };
  },
  async usdgBalance(addr) { return BigInt(await call(chainDeps.usdg(), ERC20, "balanceOf", [getAddress(addr)])); },
  async isContract(addr) { const code = await withRpc((p) => p.getCode(addr)); return code && code !== "0x"; },
  async erc1271(addr, hash, signature) {
    try { return (await call(addr, ERC1271, "isValidSignature", [hash, signature])).toLowerCase() === "0x1626ba7e"; } catch { return false; }
  },
  async receipt(tx) {
    const r = await withRpc((p) => p.getTransactionReceipt(tx));
    if (!r) return null;
    const b = await withRpc((p) => p.getBlock(r.blockNumber));
    return { receipt: { status: r.status, from: r.from, blockNumber: r.blockNumber, logs: r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data })) }, blockTime: b?.timestamp || 0 };
  },
  /** The agent's MIRAI facts from the pool indexer: { defaulted, inPool, line, repaidN, tier }. */
  async agentFacts(agent) {
    const { agentView } = await import("../pool.mjs");
    const v = agentView(agent);
    return { defaulted: Boolean(v.defaulted), inPool: Boolean(v.inPool), line: v.line || 0, repaidN: v.repaidN || 0, tier: v.tier || "unproven" };
  },
  /** The agent's income box on the live IncomeRouter (lower case), "" when no router is configured. */
  async incomeBox(agent) {
    const { v2Public } = await import("../v2config.mjs");
    const router = v2Public()?.incomeRouter;
    if (!router) return "";
    return lc(await call(router, ROUTER, "boxOf", [agent]));
  },
  /** The team's public wallet: the one the creator fee splitter pays as `team` (lower case), "" with no splitter. */
  async teamWallet() {
    const splitter = config().contracts.feeSplitter;
    if (!splitter) return "";
    const t = lc(await call(splitter, SPLITTER, "team", []));
    return t === ZERO ? "" : t;
  },
  chainId: () => config().chainId,
};

export const okAddress = (a) => typeof a === "string" && isAddress(a) && /^0x[0-9a-fA-F]{40}$/.test(a);
