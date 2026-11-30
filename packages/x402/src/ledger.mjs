// Where a payer keeps what it signed, so the daily cap holds across calls (and across restarts with a file).
// An entry: { nonce, at, amount (atomic string), url, payTo, validBefore, status, tx? }
// status: "pending" (signed, answer not back yet), "paid", "refused" (the seller answered 402 again),
//         "unknown" (an error after signing), "void" (refused, expired, and confirmed unused on chain).
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export const DAY_SECONDS = 86400;

export function memoryLedger(initial = []) {
  let list = initial.slice();
  return { async load() { return list.slice(); }, async save(next) { list = next.slice(); } };
}

export function fileLedger(path) {
  return {
    async load() {
      try { const j = JSON.parse(await readFile(path, "utf8")); return Array.isArray(j) ? j : []; } catch { return []; }
    },
    async save(next) {
      await mkdir(dirname(path), { recursive: true }).catch(() => {});
      await writeFile(path + ".tmp", JSON.stringify(next));
      await rename(path + ".tmp", path);
    },
  };
}

// Atomic USDG counted against the cap in the 24 hours before `now`. Everything signed counts except a void entry:
// an authorization the seller refused can still be settled by it until it expires, so it counts until then.
export function spentInWindow(entries, now, windowSeconds = DAY_SECONDS) {
  let sum = 0n;
  for (const e of entries) if (e.at > now - windowSeconds && e.status !== "void") sum += BigInt(e.amount || 0);
  return sum;
}

export const prune = (entries, now, keepSeconds = 2 * DAY_SECONDS) => entries.filter((e) => e.at > now - keepSeconds).slice(-5000);
