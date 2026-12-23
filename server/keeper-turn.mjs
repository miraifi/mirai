// Several loops send from the one keeper key (vaults, price posts, the fee splitter, defaults). They take turns, one
// transaction at a time until it is mined: two sends at once would pick the same nonce and one of them would be lost.
let last = Promise.resolve();
export const inTurn = (fn) => { const r = last.then(fn, fn); last = r.catch(() => {}); return r; };

/** An estimate with room to spare. The bare estimate is the least that works at that moment, and a call that passes only
 *  63/64 of its gas on can still run dry with it: the stock swap of 21 Dec 2026, 14:33 UTC failed that way. */
export const roomy = (gas) => (BigInt(gas) * 13n) / 10n + 10_000n;

// Nonce watch (22 Dec 2026, from the internal review). The keeper key also posts the push oracle's price, keeps the seat
// market and operates the vaults, so a stolen copy could act without us. Every send through here notes the next nonce
// this server expects; a check run in turn (so no send of ours is in flight) counts any nonce past it as a stranger's.
export const sentNonce = new Map(); // address (lower case) → the nonce after this server's last send
export function noteSent(addr, nonce) {
  if (!addr || !Number.isInteger(nonce)) return;
  const k = String(addr).toLowerCase();
  sentNonce.set(k, Math.max(sentNonce.get(k) ?? 0, nonce + 1));
}
/** How many transactions the key sent that this server did not, given the chain's nonce; the first look only records it. */
export function strayCount(addr, chainNonce) {
  const k = String(addr).toLowerCase(), known = sentNonce.get(k);
  if (known == null) { sentNonce.set(k, chainNonce); return 0; }
  if (chainNonce <= known) return 0; // a lagging node, or a send of ours not mined yet: never lowered
  sentNonce.set(k, chainNonce);
  return chainNonce - known;
}

/** Send with that room and wait. A transaction that was mined but failed comes back with its receipt, not as an error. */
export async function sendRoomy(w, tx, ms = 120_000) {
  const t = await w.sendTransaction({ ...tx, gasLimit: tx.gasLimit || roomy(await w.estimateGas(tx)) });
  noteSent(t.from, t.nonce);
  try { return { tx: t, rc: await t.wait(1, ms) }; } catch (e) { if (e.receipt) return { tx: t, rc: e.receipt }; throw e; }
}
