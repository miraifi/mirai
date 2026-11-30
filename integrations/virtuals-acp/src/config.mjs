// Settings come from the environment only. No key is ever written in code, printed or logged.
import { readFileSync, statSync } from "node:fs";

export const MAINNETS = [4663, 8453];        // Robinhood Chain (USDG), Base (USDC)
export const TESTNETS = [46630, 84532];      // Robinhood Chain testnet, Base Sepolia

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The signer key from ACP_SIGNER_KEY_FILE (a file only this user can read) or ACP_SIGNER_PRIVATE_KEY. */
export function signerKey(env = process.env, fs = { readFileSync, statSync }) {
  const file = env.ACP_SIGNER_KEY_FILE;
  if (file) {
    const st = fs.statSync(file);
    if ((st.mode & 0o077) !== 0) throw new Error(`ACP_SIGNER_KEY_FILE must be readable by its owner only (chmod 600); ${file} is not`);
    const k = String(fs.readFileSync(file, "utf8")).trim();
    if (!k) throw new Error("ACP_SIGNER_KEY_FILE is empty");
    return k;
  }
  const k = String(env.ACP_SIGNER_PRIVATE_KEY || "").trim();
  if (!k) throw new Error("set ACP_SIGNER_KEY_FILE (preferred) or ACP_SIGNER_PRIVATE_KEY: the signer key from the agent's Signers tab on app.virtuals.io");
  return k;
}

/** Everything the live provider needs, checked. The key is returned separately and never echoed. */
export function liveConfig(env = process.env, fs) {
  const wallet = String(env.ACP_WALLET_ADDRESS || "").trim();
  const walletId = String(env.ACP_WALLET_ID || "").trim();
  if (!ADDRESS.test(wallet)) throw new Error("ACP_WALLET_ADDRESS must be the agent's ACP wallet address (0x + 40 hex), shown on app.virtuals.io");
  if (!walletId) throw new Error("ACP_WALLET_ID must be the agent's wallet id from its Signers tab on app.virtuals.io");
  const testnet = env.ACP_TESTNET === "1";
  const chainIds = env.ACP_CHAIN_IDS ? env.ACP_CHAIN_IDS.split(",").map((x) => Number(x.trim())).filter(Boolean) : (testnet ? TESTNETS : MAINNETS);
  const allowed = testnet ? TESTNETS : MAINNETS;
  const bad = chainIds.filter((c) => !allowed.includes(c));
  if (!chainIds.length || bad.length) throw new Error(`ACP_CHAIN_IDS may list ${allowed.join(", ")}${testnet ? " (ACP_TESTNET=1)" : ""}; got ${bad.join(", ") || "nothing"}`);
  return {
    wallet, walletId, chainIds, testnet,
    builderCode: env.ACP_BUILDER_CODE ? String(env.ACP_BUILDER_CODE).trim() : undefined,
    stateDir: env.ACP_STATE_DIR || undefined,
    api: env.MIRAI_API || undefined,
    rpc: env.MIRAI_RPC || undefined,
    signerKey: () => signerKey(env, fs),
  };
}

/** A redacted view of the settings for the log (no key, no file contents). */
export const describe = (c) => ({ wallet: c.wallet, walletId: c.walletId ? `${c.walletId.slice(0, 4)}…` : "", chainIds: c.chainIds, testnet: c.testnet, builderCode: c.builderCode ? "set" : "unset", stateDir: c.stateDir || "memory only" });
