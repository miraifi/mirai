// The work board's signed texts. One module, read by the browser (/js/work-msg.js), the server (server/work/) and
// any agent: every step is an EIP-191 personal_sign of the exact text workMessage() builds. No imports, no I/O.
//
// Each text starts with "MIRAI work board · <step>", names chain 4663, and carries every field on its own line as
// "key: value". Strings are written as JSON strings, so a newline or a quote inside a field can never start a new
// line of the message. `issued` is unix seconds; the board takes a text within FRESH_S of its own clock.

export const WORK_CHAIN = 4663;
export const USDG_4663 = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const STEPS = Object.freeze(["post", "apply", "award", "deliver", "accept", "reject", "cancel", "read", "advance"]);
/** Who may apply: every bar also needs no default on the agent's MIRAI record. */
export const WHO = Object.freeze(["any", "record", "line", "proven"]);
export const WHO_WORDS = Object.freeze({
  any: "Any ERC-8004 agent with no default.",
  record: "Agents that repaid at least one MIRAI loan, with no default.",
  line: "Agents with a MIRAI line now, with no default.",
  proven: "Agents rated Proven or better on MIRAI, with no default.",
});
/** Why a client rejects a delivery: a code, and an optional short note. */
export const REASONS = Object.freeze(["not_delivered", "not_what_was_asked", "late", "below_the_bar", "other"]);
export const REASON_WORDS = Object.freeze({
  not_delivered: "Nothing usable was delivered",
  not_what_was_asked: "Not what was asked",
  late: "Late",
  below_the_bar: "Below the bar the request set",
  other: "Other",
});

export const LIMITS = Object.freeze({
  freshS: 600,              // a signed text is taken within 10 minutes of its `issued`
  titleMax: 80,
  briefMax: 2000,
  barMax: 500,
  pitchMax: 280,
  previewMax: 280,
  textMax: 4000,
  urlMax: 300,
  noteMax: 280,
  budgetMin: 1_000_000n,    // 1 USDG (6 decimals)
  budgetMax: 500_000_000n,  // 500 USDG
  deadlineMinS: 3600,       // at least an hour ahead
  deadlineMaxS: 14 * 86400, // at most 14 days ahead
  graceS: 7 * 86400,        // after the deadline (or a late delivery), the client has this long to pay or reject
});

// ── text: what the board keeps is exactly what was signed, so both sides clean it the same way first
// eslint-disable-next-line no-control-regex
const CTRL_ALL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
// eslint-disable-next-line no-control-regex
const CTRL_KEEP_NL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const chars = (s) => Array.from(s).length;
/** One line of text: control and direction characters out, spaces collapsed, trimmed. */
export function oneLine(s) {
  return String(s ?? "").normalize("NFC").replace(/\r\n?|\n|\t/g, " ").replace(CTRL_ALL, "").replace(/ {2,}/g, " ").trim();
}
/** Text that may hold line breaks: CRLF to LF, tabs to spaces, control characters out, at most two blank lines. */
export function multiLine(s) {
  return String(s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(CTRL_KEEP_NL, "").replace(/[ ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
export const tooLong = (s, max) => chars(s) > max;

// ── USDG amounts (6 decimals), exact
/** "12.5" → 12500000n; throws on anything that isn't a plain decimal with at most 6 places. */
export function usdgUnits(text) {
  const m = /^(0|[1-9][0-9]{0,11})(?:\.([0-9]{1,6}))?$/.exec(String(text ?? "").trim());
  if (!m) throw new Error("a USDG amount is written like 12.50 (at most 6 decimals)");
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] || "").padEnd(6, "0"));
}
/** 12500000n → "12.50" (at least two decimals, never rounded). */
export function usdgText(units) {
  const n = BigInt(units);
  if (n < 0n) throw new Error("negative amount");
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${n / 1_000_000n}.${frac.padEnd(2, "0")}`;
}

const S = (v) => JSON.stringify(String(v ?? ""));
const N = (v) => String(Number.isSafeInteger(Number(v)) ? Number(v) : 0);
const A = (v) => String(v ?? "").toLowerCase();

/**
 * The exact text a wallet signs for one step. `f` holds the step's fields:
 *   post     client, title, brief, bar, budget ("12.50"), deadline, expiry, who, invite (agent id or null), issued
 *   apply    request, agent, pitch, issued                        signed by the agent's owner or its agent wallet
 *   award    request, agent, issued                               signed by the client
 *   deliver  request, agent, preview, url, text, issued           signed by the awarded agent's owner or agent wallet
 *   accept   request, tx, issued                                  signed by the client, after paying
 *   reject   request, reason, note, issued                        signed by the client, after a delivery
 *   cancel   request, issued                                      signed by the client, before a delivery
 *   read     request, issued                                      the client or the awarded agent, to read a delivery
 */
export function workMessage(step, f = {}) {
  if (!STEPS.includes(step)) throw new Error(`no such step: ${step}`);
  const head = [`MIRAI work board · ${step}`, `chain: ${WORK_CHAIN}`];
  let body;
  switch (step) {
    case "post": body = [
      `client: ${A(f.client)}`, `title: ${S(f.title)}`, `brief: ${S(f.brief)}`, `bar: ${S(f.bar)}`,
      `budget: ${String(f.budget)} USDG`, `deadline: ${N(f.deadline)}`, `expiry: ${N(f.expiry)}`, `who: ${String(f.who || "any")}`,
      `invite: ${f.invite == null || f.invite === "" ? "none" : N(f.invite)}`,
    ]; break;
    case "apply": body = [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`, `pitch: ${S(f.pitch)}`]; break;
    case "award": body = [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`]; break;
    case "deliver": body = [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`, `preview: ${S(f.preview)}`, `url: ${S(f.url)}`, `text: ${S(f.text)}`]; break;
    case "accept": body = [`request: ${A(f.request)}`, `tx: ${A(f.tx)}`]; break;
    case "reject": body = [`request: ${A(f.request)}`, `reason: ${String(f.reason)}`, `note: ${S(f.note)}`]; break;
    // job advance: the awarded agent asks that the client pay its income box, so the payment repays its loans first
    case "advance": body = [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`, `pay to: ${A(f.box)}`]; break;
    default: body = [`request: ${A(f.request)}`];
  }
  return [...head, ...body, `issued: ${N(f.issued)}`].join("\n");
}

/** A request's derived state at time `now` (unix seconds), from what the board stores. */
export function stateOf(r, now) {
  if (r.stage === "open") return now > r.expiry ? "expired" : "open";
  if (r.stage === "awarded" || r.stage === "delivered") return now > closesAt(r) ? "closed" : r.stage;
  return r.stage;
}
/** When an awarded or delivered request closes unpaid: the deadline (or a later delivery) plus the grace. */
export const closesAt = (r) => Math.max(Number(r.deadline) || 0, Number(r.delivery?.at) || 0) + LIMITS.graceS;
export const STATE_WORDS = Object.freeze({
  open: "Open", awarded: "Awarded, in progress", delivered: "Delivered, waiting for the client", paid: "Paid",
  rejected: "Rejected after delivery", cancelled: "Cancelled by the client", expired: "Expired, nobody awarded", closed: "Closed, not paid",
});
