// Checks a payment on chain from its receipt: USDG Transfer logs from the client to the agent's payment wallet, in a
// successful transaction mined after the award. A plain transfer is sent by the client itself; an x402 payment is an
// EIP-3009 transferWithAuthorization that a facilitator sends for the client, so its Transfer log still names the
// client as `from` and the token also logs AuthorizationUsed(client, nonce). Nothing here reads the network.
import { id as topicOf, getAddress, zeroPadValue } from "ethers";

export const TRANSFER = topicOf("Transfer(address,address,uint256)");
export const AUTH_USED = topicOf("AuthorizationUsed(address,bytes32)");
const topicAddr = (a) => zeroPadValue(getAddress(a), 32).toLowerCase();
const lc = (s) => String(s || "").toLowerCase();

export const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * receipt: { status, from, blockNumber, logs: [{ address, topics, data }] } (an ethers TransactionReceipt works)
 * blockTime: the block's unix time. Returns { ok: true, amount (units, bigint), kind: "transfer" | "x402", at } or
 * { ok: false, error }.
 */
export function checkPayment({ receipt, blockTime, usdg, client, payTo, minUnits, notBefore }) {
  if (!receipt) return { ok: false, error: "no such transaction on Robinhood Chain yet (not mined, or another chain)" };
  if (Number(receipt.status) !== 1) return { ok: false, error: "that transaction failed on chain" };
  if (notBefore && blockTime && blockTime < notBefore) return { ok: false, error: "that transaction is older than the award" };
  const token = lc(usdg), from = topicAddr(client), to = topicAddr(payTo);
  let amount = 0n, auth = false;
  for (const l of receipt.logs || []) {
    if (lc(l.address) !== token) continue;
    const t = (l.topics || []).map(lc);
    if (t[0] === TRANSFER && t[1] === from && t[2] === to) { try { amount += BigInt(l.data); } catch {} }
    if (t[0] === AUTH_USED && t[1] === from) auth = true;
  }
  if (amount === 0n) return { ok: false, error: "no USDG moved from the client to the agent's payment wallet in that transaction" };
  if (amount < BigInt(minUnits)) return { ok: false, error: "the USDG paid is less than the budget", amount };
  // a smart account or a relayer may send a plain transfer for the client: only EIP-3009's log marks x402
  const kind = auth ? "x402" : "transfer";
  return { ok: true, amount, kind, at: blockTime || 0 };
}
