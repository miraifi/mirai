// HEY Research Lab's badge for MIRAI, served from our own origin: GET /api/badge/hey.svg.
// HEY (heyresearch.xyz) keeps an independent record of projects that build on Robinhood Chain; the badge says only what HEY
// checked (activity, last ship, Verified Builder). Our CSP allows no pictures from other sites, so the server reads the one
// fixed address below, at most once an hour, and visitors never contact HEY unless they click. If HEY cannot be read or the
// file looks wrong, the last good copy is shown for a day, then a plain label that claims nothing.
const SRC = "https://heyresearch.xyz/api/badge/miraifi-mirai?theme=dark&style=pill";
const FRESH_MS = 3600_000, RETRY_MS = 300_000, KEEP_MS = 24 * 3600_000, MAX = 64 * 1024;
const PLAIN = `<svg xmlns="http://www.w3.org/2000/svg" width="432" height="36" viewBox="0 0 432 36" role="img" aria-label="MIRAI on HEY Research Lab"><rect x="0.5" y="0.5" width="431" height="35" rx="18" fill="#0a111d" stroke="#ffffff" stroke-opacity="0.16"/><text x="20" y="22" font-family="Inter, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12" font-weight="600" fill="#eef1f6">MIRAI on HEY Research Lab</text></svg>`;

// a picture only: one svg, no scripts, no event handlers, no embedded pages, nothing loaded from another address
export function cleanBadge(t) {
  if (typeof t !== "string" || t.length > MAX || !/^\s*<svg[\s>]/.test(t) || !/<\/svg>\s*$/.test(t)) return false;
  if (/<(script|foreignObject|iframe|style|a|use|animate|set|handler)\b/i.test(t) || /<[!?]/.test(t) || /\son[a-z]+\s*=/i.test(t)) return false;
  return [...t.matchAll(/\b(?:xlink:)?(?:href|src)\s*=\s*["']([^"']*)/gi)].every((m) => /^data:image\/(png|jpeg|webp);base64,/.test(m[1])) && !/url\(\s*["']?\s*(?!#)/i.test(t);
}

let good = null, goodAt = 0, triedAt = 0, busy = null;
async function read(fetcher, now) {
  triedAt = now;
  try {
    const r = await fetcher(SRC, { signal: AbortSignal.timeout(6000), redirect: "error", headers: { accept: "image/svg+xml" } });
    const t = r.ok && /^image\/svg\+xml/.test(r.headers.get("content-type") || "") ? await r.text() : "";
    if (cleanBadge(t)) { good = t; goodAt = now; }
  } catch {}
}
export async function heyBadge({ fetcher = fetch, now = Date.now() } = {}) {
  if (now - goodAt > FRESH_MS && now - triedAt > RETRY_MS) busy ||= read(fetcher, now).finally(() => { busy = null; });
  if (busy && !good) await busy;
  return good && now - goodAt < KEEP_MS ? good : PLAIN;
}
export const badgeHeaders = {
  "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=1800", "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
};
