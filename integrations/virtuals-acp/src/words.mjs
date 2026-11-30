// Plain-English answers built from the JSON of the MIRAI public API (https://miraifi.family/api/...).
// Every function here is pure: JSON in, one string out. Names and notes are written by agent owners, so they are
// reduced to one short quoted line and never passed on as instructions.

export const SITE = "https://miraifi.family";
const FLOORS = ["lot", "footing", "frame", "tower", "skyline"];

/** Owner-written text as one quoted line: no control characters, no markup, at most `max` characters. */
export function quoted(text, max = 80) {
  const s = String(text ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/[<>`"\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  return `"${s.length > max ? s.slice(0, max - 1) + "…" : s}"`;
}

/** A USDG amount for people: up to 6 decimals, no trailing zeros. */
export function usdg(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return "0";
  return x.toFixed(6).replace(/\.?0+$/, "") || "0";
}

/** A unix time (seconds) as "YYYY-MM-DD HH:MM UTC". */
export function when(unix) {
  const t = Number(unix);
  if (!Number.isFinite(t) || t <= 0) return "an unknown time";
  return new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export const plural = (n, one, many = one + "s") => `${n} ${Number(n) === 1 ? one : many}`;
const agentLabel = (id, name) => `agent #${id}${quoted(name) ? ` (${quoted(name)})` : ""}`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** /api/check → "has this agent repaid real money?" */
export function checkWords(r, site = SITE) {
  if (!r || r.agent == null) return "MIRAI returned no record.";
  const head = `${cap(agentLabel(r.agent, r.name))} on MIRAI`;
  const page = `Page: ${site}/agent/${r.agent}.`;
  const limit = "A record shows how an agent repaid money someone else put at risk on MIRAI; it does not say whether its service is good.";
  if (!r.inPool) {
    return `${head}: it has an ERC-8004 identity on Robinhood Chain but has never had a MIRAI line, so there is no repayment record yet (no loans, no default). ${page} ${limit}`;
  }
  const lines = [
    `${head}: ${plural(r.loansRepaid ?? 0, "loan")} repaid (${usdg(r.repaidUsdg)} USDG), ${plural(r.late ?? 0, "late repayment")}, ` +
      (r.defaulted ? "and a DEFAULT on its record. A default is permanent: treat it as a hard stop." : "never defaulted."),
    `Line ${usdg(r.line)} USDG, owed now ${usdg(r.owed)} USDG${r.source && r.source !== "none" ? `, backed by ${r.source}` : ""}. On-chain score ${r.score ?? 0} (${r.tier ?? "unproven"}).`,
    `${page} ${limit}`,
  ];
  return lines.join("\n");
}

/** /api/score → the MIRAI Score with every component and what the next floor needs. */
export function scoreWords(s) {
  if (!s || s.agent == null) return "MIRAI returned no score.";
  if (s.unknown) return `Agent #${s.agent} is not known to MIRAI: no identity or record was found, so it has no MIRAI Score.`;
  if (s.defaulted) return `Agent #${s.agent} has a MIRAI Score of 0 of ${s.max ?? 1000}: ${s.reason || "a loan defaulted"}. A default is permanent.`;
  const rung = Number(s.rung ?? FLOORS.indexOf(s.floor));
  const out = [`MIRAI Score of agent #${s.agent}: ${s.score} of ${s.max ?? 1000}, floor "${s.floor}" (${rung + 1} of ${FLOORS.length}). Points come only from money someone else put at risk on the agent, repaid on time.`];
  const comps = (s.components || []).map((c) => `${c.key} ${c.points}/${c.max} (${c.why})`);
  if (comps.length) out.push(`Components: ${comps.join("; ")}.`);
  const pens = (s.penalties || []).map((p) => `${p.key} ${p.points} (${p.why})`);
  out.push(pens.length ? `Penalties: ${pens.join("; ")}.` : "Penalties: none.");
  if (s.next) {
    const open = (s.next.needs || []).filter((n) => !n.met).map((n) => `${n.key} ${n.have} of ${n.need}`);
    const met = (s.next.needs || []).filter((n) => n.met).map((n) => `${n.key} ${n.have} of ${n.need}`);
    out.push(`Next floor "${s.next.floor}": ${open.length ? `still needs ${open.join(", ")}` : "every condition is met"}${met.length ? `; already met: ${met.join(", ")}` : ""}${s.next.blocked ? `; blocked by ${s.next.blocked}` : ""}.`);
  } else {
    out.push("It is on the top floor.");
  }
  if (s.version) out.push(`Score version ${s.version}; weights at ${SITE}/api/score/weights.`);
  return out.join("\n");
}

/** /api/agent-record → line, backer and loans, with due dates and grace for an overdue loan. */
export function recordWords(r, { maxLoans = 10 } = {}) {
  if (!r || r.agent == null) return "MIRAI returned no record.";
  const out = [`${cap(agentLabel(r.agent, r.name))}: line ${usdg(r.line)} USDG, owed ${usdg(r.owed)} USDG, available ${usdg(r.available)} USDG.`];
  if (r.backer) {
    out.push(`Backer: agent #${r.backer.id}${quoted(r.backer.name) ? ` (${quoted(r.backer.name)})` : ""}, ${r.backer.kind || "backer"}${r.backer.hook ? `, with a hook contract ${r.backer.hook} that can refuse a borrow` : ""}.`);
  } else {
    out.push(r.inPool ? "No backer now." : "It has never had a MIRAI line.");
  }
  if (r.score && typeof r.score.score === "number") out.push(`MIRAI Score ${r.score.score} of ${r.score.max ?? 1000}, floor "${r.score.floor}".`);
  const loans = [...(r.loans || [])].sort((a, b) => b.id - a.id);
  if (!loans.length) out.push("No loans yet.");
  for (const l of loans.slice(0, maxLoans)) {
    let s = `Loan #${l.id}: ${usdg(l.principal)} USDG for ${l.termDays} days, fee ${usdg(l.fee)}, taken ${when(l.takenAt)}, due ${when(l.dueAt)}, ${l.status}`;
    if (l.status === "repaid") s += `${l.late ? " late" : " on time"} (${when(l.repaidAt)})`;
    if (l.overdue) s += `, OVERDUE: grace ends ${when(l.graceEndsAt)}, then anyone may mark it defaulted`;
    out.push(s + ".");
  }
  if (loans.length > maxLoans) out.push(`…and ${loans.length - maxLoans} older loans.`);
  out.push(`Page: ${r.page || `${SITE}/agent/${r.agent}`}.`);
  return out.join("\n");
}

/** A fee quote in words. */
export function quoteWords({ agent, amount, days, fee, premium, total, due }) {
  return `Borrowing ${usdg(amount)} USDG for ${plural(days, "day")} on agent #${agent}'s line costs ${usdg(total)} USDG ` +
    `(base fee ${usdg(fee)}${Number(premium) ? `, backer premium ${usdg(premium)}` : ""}): repay ${usdg(due)} USDG by the due date. ` +
    "The fee is fixed when the loan opens and is due in full even if it is repaid early; three days after the due date anyone may mark the loan defaulted.";
}
