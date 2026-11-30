// The text an agent's owner (and its Ethos profile wallet) sign to ask MIRAI for an Ethos attestation. One module, read
// by the browser (/js/go-ethos-msg.js) and the server (server/v2config.mjs), so both build exactly the same text.
// No imports, no I/O. Each field on its own line as "key: value"; addresses in lower case; times in unix seconds.
export const ETHOS_FRESH_S = 600;
export function ethosMessage(f) {
  return [
    "MIRAI Ethos lane · attest",
    `chain: ${Number(f.chainId) || 0}`,
    `lane: ${String(f.lane || "").toLowerCase()}`,
    `agent: ${Number(f.agentId) || 0}`,
    `owner: ${String(f.owner || "").toLowerCase()}`,
    `profile: ${Number(f.profileId) || 0}`,
    `profile wallet: ${String(f.profileWallet || "").toLowerCase()}`,
    `issued: ${Number(f.issuedAt) || 0}`,
  ].join("\n");
}
