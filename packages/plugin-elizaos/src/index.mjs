// @miraifi/plugin-elizaos: MIRAI for elizaOS agents. Six actions and one provider over @miraifi/sdk:
// check an ERC-8004 agent, its MIRAI Score, its record, quote a loan, and prepare (never send) a borrow or a repayment.
// The plugin holds no key and signs nothing: a prepared transaction is for the agent owner's own wallet.
// Every action answers in words, through the callback and as the action's result text.
import * as defaultSdk from "@miraifi/sdk";
import { checkWords, scoreWords, recordWords, quoteWords, usdg, when, plural } from "./words.mjs";
import { agentIdOf, loanIdOf, amountOf, daysOf, addressOf, isAddress } from "./parse.mjs";

export const SETTINGS = Object.freeze({
  MIRAI_API: "MIRAI API base URL (default https://miraifi.family)",
  MIRAI_RPC: "Robinhood Chain RPC for quotes and loan reads (default the public node)",
  MIRAI_AGENT_ID: "This agent's own ERC-8004 id, for the MIRAI_OWN_RECORD provider (optional)",
  MIRAI_RECEIVER: "The address a prepared borrow sends USDG to; when set, an address in a message never replaces it (optional)",
  MIRAI_PAYER: "The payer address a prepared repayment checks the USDG allowance of (optional)",
});

const textOf = (message) => String(message?.content?.text ?? "");
const short = (e) => String(e?.shortMessage || e?.reason || e?.message || e).replace(/\s+/g, " ").slice(0, 240);

/** A setting from the agent's character (runtime.getSetting), else the process environment. */
export function settingOf(runtime, key, env = process.env) {
  const v = typeof runtime?.getSetting === "function" ? runtime.getSetting(key) : undefined;
  const s = v === undefined || v === null || v === "" ? env[key] : v;
  return s === undefined || s === null || String(s).trim() === "" ? undefined : String(s).trim();
}

/** An integer parameter the elizaOS 2 planner extracted, if it is one. */
const param = (options, key) => {
  const v = options?.parameters?.[key];
  return v === undefined || v === null || v === "" ? undefined : v;
};
const idParam = (options, key) => {
  const v = param(options, key);
  const x = Number(v);
  return v !== undefined && Number.isInteger(x) && x >= 0 ? x : undefined;
};

/** Builds the plugin. `sdk` replaces @miraifi/sdk (tests); `env` replaces process.env. */
export function createMiraiPlugin({ sdk = defaultSdk, env = process.env } = {}) {
  const d = sdk.DEPLOYMENTS[sdk.CHAIN_ID || 4663];
  const perRuntime = new WeakMap();
  function miraiOf(runtime) {
    const key = runtime && typeof runtime === "object" ? runtime : perRuntime;
    if (!perRuntime.has(key)) {
      const apiUrl = settingOf(runtime, "MIRAI_API", env) || d.api;
      let client = null;
      perRuntime.set(key, {
        site: apiUrl.replace(/\/+$/, ""),
        api: sdk.api(apiUrl),
        client: () => (client ||= new sdk.MiraiClient({ apiUrl, rpcUrl: settingOf(runtime, "MIRAI_RPC", env) })),
        cache: new Map(),
      });
    }
    return perRuntime.get(key);
  }

  /** Answer through the callback and as the action's result. */
  async function answer(callback, action, success, text, data = {}) {
    if (typeof callback === "function") await callback({ text, actions: [action] });
    return { success, text, values: { miraiAnswer: text }, data: { actionName: action, ...data } };
  }

  const agentFrom = (message, options) => idParam(options, "agentId") ?? agentIdOf(textOf(message));
  const askAgent = "Which agent? Give its ERC-8004 id on Robinhood Chain, for example agent #25754.";
  const readAction = ({ name, similes, description, keywords, call, words, example }) => ({
    name, similes, description,
    parameters: [{ name: "agentId", description: "The agent's ERC-8004 id on Robinhood Chain", required: true, schema: { type: "integer", minimum: 0 } }],
    validate: async (_runtime, message) => keywords.test(textOf(message)),
    handler: async (runtime, message, _state, options, callback) => {
      const id = agentFrom(message, options);
      if (id == null) return answer(callback, name, false, askAgent);
      const m = miraiOf(runtime);
      try {
        return answer(callback, name, true, words(await call(m, id), m), { agentId: id });
      } catch (e) {
        if (e?.status === 404) return answer(callback, name, true, `Agent #${id} is not known to MIRAI: no ERC-8004 identity or MIRAI record was found for it on Robinhood Chain.`, { agentId: id });
        return answer(callback, name, false, `MIRAI could not be read for agent #${id}: ${short(e)}`, { agentId: id });
      }
    },
    examples: [example],
  });

  const checkAgent = readAction({
    name: "MIRAI_CHECK_AGENT",
    similes: ["CHECK_AGENT_CREDIT", "AGENT_REPAYMENT_RECORD", "IS_AGENT_TRUSTWORTHY"],
    description: "Check whether an ERC-8004 agent on Robinhood Chain has repaid real money on MIRAI (loans repaid, late repayments, any default, its line and debt) before paying, hiring or trusting it. Needs the agent id, as #25754.",
    keywords: /\b(check|trust|reliab|repa(id|y)|default|credit|record|safe|vet)\w*/i,
    call: (m, id) => m.api.check(id),
    words: (r, m) => checkWords(r, m.site),
    example: [
      { name: "{{name1}}", content: { text: "Before we pay it, check agent #25754 on MIRAI." } },
      { name: "{{agentName}}", content: { text: "Agent #25754 on MIRAI: 1 loan repaid (5.023334 USDG), 0 late repayments, never defaulted.", actions: ["MIRAI_CHECK_AGENT"] } },
    ],
  });

  const agentScore = readAction({
    name: "MIRAI_AGENT_SCORE",
    similes: ["MIRAI_SCORE", "AGENT_CREDIT_SCORE", "AGENT_TRUST_SCORE"],
    description: "Read an agent's MIRAI Score (0 to 1000) and floor, every component with its reason, penalties, and what the next floor needs. Points come only from money someone else put at risk on the agent, repaid on time. Needs the agent id.",
    keywords: /\b(score|floor|rating|rank)\w*/i,
    call: (m, id) => m.api.score(id),
    words: (s) => scoreWords(s),
    example: [
      { name: "{{name1}}", content: { text: "What is agent #25754's MIRAI Score?" } },
      { name: "{{agentName}}", content: { text: "MIRAI Score of agent #25754: 8 of 1000, floor \"footing\".", actions: ["MIRAI_AGENT_SCORE"] } },
    ],
  });

  const agentRecord = readAction({
    name: "MIRAI_AGENT_RECORD",
    similes: ["MIRAI_RECORD", "AGENT_LOANS", "AGENT_CREDIT_LINE"],
    description: "Read an agent's MIRAI record: its line, what it owes and has available, its backer, and every loan with its due date; for an overdue loan, when its grace ends. Needs the agent id.",
    keywords: /\b(record|loans?|line|backer|owe[sd]?|due|history|overdue)\b/i,
    call: (m, id) => m.api.agentRecord(id),
    words: (r) => recordWords(r),
    example: [
      { name: "{{name1}}", content: { text: "Show agent #25754's MIRAI loans and line." } },
      { name: "{{agentName}}", content: { text: "Agent #25754: line 25 USDG, owed 5 USDG, available 20 USDG. Loan #2 is due 2026-12-14 15:00 UTC.", actions: ["MIRAI_AGENT_RECORD"] } },
    ],
  });

  /** The agent, amount and term of a loan, from the planner's parameters or the message's own words. */
  function loanTerms(message, options) {
    const text = textOf(message);
    const agentId = agentFrom(message, options);
    const a = param(options, "amount") ?? amountOf(text);
    const daysRaw = param(options, "days") ?? daysOf(text);
    if (a && typeof a === "object" && a.error) return { error: `Nothing was prepared: ${a.error}.` };
    const amount = a == null ? null : String(a).trim();
    const days = daysRaw == null ? null : Number(daysRaw);
    if (agentId == null) return { error: askAgent };
    if (!amount || !/^\d+(\.\d{1,6})?$/.test(amount)) return { error: 'How much USDG? Say an amount such as "5 USDG" (at most 6 decimals).' };
    if (!Number.isInteger(days) || days < 1 || days > 30) return { error: 'For how many days? Say a whole number of days from 1 to 30, such as "for 14 days".' };
    return { agentId, amount, days };
  }

  const quoteLoan = {
    name: "MIRAI_QUOTE_LOAN",
    similes: ["MIRAI_LOAN_FEE", "QUOTE_BORROW", "LOAN_COST"],
    description: "Quote the exact fee of borrowing USDG on an agent's MIRAI line for a number of days, read from the MIRAI lens contract. Needs the agent id, the amount and the term. Moves no money.",
    parameters: [
      { name: "agentId", description: "The agent's ERC-8004 id", required: true, schema: { type: "integer", minimum: 0 } },
      { name: "amount", description: "USDG to borrow, e.g. \"5\"", required: true, schema: { type: "string" } },
      { name: "days", description: "Term in days, 1 to 30", required: true, schema: { type: "integer", minimum: 1, maximum: 30 } },
    ],
    validate: async (_runtime, message) => /\b(quote|fee|cost|how much|price)\b/i.test(textOf(message)) && /\b(borrow|loan|line|mirai)\b/i.test(textOf(message)),
    handler: async (runtime, message, _state, options, callback) => {
      const t = loanTerms(message, options);
      if (t.error) return answer(callback, "MIRAI_QUOTE_LOAN", false, t.error);
      try {
        const c = miraiOf(runtime).client();
        const p = await c.params();
        const amt = Number(t.amount);
        if (amt < p.minLoan || amt > p.maxLoan) return answer(callback, "MIRAI_QUOTE_LOAN", false, `A MIRAI loan is ${usdg(p.minLoan)} to ${usdg(p.maxLoan)} USDG; ${t.amount} is outside that.`, t);
        if (t.days < p.minTermDays || t.days > p.maxTermDays) return answer(callback, "MIRAI_QUOTE_LOAN", false, `A MIRAI loan runs ${p.minTermDays} to ${p.maxTermDays} days.`, t);
        const q = await c.quote(t.agentId, t.amount, t.days);
        return answer(callback, "MIRAI_QUOTE_LOAN", true, quoteWords({ agent: t.agentId, amount: amt, days: t.days, fee: q.fee, premium: q.premium, total: q.total, due: q.due }), { ...t, fee: q.total, repay: q.due });
      } catch (e) {
        return answer(callback, "MIRAI_QUOTE_LOAN", false, `The quote could not be read: ${short(e)}`, t);
      }
    },
    examples: [[
      { name: "{{name1}}", content: { text: "How much does it cost to borrow 5 USDG for 14 days on agent #25754's MIRAI line?" } },
      { name: "{{agentName}}", content: { text: "Borrowing 5 USDG for 14 days on agent #25754's line costs 0.023334 USDG: repay 5.023334 USDG by the due date.", actions: ["MIRAI_QUOTE_LOAN"] } },
    ]],
  };

  const prepareBorrow = {
    name: "MIRAI_PREPARE_BORROW",
    similes: ["MIRAI_BORROW", "BORROW_USDG", "PREPARE_LOAN"],
    description: "Prepare an UNSIGNED MIRAI borrow transaction on Robinhood Chain for the agent's owner, its declared wallet or an operator to sign. Nothing is sent. Needs the agent id, the amount, the term and the receiving address (the MIRAI_RECEIVER setting when set).",
    parameters: [
      { name: "agentId", description: "The agent's ERC-8004 id", required: true, schema: { type: "integer", minimum: 0 } },
      { name: "amount", description: "USDG to borrow, e.g. \"5\"", required: true, schema: { type: "string" } },
      { name: "days", description: "Term in days, 1 to 30", required: true, schema: { type: "integer", minimum: 1, maximum: 30 } },
      { name: "to", description: "Address that receives the USDG", required: false, schema: { type: "string" } },
    ],
    validate: async (_runtime, message) => /\bborrow\w*|\btake (a|out a) loan\b/i.test(textOf(message)),
    handler: async (runtime, message, _state, options, callback) => {
      const t = loanTerms(message, options);
      if (t.error) return answer(callback, "MIRAI_PREPARE_BORROW", false, t.error);
      const fixed = settingOf(runtime, "MIRAI_RECEIVER", env);
      const named = param(options, "to") ?? addressOf(textOf(message));
      if (named && typeof named === "object") return answer(callback, "MIRAI_PREPARE_BORROW", false, `Nothing was prepared: ${named.error}. Name the one address that receives the USDG.`);
      const to = fixed || named;
      if (fixed && !isAddress(fixed)) return answer(callback, "MIRAI_PREPARE_BORROW", false, "Nothing was prepared: the MIRAI_RECEIVER setting is not an address.");
      if (!to) return answer(callback, "MIRAI_PREPARE_BORROW", false, "Which address receives the USDG? Name it (0x followed by 40 hex characters), or set MIRAI_RECEIVER in the agent's settings.", t);
      if (!isAddress(to)) return answer(callback, "MIRAI_PREPARE_BORROW", false, "Nothing was prepared: the receiving address must be 0x followed by 40 hex characters.", t);
      try {
        const tx = await miraiOf(runtime).client().prepareBorrow(t.agentId, t.amount, t.days, to);
        const unsigned = { chainId: 4663, to: tx.to, value: "0", data: tx.data };
        const text = `Prepared an UNSIGNED borrow for agent #${t.agentId}: ${t.amount} USDG for ${plural(t.days, "day")}, sent to ${to}${fixed ? " (the MIRAI_RECEIVER setting)" : ""}. ` +
          `Fee ${usdg(tx.quote.total)} USDG, so ${usdg(tx.quote.due)} USDG is due when the loan ends; the transaction allows at most 1% more fee than this quote. Nothing was sent.\n` +
          `To borrow, the agent's owner, its declared ERC-8004 wallet or an operator it named signs this on Robinhood Chain (chain 4663): to ${tx.to}, value 0, data ${tx.data}.\n` +
          "Check the receiving address before signing. Three days after the due date anyone may mark an unpaid loan defaulted, and the default stays on the agent's record.";
        return answer(callback, "MIRAI_PREPARE_BORROW", true, text, { ...t, receiver: to, unsigned, fee: tx.quote.total, repay: tx.quote.due });
      } catch (e) {
        return answer(callback, "MIRAI_PREPARE_BORROW", false, `Nothing was prepared: ${short(e)}`, t);
      }
    },
    examples: [[
      { name: "{{name1}}", content: { text: "Prepare a borrow of 5 USDG for 14 days for agent #25754 to 0x2222222222222222222222222222222222222222." } },
      { name: "{{agentName}}", content: { text: "Prepared an UNSIGNED borrow for agent #25754: 5 USDG for 14 days. Fee 0.023334 USDG. Nothing was sent.", actions: ["MIRAI_PREPARE_BORROW"] } },
    ]],
  };

  const prepareRepay = {
    name: "MIRAI_PREPARE_REPAY",
    similes: ["MIRAI_REPAY", "REPAY_LOAN", "PAY_BACK_LOAN"],
    description: "Prepare the UNSIGNED transactions that repay a MIRAI loan in full: a USDG approval when the payer's allowance is short, then the repayment. Nothing is sent; anyone can repay any loan. Needs the loan id, as loan 12.",
    parameters: [
      { name: "loanId", description: "The MIRAI loan id", required: true, schema: { type: "integer", minimum: 1 } },
      { name: "from", description: "Payer address, to check its USDG allowance", required: false, schema: { type: "string" } },
    ],
    validate: async (_runtime, message) => /\brepa(y|id|ying|yment)\b|\bpay (it )?back\b/i.test(textOf(message)),
    handler: async (runtime, message, _state, options, callback) => {
      const loanId = idParam(options, "loanId") ?? loanIdOf(textOf(message));
      if (!loanId) return answer(callback, "MIRAI_PREPARE_REPAY", false, "Which loan? Give the MIRAI loan id, for example loan 12.");
      const fixed = settingOf(runtime, "MIRAI_PAYER", env);
      const named = param(options, "from") ?? addressOf(textOf(message));
      const from = fixed || (named && typeof named === "string" ? named : undefined);
      if (from && !isAddress(from)) return answer(callback, "MIRAI_PREPARE_REPAY", false, "Nothing was prepared: the payer address must be 0x followed by 40 hex characters.", { loanId });
      try {
        const p = await miraiOf(runtime).client().prepareRepay(loanId, from);
        const L = p.loan;
        const steps = p.txs.map((t, i) => `${i + 1}) ${t.note}: to ${t.to}, value 0, data ${t.data}`).join("\n");
        const text = `Prepared the UNSIGNED repayment of loan #${loanId} (agent #${L.agent}): ${usdg(L.due)} USDG, due ${when(L.dueAt)}${Math.floor(Date.now() / 1000) > L.dueAt ? " (already past due: it will count as late)" : ""}. Nothing was sent.\n` +
          `Send these in order from the payer's wallet on Robinhood Chain (chain 4663)${from ? "" : "; with no payer address given, the approval step is included in case the allowance is short"}:\n${steps}`;
        return answer(callback, "MIRAI_PREPARE_REPAY", true, text, { loanId, agentId: L.agent, due: L.due, unsigned: p.txs.map((t) => ({ chainId: 4663, to: t.to, value: "0", data: t.data, note: t.note })) });
      } catch (e) {
        return answer(callback, "MIRAI_PREPARE_REPAY", false, `Nothing was prepared for loan #${loanId}: ${short(e)}`, { loanId });
      }
    },
    examples: [[
      { name: "{{name1}}", content: { text: "Prepare the repayment of MIRAI loan 12." } },
      { name: "{{agentName}}", content: { text: "Prepared the UNSIGNED repayment of loan #12 (agent #25754): 5.023334 USDG. Nothing was sent.", actions: ["MIRAI_PREPARE_REPAY"] } },
    ]],
  };

  /** This agent's own MIRAI standing, for the model's context when MIRAI_AGENT_ID is set; cached for a minute. */
  const ownRecord = {
    name: "MIRAI_OWN_RECORD",
    description: "This agent's own MIRAI line, debt, open loans with due dates, and score (needs MIRAI_AGENT_ID).",
    dynamic: true,
    get: async (runtime) => {
      const raw = settingOf(runtime, "MIRAI_AGENT_ID", env);
      const id = raw != null && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
      if (id == null) return { text: "", values: {}, data: {} };
      const m = miraiOf(runtime);
      const hit = m.cache.get(id);
      if (hit && Date.now() - hit.at < 60_000) return hit.value;
      try {
        const r = await m.api.agentRecord(id);
        const open = (r.loans || []).filter((l) => l.status === "open");
        const lines = [`This agent is MIRAI agent #${id}: line ${usdg(r.line)} USDG, owed ${usdg(r.owed)} USDG, available ${usdg(r.available)} USDG, MIRAI Score ${r.score?.score ?? 0} (${r.score?.floor ?? "lot"}).`];
        for (const l of open) lines.push(`Open loan #${l.id}: ${usdg(l.principal + l.fee)} USDG due ${when(l.dueAt)}${l.overdue ? `, OVERDUE, grace ends ${when(l.graceEndsAt)}` : ""}.`);
        if (!open.length) lines.push("No open MIRAI loan.");
        const value = { text: lines.join("\n"), values: { miraiAgentId: id, miraiOwed: r.owed, miraiAvailable: r.available }, data: { openLoans: open.map((l) => ({ id: l.id, dueAt: l.dueAt })) } };
        m.cache.set(id, { at: Date.now(), value });
        return value;
      } catch (e) {
        return { text: `MIRAI agent #${id}: its record could not be read just now.`, values: {}, data: {} };
      }
    },
  };

  return {
    name: "mirai",
    description: "MIRAI credit records for ERC-8004 agents on Robinhood Chain: check an agent before paying or trusting it, read its MIRAI Score and loans, quote a loan, and prepare unsigned borrow and repay transactions. Holds no key.",
    actions: [checkAgent, agentScore, agentRecord, quoteLoan, prepareBorrow, prepareRepay],
    providers: [ownRecord],
    evaluators: [],
  };
}

export const miraiPlugin = createMiraiPlugin();
export default miraiPlugin;
export { agentIdOf, loanIdOf, amountOf, daysOf, addressOf, cleanText } from "./parse.mjs";
