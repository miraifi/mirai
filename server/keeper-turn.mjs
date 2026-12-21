// Several loops send from the one keeper key (vaults, price posts, the fee splitter, defaults). They take turns, one
// transaction at a time until it is mined: two sends at once would pick the same nonce and one of them would be lost.
let last = Promise.resolve();
export const inTurn = (fn) => { const r = last.then(fn, fn); last = r.catch(() => {}); return r; };

/** An estimate with room to spare. The bare estimate is the least that works at that moment, and a call that passes only
 *  63/64 of its gas on can still run dry with it: the stock swap of 21 Dec 2026, 14:33 UTC failed that way. */
export const roomy = (gas) => (BigInt(gas) * 13n) / 10n + 10_000n;

/** Send with that room and wait. A transaction that was mined but failed comes back with its receipt, not as an error. */
export async function sendRoomy(w, tx, ms = 120_000) {
  const t = await w.sendTransaction({ ...tx, gasLimit: tx.gasLimit || roomy(await w.estimateGas(tx)) });
  try { return { tx: t, rc: await t.wait(1, ms) }; } catch (e) { if (e.receipt) return { tx: t, rc: e.receipt }; throw e; }
}
