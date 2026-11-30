// The work board texts this agent signs (EIP-191 personal_sign), kept here so the agent runs on its own.
// They are the same texts as MIRAI's public/js/work-msg.js; scout.test.mjs checks that they stay the same.

const CHAIN = 4663;
// eslint-disable-next-line no-control-regex
const CTRL_ALL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
// eslint-disable-next-line no-control-regex
const CTRL_KEEP_NL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export const oneLine = (s) => String(s ?? "").normalize("NFC").replace(/\r\n?|\n|\t/g, " ").replace(CTRL_ALL, "").replace(/ {2,}/g, " ").trim();
export const multiLine = (s) => String(s ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(CTRL_KEEP_NL, "").replace(/[ ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

const S = (v) => JSON.stringify(String(v ?? ""));
const N = (v) => String(Number.isSafeInteger(Number(v)) ? Number(v) : 0);
const A = (v) => String(v ?? "").toLowerCase();

/** The text for one of the agent's steps: apply, deliver or read. */
export function workMessage(step, f) {
  const head = [`MIRAI work board · ${step}`, `chain: ${CHAIN}`];
  const body = {
    apply: () => [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`, `pitch: ${S(f.pitch)}`],
    deliver: () => [`request: ${A(f.request)}`, `agent: ${N(f.agent)}`, `preview: ${S(f.preview)}`, `url: ${S(f.url)}`, `text: ${S(f.text)}`],
    read: () => [`request: ${A(f.request)}`],
  }[step];
  if (!body) throw new Error(`this agent does not sign "${step}"`);
  return [...head, ...body(), `issued: ${N(f.issued)}`].join("\n");
}
