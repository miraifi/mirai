// @miraifi/agentkit: MIRAI for Coinbase AgentKit. An action provider whose actions read any ERC-8004 agent's MIRAI
// record, score and loans, quote a loan, and (only within the owner's limits) borrow and repay from the AgentKit
// wallet on Robinhood Chain (chain 4663).
//
//   import { AgentKit } from "@coinbase/agentkit";
//   import { miraiActionProvider } from "@miraifi/agentkit";
//   const agentKit = await AgentKit.from({ walletProvider, actionProviders: [miraiActionProvider()] });
import { ActionProvider } from "@coinbase/agentkit";
import { createMiraiActions } from "./actions.mjs";
import { CHAIN_ID } from "./chain.mjs";

export class MiraiActionProvider extends ActionProvider {
  /**
   * @param {object} [options]
   * @param {string} [options.apiUrl]   MIRAI API (default https://miraifi.family)
   * @param {string} [options.rpcUrl]   Robinhood Chain RPC for quotes and loan reads (default the public node)
   * @param {{ perCall: string, perDay: string, maxDays?: number, autopay?: boolean }} [options.autoBorrow]
   *   turns borrowing on, within these limits (USDG, exact to 6 decimals). Off when not given.
   * @param {number[]} [options.agentIds] the only agents borrow and repay may act for
   */
  constructor(options = {}) {
    super("mirai", []);
    this.actions = createMiraiActions(options);
  }

  /**
   * The actions bound to a wallet. The reads work on any network (they use MIRAI's public API and Robinhood Chain's
   * public node); borrow and repay are listed only when the wallet is on Robinhood Chain.
   * Bound here rather than with AgentKit's decorator, so no analytics event leaves the process on a call.
   */
  getActions(walletProvider) {
    const network = walletProvider?.getNetwork?.() || {};
    const here = network.protocolFamily === "evm" && String(network.chainId) === String(CHAIN_ID);
    return this.actions
      .filter((a) => !a.money || here)
      .map((a) => ({ name: a.name, description: a.description, schema: a.schema, invoke: (args) => a.invoke(walletProvider, args) }));
  }

  /** Every network: the reads need no wallet, and the money actions filter themselves in getActions. */
  supportsNetwork(_network) {
    return true;
  }
}

/** Creates the MIRAI action provider. */
export const miraiActionProvider = (options) => new MiraiActionProvider(options);

export { createMiraiActions, readOptions, CheckAgentSchema, AgentScoreSchema, AgentRecordSchema, QuoteLoanSchema, BorrowSchema, RepaySchema } from "./actions.mjs";
export { CHAIN_ID } from "./chain.mjs";
export default miraiActionProvider;
