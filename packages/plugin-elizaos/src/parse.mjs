// What an action reads from a chat message: agent and loan ids, an amount of USDG, a term, an address.
// Links, code blocks, inline code and anything in braces are taken out first, wherever they stand, so a number inside
// a URL's path or query, a pasted JSON object or an example block is never read as an id, an amount or an address.

const WORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fourteen: 14, thirty: 30 };

export function cleanText(text) {
  let s = String(text ?? "");
  s = s.replace(/```[\s\S]*?(?:```|$)/g, " ");          // fenced blocks, an unclosed one runs to the end
  s = s.replace(/`[^`\n]*`?/g, " ");                      // inline code
  for (let i = 0; i < 10 && /\{[^{}]*\}/.test(s); i++) s = s.replace(/\{[^{}]*\}/g, " ");
  s = s.replace(/\{[\s\S]*$/, " ");                       // an object that never closes
  s = s.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").replace(/\bwww\.\S+/gi, " ");
  return s;
}

const n = (x) => (x == null ? null : Number(x));

/** The loan id the message names ("loan 12", "loan #12", "loan id 12"), or null. */
export function loanIdOf(text) {
  const m = cleanText(text).match(/\bloan\s*(?:id\s*)?(?:no\.?\s*|number\s*)?#?\s*(\d{1,9})\b/i);
  return m ? n(m[1]) : null;
}

/** The agent id the message names ("agent #25754", "agent 25754", "#25754"), never a loan's number, or null. */
export function agentIdOf(text) {
  const s = cleanText(text).replace(/\bloan\s*(?:id\s*)?(?:no\.?\s*|number\s*)?#?\s*\d{1,9}\b/gi, " ");
  const m = s.match(/\bagent\s*(?:id\s*)?(?:no\.?\s*|number\s*)?#?\s*(\d{1,9})\b/i) || s.match(/(?:^|[^\w&])#(\d{1,9})\b/) || s.match(/\berc-?8004\s*(?:id\s*)?#?\s*(\d{1,9})\b/i);
  return m ? n(m[1]) : null;
}

/** The loan term in days ("for 14 days", "7-day", "a week"), or null. */
export function daysOf(text) {
  const s = cleanText(text);
  const m = s.match(/\b(\d{1,3})\s*-?\s*days?\b/i);
  if (m) return n(m[1]);
  const w = s.match(/\b(one|two|three|four|five|six|seven|ten|fourteen|thirty)\s*-?\s*days?\b/i);
  if (w) return WORD[w[1].toLowerCase()];
  if (/\b(?:a|one)\s+week\b/i.test(s)) return 7;
  if (/\btwo\s+weeks\b/i.test(s)) return 14;
  return null;
}

/**
 * The amount of USDG the message names, as the decimal string it wrote ("5 USDG", "$12.5", "borrow 5"), or null.
 * Ids, loan numbers, terms and addresses are taken out first. More than 6 decimals answers { error }.
 */
export function amountOf(text) {
  const s = cleanText(text)
    .replace(/\b0x[0-9a-fA-F]+\b/g, " ")
    .replace(/\b(?:loan|agent|erc-?8004)\s*(?:id\s*)?(?:no\.?\s*|number\s*)?#?\s*\d+\b/gi, " ")
    .replace(/#\d+/g, " ")
    .replace(/\b\d{1,3}\s*-?\s*days?\b/gi, " ");
  const m = s.match(/(\d+(?:\.\d+)?)\s*(?:usdg|usdc|usd|dollars?)\b/i) || s.match(/\$\s*(\d+(?:\.\d+)?)/) || s.match(/\b(?:borrow|quote|loan of|for)\s+(\d+(?:\.\d+)?)\b/i);
  if (!m) return null;
  if ((m[1].split(".")[1] || "").length > 6) return { error: `${m[1]} has more than 6 decimals; USDG counts in millionths` };
  return m[1];
}

/** The one address the message names, or null; two different ones answer { error } rather than a guess. */
export function addressOf(text) {
  const all = [...new Set((cleanText(text).match(/\b0x[0-9a-fA-F]{40}\b/g) || []).map((a) => a.toLowerCase()))];
  if (all.length > 1) return { error: "the message names more than one address" };
  return all.length ? cleanText(text).match(new RegExp(all[0], "i"))[0] : null;
}

export const isAddress = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
