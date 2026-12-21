// Several loops send from the one keeper key (vaults, price posts, the fee splitter, defaults). They take turns, one
// transaction at a time until it is mined: two sends at once would pick the same nonce and one of them would be lost.
let last = Promise.resolve();
export const inTurn = (fn) => { const r = last.then(fn, fn); last = r.catch(() => {}); return r; };
