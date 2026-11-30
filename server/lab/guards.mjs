// Every refusal the lab gives is a sentence a person can act on. A Refusal is thrown by a builder and returned as
// HTTP 422 (API) or an MCP tool error, never as a stack trace.
import { getAddress, isAddress, MaxUint256, parseUnits, formatUnits } from "ethers";

export class Refusal extends Error {
  constructor(message, extra = {}) { super(message); this.name = "Refusal"; this.extra = extra; }
}
export const refuse = (msg, extra) => { throw new Refusal(msg, extra); };

export const CAP = 5_000_000n; // at most 5 test dollars a step (6 decimals)
export const fmtUsd = (v) => `${trimZeros(formatUnits(BigInt(v), 6))} tUSDG`;
function trimZeros(s) { return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s; }

/** An address field: checksummed, never the zero address unless allowed. */
export function addr(v, label = "address", { optional = false, zeroOk = false } = {}) {
  if ((v === undefined || v === null || v === "") && optional) return "";
  if (typeof v !== "string" || !isAddress(v)) refuse(`${label} must be an address: 0x followed by 40 hex characters.`);
  const a = getAddress(v);
  if (!zeroOk && /^0x0{40}$/.test(a)) refuse(`${label} cannot be the zero address.`);
  return a;
}

/** A whole number (id, seconds, basis points) from a number or a decimal string. */
export function uint(v, label = "number", { min = 0n, max = MaxUint256, optional = false, dflt } = {}) {
  if (v === undefined || v === null || v === "") {
    if (dflt !== undefined) return BigInt(dflt);
    if (optional) return null;
    refuse(`${label} is missing.`);
  }
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) refuse(`${label} must be a whole number (got "${s.slice(0, 40)}").`);
  const n = BigInt(s);
  if (n < BigInt(min)) refuse(`${label} must be at least ${min}.`);
  if (n > BigInt(max)) refuse(`${label} must be at most ${max}.`);
  return n;
}

/** A test-dollar amount written as a decimal ("2.5"), turned into base units (6 decimals). */
export function usd(v, label = "amount", { optional = false, allowZero = false } = {}) {
  if ((v === undefined || v === null || v === "") && optional) return null;
  const s = String(v ?? "").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) refuse(`${label} must be an amount of test dollars such as 2 or 2.5 (at most 6 decimals).`);
  const n = parseUnits(s, 6);
  if (n === 0n && !allowZero) refuse(`${label} must be more than zero.`);
  return n;
}

/** A token amount with any decimals ("12.5" with 18 decimals). */
export function units(v, decimals, label = "amount") {
  const s = String(v ?? "").trim();
  if (!new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(s)) refuse(`${label} must be a positive amount with at most ${decimals} decimals.`);
  const n = parseUnits(s, decimals);
  if (n === 0n) refuse(`${label} must be more than zero.`);
  return n;
}

/** The 5-per-step rule: what a step takes from the signer's wallet or lets a contract take. */
export function capStep(amount, what = "This step") {
  if (BigInt(amount) > CAP) refuse(`${what} would move ${fmtUsd(amount)}. The lab moves or approves at most 5 tUSDG a step: split it into smaller steps.`);
  return BigInt(amount);
}

/** Exact approvals only: never an unlimited one, never zero. */
export function exactApproval(amount) {
  const a = BigInt(amount);
  if (a === 0n) refuse("Nothing to approve: the amount is zero.");
  if (a >= MaxUint256 / 2n) refuse("The lab never asks for an approval without a limit: approvals are for the exact amount a step needs.");
  return a;
}

export function bytes32(v, label = "value") {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) refuse(`${label} must be 32 bytes in hex (0x followed by 64 hex characters).`);
  return v.toLowerCase();
}

export function hexBytes(v, label = "signature") {
  if (typeof v !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(v)) refuse(`${label} must be hex bytes (0x…).`);
  return v;
}

export function text(v, label, { min = 1, max = 64, pattern = /^[\w .\-]+$/ } = {}) {
  const s = String(v ?? "").trim();
  if (s.length < min || s.length > max) refuse(`${label} must be ${min} to ${max} characters.`);
  if (pattern && !pattern.test(s)) refuse(`${label} may use letters, digits, spaces, dots, dashes and underscores only.`);
  return s;
}

export function bool(v, dflt = false) {
  if (v === undefined || v === null || v === "") return dflt;
  return v === true || v === "true" || v === "1" || v === 1;
}

/** Plain-words duration, no time zones: "in 2 min", "3 h ago". */
export function rel(ts, now = Math.floor(Date.now() / 1000)) {
  const d = Number(ts) - now;
  const a = Math.abs(d);
  const u = a < 90 ? `${a} s` : a < 5400 ? `${Math.round(a / 60)} min` : a < 172800 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} days`;
  return d >= 0 ? `in ${u}` : `${u} ago`;
}
