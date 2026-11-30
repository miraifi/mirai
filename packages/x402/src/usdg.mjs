// Robinhood Chain and USDG facts for x402. Every value here was read from the chain (eth_call, eth_getLogs) on
// 2026-11-30; `npm run check:mainnet` reads them again. See the README, "What the chain says".
import { id, parseUnits, formatUnits } from "ethers";

export const CHAIN_ID = 4663;
export const NETWORK = "eip155:4663";
// names some x402 v1 sellers use for the same chain
export const NETWORK_ALIASES = Object.freeze(["eip155:4663", "robinhood", "robinhood-chain", "robinhood-mainnet"]);
export const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const API_URL = "https://miraifi.family";
export const FACILITATOR_URL = "https://miraifi.family/x402";
// first block of the MIRAI pool; nothing earlier can be MIRAI income
export const FROM_BLOCK = 114065398;

export const USDG = Object.freeze({
  address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  symbol: "USDG",
  decimals: 6,
  name: "Global Dollar",   // name() on chain
  version: "1",            // not exposed (version() and eip712Domain() revert); found by matching DOMAIN_SEPARATOR()
});

export const DOMAIN = Object.freeze({ name: USDG.name, version: USDG.version, chainId: CHAIN_ID, verifyingContract: USDG.address });
export const DOMAIN_SEPARATOR = "0x7a3d7400b27830f4f91c2c16a082486d67c1befecaec2f53b33f1f35d5b62036";

export const TRANSFER_TYPES = Object.freeze({
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
});

export const USDG_ABI = Object.freeze([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function TRANSFER_WITH_AUTHORIZATION_TYPEHASH() view returns (bytes32)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

export const TOPICS = Object.freeze({
  Transfer: id("Transfer(address,address,uint256)"),
  AuthorizationUsed: id("AuthorizationUsed(address,bytes32)"),
});

// custom errors: the first four were seen from USDG in eth_call on mainnet; the last two are the names the local
// test token uses for cases mainnet did not show us (a not-yet-valid or an already-used authorization)
export const USDG_ERRORS = Object.freeze({
  "0x356680b7": "InsufficientFunds",
  "0x8baa579f": "InvalidSignature",
  "0x0f05f5bf": "AuthorizationExpired",
  "0x5454b17d": "CallerMustBePayee",
  "0xdf8e4372": "AuthorizationNotYetValid",
  "0x9508f1f2": "AuthorizationAlreadyUsed",
});

export class X402Error extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "X402Error";
    this.code = code;
    Object.assign(this, extra);
  }
}

// Amounts: a bigint is atomic USDG (6 decimals); a number or a string is USDG, with or without a leading "$".
export function toAtomic(x) {
  if (typeof x === "bigint") { if (x < 0n) throw new X402Error("BAD_AMOUNT", "an amount cannot be negative"); return x; }
  const s = String(x ?? "").trim().replace(/^\$/, "").replace(/\s*usdg$/i, "");
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new X402Error("BAD_AMOUNT", `not an amount of USDG: ${x}`);
  return parseUnits(s, USDG.decimals);
}
export const fromAtomic = (v) => Number(formatUnits(BigInt(v), USDG.decimals));
export const formatUsdg = (v) => formatUnits(BigInt(v), USDG.decimals);

export const sameAddress = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
export const nowSeconds = () => Math.floor(Date.now() / 1000);

// Name a revert from USDG or the pool, when we know it.
export function revertName(e) {
  const data = e?.data || e?.info?.error?.data || e?.error?.data || "";
  const sel = typeof data === "string" ? data.slice(0, 10).toLowerCase() : "";
  return USDG_ERRORS[sel] || e?.revert?.name || e?.shortMessage || e?.message || "reverted";
}
