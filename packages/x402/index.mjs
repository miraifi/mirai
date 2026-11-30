// @miraifi/x402: x402 payments in USDG on Robinhood Chain (eip155:4663), for agents that pay and sellers that charge.
// Agents can borrow what their wallet is short of from their MIRAI credit line. No key is asked for or stored:
// signing goes through the ethers Signer you pass in.
export {
  CHAIN_ID, NETWORK, NETWORK_ALIASES, RPC_URL, API_URL, FACILITATOR_URL, FROM_BLOCK, USDG, DOMAIN, DOMAIN_SEPARATOR,
  TRANSFER_TYPES, USDG_ABI, TOPICS, USDG_ERRORS, X402Error, toAtomic, fromAtomic, formatUsdg,
} from "./src/usdg.mjs";
export {
  HEADER, encodeHeader, decodeHeader, readPaymentRequired, normalizeOffer, usdgOffers, offerProblem, whyNoUsdg,
  readSettlement, buildPayment, readPayment, canonicalNetwork,
} from "./src/wire.mjs";
export { newAuthorization, signAuthorization, recoverAuthorizer, splitSignature, authorizationShapeProblem, isEoaSignature } from "./src/authorization.mjs";
export { createPayer } from "./src/payer.mjs";
export { memoryLedger, fileLedger, spentInWindow } from "./src/ledger.mjs";
export { borrowShortfall, agentRole } from "./src/credit.mjs";
export { facilitatorClient, usdgRequirement, asV1, paymentRequiredBody, paywall, confirmSettlement } from "./src/merchant.mjs";
export { probe402, checkPublicHttps, isPrivateIp } from "./src/probe.mjs";
