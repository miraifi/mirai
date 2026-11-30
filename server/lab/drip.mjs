// The lab's test-ETH drip. It sends a little test ETH on the lab's chain to a wallet that signs the drip message,
// within daily caps (one per wallet, a few per IP, a total per day). Off unless LAB_DRIP_KEY_FILE names a file that
// holds a private key (0x + 64 hex, or JSON { "privateKey": … }); the key is read once and never logged or returned.
// Never on mainnet.
// Env: LAB_DRIP_KEY_FILE, LAB_DRIP_WEI (default 0.002 ETH), LAB_DRIP_DAILY (default 200), LAB_DRIP_PER_IP (default 3).
import { readFileSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Wallet, verifyMessage, getAddress, isAddress, formatEther } from "ethers";
import { labConfig, TESTNET, LOCAL } from "./config.mjs";
import { getProvider } from "./chain.mjs";
import { Refusal } from "./guards.mjs";

const DAY = 86400;
let key = null, file = "", state = { day: 0, total: 0, byAddress: {}, byIp: {} }, queue = Promise.resolve();
const opts = { wei: 2_000_000_000_000_000n, daily: 200, perIp: 3 };

export async function initDrip(dataDir, env = process.env) {
  key = null;
  opts.wei = BigInt(env.LAB_DRIP_WEI || "2000000000000000");
  opts.daily = Number(env.LAB_DRIP_DAILY || 200);
  opts.perIp = Number(env.LAB_DRIP_PER_IP || 3);
  if (env.LAB_DRIP_KEY_FILE) {
    try {
      const raw = readFileSync(env.LAB_DRIP_KEY_FILE, "utf8").trim();
      let k = raw;
      if (raw.startsWith("{")) { try { k = String(JSON.parse(raw).privateKey || ""); } catch { k = ""; } }
      if (/^0x[0-9a-fA-F]{64}$/.test(k)) key = k;
      else console.warn("[lab] drip off: the key file does not hold a 0x-prefixed 32-byte hex key");
    } catch { console.warn("[lab] drip off: the key file cannot be read"); }
  }
  file = dataDir ? join(dataDir, "lab-drip.json") : "";
  if (file) { try { state = { ...state, ...JSON.parse(await readFile(file, "utf8")) }; } catch {} }
}

export const dripMessage = (address, issuedAt, chainId) => `MIRAI Lab drip\nchain: ${chainId}\naddress: ${String(address).toLowerCase()}\nissued: ${issuedAt}`;

function chainOk() {
  const c = labConfig();
  return c.chainId === TESTNET || (c.local && c.chainId === LOCAL);
}
export function dripEnabled() { return Boolean(key) && chainOk() && labConfig().writable; }

function prune(nowS) {
  const today = Math.floor(nowS / DAY);
  if (state.day !== today) { state.day = today; state.total = 0; }
  for (const [a, t] of Object.entries(state.byAddress)) if (nowS - t >= DAY) delete state.byAddress[a];
  for (const [ip, list] of Object.entries(state.byIp)) { const l = list.filter((t) => nowS - t < DAY); if (l.length) state.byIp[ip] = l; else delete state.byIp[ip]; }
}

export function dripStatus(address) {
  const c = labConfig();
  const nowS = Math.floor(Date.now() / 1000);
  prune(nowS);
  const a = address && isAddress(address) ? getAddress(address).toLowerCase() : "";
  return {
    enabled: dripEnabled(), chainId: c.chainId, amountEth: formatEther(opts.wei), perWalletPerDay: 1, perIpPerDay: opts.perIp, dailyTotal: opts.daily, usedToday: state.total,
    message: a ? dripMessage(a, nowS, c.chainId) : dripMessage("<your address, lower case>", "<unix seconds now>", c.chainId), issuedAt: nowS,
    nextForWallet: a && state.byAddress[a] ? state.byAddress[a] + DAY : null,
    words: dripEnabled() ? `Sign the message with your wallet to get ${formatEther(opts.wei)} test ETH, once a day per wallet.` : "The drip is off on this server: bring a little test ETH from another testnet faucet.",
  };
}

/** Checks the signed request and the caps; sends test ETH. Throws Refusal with words. */
export async function drip({ address, issuedAt, signature }, ip = "?") {
  if (!dripEnabled()) throw new Refusal("The drip is off on this server.", { status: 503 });
  if (!address || !isAddress(address)) throw new Refusal("address must be your wallet address.");
  const a = getAddress(address);
  const t = Number(issuedAt), nowS = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(t) || Math.abs(nowS - t) > 600) throw new Refusal("The signed message is too old or from the future: sign a fresh one (it is valid for 10 minutes).");
  let signer = "";
  try { signer = verifyMessage(dripMessage(a, t, labConfig().chainId), String(signature || "")); } catch {}
  if (signer !== a) throw new Refusal("The signature does not match: sign the drip message with the wallet that asks.");
  const run = async () => {
    prune(nowS);
    const k = a.toLowerCase();
    if (state.byAddress[k]) throw new Refusal(`This wallet had its drip today. Next one from ${state.byAddress[k] + DAY}.`, { status: 429 });
    if ((state.byIp[ip] || []).length >= opts.perIp) throw new Refusal("This network asked for its drips today already.", { status: 429 });
    if (state.total >= opts.daily) throw new Refusal("The drip gave its daily total. Try again tomorrow.", { status: 429 });
    const p = getProvider();
    const bal = await p.getBalance(a);
    if (bal >= opts.wei * 5n) throw new Refusal(`This wallet already holds ${formatEther(bal)} test ETH, enough for many steps.`);
    const w = new Wallet(key, p);
    const tx = await w.sendTransaction({ to: a, value: opts.wei });
    state.byAddress[k] = nowS;
    (state.byIp[ip] ||= []).push(nowS);
    state.total += 1;
    if (file) { await mkdir(join(file, ".."), { recursive: true }).catch(() => {}); await writeFile(file, JSON.stringify(state)).catch(() => {}); }
    return { sent: formatEther(opts.wei), to: a, hash: tx.hash, words: `Sent ${formatEther(opts.wei)} test ETH. It arrives in the next block.` };
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}
