// The text a wallet signs to ask MIRAI for starter gas (EIP-191 personal_sign). One module, read by the app
// (/js/app-drip-msg.js) and the server (server/drip/), so both build exactly the same text. No imports, no I/O.
export const DRIP_FRESH_S = 600;
export function dripMessage({ chainId, address, issued }) {
  return ["MIRAI starter gas", `chain: ${Number(chainId) || 0}`, `address: ${String(address || "").toLowerCase()}`, `issued: ${Number(issued) || 0}`].join("\n");
}
