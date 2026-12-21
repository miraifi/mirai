// How much to lock for a loan, in whole units and with no floats that matter. Pure, so tools/quick-math.test.mjs can
// check it. The vaults do their own sums on chain; this only picks an amount they will accept, with 10% to spare so
// that a small dip between two signatures does not stop the loan.
const SPARE = 110n;                       // percent of what the vault asks for
const STEP = 5_000_000n;                  // lines come in steps of 5 USDG
const up = (a, b) => (a + b - 1n) / b;
/** Round up to `digits` significant digits: 2,031,447.23 becomes 2,040,000 with three. */
export function tidy(units, digits) {
  const s = String(units); if (s.length <= digits) return units;
  const m = 10n ** BigInt(s.length - digits);
  return up(units, m) * m;
}
/** A line that holds `amount6`: up to the next 5 USDG, and never under the vault's smallest line. */
export function lineFor(amount6, min6 = STEP) { const l = up(BigInt(amount6), STEP) * STEP; return l < BigInt(min6) ? BigInt(min6) : l; }
/** $MIRAI to stake. seat = /api/seat2: price.lending is USDG units times 1e12 per token, cover in basis points. */
export function seatLock(amount6, seat) {
  const line = lineFor(amount6, seat.minLine), px = BigInt(seat.price?.lending || 0);
  if (px <= 0n) return { line, units: 0n, worth6: 0n };
  const one = 10n ** BigInt(seat.decimals) * 10n ** 12n;
  const units = tidy(up(line * BigInt(seat.cover) * SPARE * one, 10_000n * 100n * px), 3);
  return { line, units, worth6: (units * px) / one };
}
/** Stock tokens to lock. row = one of /api/stocks: price in dollars, ltv in percent. */
export function stockLock(amount6, row) {
  const line = lineFor(amount6), dec = Number(row.decimals || 18), px = BigInt(Math.round(Number(row.price || 0) * 1e8));
  if (px <= 0n || !(row.ltv > 0)) return { line, units: 0n, worth6: 0n };
  const units = tidy(up(line * SPARE * 100n * 10n ** BigInt(dec) * 100n, BigInt(row.ltv) * 100n * px), 4);
  return { line, units, worth6: (units * px) / (10n ** BigInt(dec) * 100n) };
}
/** The open stock tokens in the order a wallet should see them: what it holds first, then the ones that take the least to lock. */
export const byEase = (rows) => [...rows].sort((a, b) => (b.worth || 0) - (a.worth || 0) || b.ltv - a.ltv || a.symbol.localeCompare(b.symbol));
/** Of the ways that are open, the one that takes the least to lock (`worth6`), or "". */
export const least = (ways, p) => ways.filter((k) => p[k] && !p[k].stop && p[k].units > 0n).sort((a, b) => (p[a].worth6 < p[b].worth6 ? -1 : 1))[0] || "";
/** The pool's fee: feeBps for 30 days, by the second, rounded up. */
export const feeFor = (amount6, days, feeBps = 100) => up(BigInt(amount6) * BigInt(feeBps) * BigInt(Math.round(days * 86400)), 10_000n * 2_592_000n);
/** Why this vault cannot open the line now, or "". `free6` and the caps are what the vault says it has left. */
export function seatStop(line6, seat, now) {
  const l = BigInt(line6);
  if (Number(seat.free) < Number(seat.minLine)) return "dry";
  if (seat.breaker) return "paused";
  if (!seat.price?.live) return "price";
  if (seat.mayOpenAt && now < seat.mayOpenAt) return "wait";
  if (l > BigInt(seat.line1)) return "big";
  if (l > BigInt(seat.free) || l > BigInt(seat.room?.depth ?? seat.free)) return "room";
  if (l > BigInt(seat.room?.open ?? l)) return "week";
  return "";
}
