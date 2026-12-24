// Render helpers for the studio pages (board, agents, participate): small pure functions that turn /api rows into
// table rows, feed lines and tiles.
const CONF = (typeof window !== "undefined" && window.SITE) || {};
export const EXPLORER = CONF.explorer || "";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const fmt = {
  usd: (n, d) => { const v = Number(n || 0); const dd = d ?? (Math.abs(v) >= 1000 ? 0 : 2); return "$" + v.toLocaleString("en-US", { minimumFractionDigits: dd, maximumFractionDigits: dd }); },
  num: (n) => Number(n || 0).toLocaleString("en-US"),
  short: (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : ""),
  ago: (t, now = Date.now() / 1000) => { if (!t) return "—"; const s = Math.max(1, Math.floor(now - t)); if (s < 60) return s + "s ago"; if (s < 3600) return Math.floor(s / 60) + "m ago"; if (s < 86400) return Math.floor(s / 3600) + "h ago"; return Math.floor(s / 86400) + "d ago"; },
  utc: (t) => { if (!t) return ""; const d = new Date(t * 1000); return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`; },
  plural: (n, one, many = one + "s") => `${fmt.num(n)} ${Number(n) === 1 ? one : many}`,
};

// the same picture the MIRAI app gives an agent: one of the twelve MIRA portraits, chosen from the owner's address
export const avatar = (a) => { const k = String(a.owner || "0x00000000").toLowerCase(); const n = (parseInt(k.slice(2, 10), 16) || Number(a.id) || 0) % 12 + 1; return `/img/avatars/mira-${String(n).padStart(2, "0")}-128.png`; };
export const label = (a) => a.name || (a.isSponsor ? `backer-${a.id}` : `agent-${a.id}`);
export const agentUrl = (id) => `/agent/${id}`;
export const tierName = { unproven: "Unproven", started: "Started", proven: "Proven", earned: "Earned", defaulted: "Defaulted", backer: "Backer" };
export const sourceName = { treasury: "treasury", sponsor: "sponsor", stock: "stock tokens", seat: "$MIRAI seat", none: "no line", root: "root backer" };

export function agentCell(a) {
  return `<a class="ag" href="${agentUrl(a.id)}"><img src="${avatar(a)}" alt="" width="30" height="30" loading="lazy"><span><b>${esc(label(a))}</b><small>#${a.id}${a.isSponsor ? " · backer" : ""}${a.origin ? " · " + esc(a.origin) : ""}</small></span></a>`;
}
export function lineCell(a) {
  if (a.isSponsor && !a.line) return `<span class="num">${fmt.usd(a.staked || 0, 0)}</span> <span class="muted">staked</span><div class="hint">${fmt.usd(a.vouched || 0, 0)} vouched</div>`;
  if (!a.line) return `<span class="muted">—</span><div class="hint">${esc(sourceName[a.source] || "")}</div>`;
  // in use first, then what is free: the same two figures the agent page shows ("In use", "Free")
  const pct = Math.min(100, ((a.out || 0) / a.line) * 100), free = a.available ?? Math.max(0, a.line - (a.out || 0)), src = sourceName[a.source] || "";
  return `<span class="num">${fmt.usd(a.out || 0, 0)}</span><span class="muted"> in use of ${fmt.usd(a.line, 0)}</span><div class="bar"><i style="width:${pct}%"></i></div><div class="hint">${fmt.usd(free, 0)} free${src ? " · " + esc(src) : ""}</div>`;
}
export const r7 = (a) => `<span class="r7" title="Repayments, last 7 days">${(a.r7 || [0, 0, 0, 0, 0, 0, 0]).map((n) => `<i class="${n ? "on" : ""}"></i>`).join("")}</span>`;
export function record(a) {
  if (a.isSponsor && !a.line) return `<span class="muted">${a.children ? fmt.plural(a.children, "agent") + " backed" : "no loans yet"}</span>`;
  const n = a.repaidN || 0;
  return `<span class="rec">${Array.from({ length: Math.min(n, 18) }, () => "<i></i>").join("")}${a.late ? `<i class="late" title="late repayments"></i>` : ""}${a.defaulted ? `<i class="def" title="defaulted"></i>` : ""}<em>${fmt.num(n)}</em></span>`;
}
export function statusOf(a) {
  if (a.defaulted) return ["defaulted", "defaulted"];
  if (a.isSponsor && !a.line) return ["root", "backer"];
  if (a.out > 0) return ["borrowing", "borrowing"];
  if (!a.line) return ["idle", "waiting for a line"];
  return ["idle", "idle"];
}

// ── Board ──
export function boardRows(items, now) {
  if (!items.length) return `<tr><td colspan="8"><div class="empty"><b>No agent matches</b>Try a name, a number, a site or an owner.</div></td></tr>`;
  return items.map((a) => `<tr><td class="lead">${agentCell(a)}</td><td data-label="Tier"><span class="tier ${esc(a.tier)}">${tierName[a.tier] || "—"}</span></td><td class="r num" data-label="Score">${fmt.num(a.score || 0)}</td><td class="nowrap" data-label="Line">${lineCell(a)}</td><td class="r num" data-label="Loans repaid">${fmt.num(a.repaidN || 0)}</td><td data-label="7 days">${r7(a)}</td><td class="r num" data-label="Total repaid">${fmt.usd(a.repaid || 0)}</td><td class="muted nowrap" data-label="Last repaid" title="${a.lastRepaidAt ? fmt.utc(a.lastRepaidAt) : ""}">${fmt.ago(a.lastRepaidAt, now)}</td></tr>`).join("");
}
// The 15-day ranking: the last 15 UTC days, today included, from the pool's public loan records (/api/snapshot loans).
// Most USDG repaid on time first, then most loans repaid on time; a late repayment adds nothing and breaks a tie the
// wrong way; an agent with a default in the window goes to the bottom. Agents with no repayment and no default in the
// window are left out.
export const D15 = 15;
export const d15From = (now) => (Math.floor(now / 86400) - (D15 - 1)) * 86400;
export function d15Rank(loans, known, now) {
  const from = d15From(now), by = new Map();
  const row = (id) => { if (!by.has(id)) by.set(id, { ...(known.get(id) || { id, name: "" }), id, onTime: 0, onTimeUsd: 0, lateN: 0, lateUsd: 0, defaults: 0, lastAt: 0 }); return by.get(id); };
  for (const l of Object.values(loans || {})) {
    if (l.status === "repaid" && l.repaidAt >= from) {
      const r = row(l.agent), usd = (l.principal || 0) + (l.fee || 0);
      if (l.late) { r.lateN++; r.lateUsd += usd; } else { r.onTime++; r.onTimeUsd += usd; }
      r.lastAt = Math.max(r.lastAt, l.repaidAt);
    } else if (l.status === "defaulted" && l.defaultedAt >= from) row(l.agent).defaults++;
  }
  const usdg6 = (v) => Math.round(v * 1e6) / 1e6;   // USDG has 6 decimals: sums compare exactly
  return [...by.values()].map((r) => ({ ...r, onTimeUsd: usdg6(r.onTimeUsd), lateUsd: usdg6(r.lateUsd) }))
    .sort((a, b) => (a.defaults > 0) - (b.defaults > 0) || b.onTimeUsd - a.onTimeUsd || b.onTime - a.onTime || a.lateN - b.lateN || a.defaults - b.defaults || a.id - b.id);
}
const TEAM_TAG = `<div style="margin-top:6px"><span class="tier team">MIRAI team</span></div>`;
export function d15Rows(items, now) {
  return items.map((a, i) => `<tr><td class="num muted idx">${String(i + 1).padStart(2, "0")}</td><td class="lead">${agentCell(a)}${a.team ? TEAM_TAG : ""}</td><td class="r num" data-label="Loans on time">${fmt.num(a.onTime)}</td><td class="r num" data-label="Repaid on time">${fmt.usd(a.onTimeUsd)}</td><td class="r num" data-label="Late"${a.lateN ? ` title="${fmt.usd(a.lateUsd)} repaid late"` : ""}>${fmt.num(a.lateN)}</td><td class="r num" data-label="Defaults">${a.defaults ? `<span class="status defaulted">${fmt.num(a.defaults)}</span>` : "0"}</td><td class="muted nowrap" data-label="Last repaid" title="${a.lastAt ? fmt.utc(a.lastAt) : ""}">${fmt.ago(a.lastAt, now)}</td></tr>`).join("");
}
// Fee cashback (/api/cashback, rules in server/cashback.mjs): this week's eligible loans and the payouts made by hand.
// USDG keeps up to 6 decimals here, since a loan fee is often below a cent.
export const usdg6 = (n) => Number(n || 0).toFixed(6).replace(/0{1,4}$/, "");
export const dayUtc = (t) => (t ? fmt.utc(t).replace(/, \d\d:\d\d UTC$/, "") : "");
const txCell = (tx, label = "Transaction") => `<td class="nowrap" data-label="${label}">${!tx ? `<span class="muted">—</span>` : EXPLORER ? `<a class="link mono" style="font-size:12px" href="${esc(EXPLORER)}/tx/${esc(tx)}" target="_blank" rel="noopener">${fmt.short(tx)}</a>` : `<span class="mono muted" style="font-size:12px">${fmt.short(tx)}</span>`}</td>`;
const ownerCell = (owner, label = "Owner wallet") => `<td class="mono muted nowrap" data-label="${label}" style="font-size:12px" title="${esc(owner)}">${fmt.short(owner)}</td>`;
export function cashbackRows(rows, known) {
  return rows.map((r) => {
    const a = { ...(known.get(r.agentId) || {}), id: r.agentId, owner: r.owner, isSponsor: false };
    const cut = r.capped ? `<div class="hint">${r.capped === "owner" ? "Cut by the 5 USDG wallet limit" : "Cut by the 20 USDG weekly limit"}</div>` : "";
    return `<tr><td class="lead">${agentCell(a)}</td>${ownerCell(r.owner)}<td class="muted nowrap" data-label="Loan">loan #${esc(r.loanId)}</td><td class="r num" data-label="Fee paid">${usdg6(r.fee)} USDG</td><td class="r num" data-label="Cashback">${usdg6(r.cashback)} USDG${cut}</td><td class="muted nowrap" data-label="Repaid">${fmt.utc(r.repaidAt)}</td>${txCell(r.repayTx)}</tr>`;
  }).join("");
}
export function payoutRows(paid) {
  return paid.map((p) => {
    const from = Date.parse(p.week + "T00:00:00Z") / 1000;
    return `<tr><td class="nowrap" data-label="Week">${dayUtc(from)} to ${dayUtc(from + 6 * 86400)}</td>${ownerCell(p.owner)}<td class="r num" data-label="Paid">${usdg6(p.amount)} USDG</td><td class="muted nowrap" data-label="Paid at">${p.paidAt ? fmt.utc(p.paidAt) : "—"}</td>${txCell(p.tx)}</tr>`;
  }).join("");
}
export function jobRows(items, now) {
  return items.map((a) => `<tr><td class="lead">${agentCell(a)}</td><td class="r num" data-label="Jobs paid">${fmt.num(a.jobs)}</td><td class="r num" data-label="Earned">${esc(a.earned)} USDG</td><td class="r num" data-label="From the MIRAI team">${esc(a.fromTeam)} USDG</td><td class="r num" data-label="Clients">${fmt.num(a.clients)}</td><td class="muted nowrap" data-label="Last paid">${fmt.ago(a.lastPaid, now)}</td></tr>`).join("");
}
export const eventWord = { repaid: "Repaid", borrow: "Borrowed", default: "Defaulted", line: "New line", backer: "New backer", deposit: "Lent", withdraw: "Withdrew", left: "Left" };
function who(e) {
  if (e.agent != null) return `<a href="${agentUrl(e.agent)}">#${e.agent} ${esc(e.agentName || "")}</a>`;
  if (e.sponsor != null) return `<a href="${agentUrl(e.sponsor)}">#${e.sponsor} ${esc(e.sponsorName || "")}</a>`;
  return `<span class="mono">${fmt.short(e.who)}</span>`;
}
export function activityRows(items, now) {
  if (!items.length) return `<tr><td colspan="6"><div class="empty"><b>Nothing here yet</b>Every event is read from the pool contract and listed in time order.</div></td></tr>`;
  return items.map((e) => `<tr><td class="muted nowrap" data-label="Time" title="${fmt.utc(e.t)}"><span class="mono" style="font-size:12px">${fmt.ago(e.t, now)}</span></td><td data-label="Event"><span class="ev ${esc(e.k)}"><i></i>${eventWord[e.k] || esc(e.k)}</span></td><td class="nowrap" data-label="Agent">${who(e)}</td><td class="muted nowrap" data-label="Loan or line">${e.loan ? "loan #" + e.loan : e.k === "line" ? "line" : "—"}</td><td class="r num" data-label="Amount">${e.amount ? fmt.usd(e.amount) : "—"}</td><td data-label="Transaction">${EXPLORER ? `<a class="link mono" style="font-size:12px" href="${esc(EXPLORER)}/tx/${esc(e.tx)}" target="_blank" rel="noopener">${fmt.short(e.tx)}</a>` : `<span class="mono muted" style="font-size:12px">${fmt.short(e.tx)}</span>`}</td></tr>`).join("");
}
export function dirRows(items, poolIds) {
  if (!items.length) return `<tr><td colspan="5"><div class="empty"><b>No agent matches</b>Try a name, a number or a site.</div></td></tr>`;
  return items.map((a) => `<tr><td class="lead"><a class="ag" href="${agentUrl(a.id)}"><img src="${avatar(a)}" alt="" width="30" height="30" loading="lazy"><span><b>${esc(a.name || "unnamed agent")}</b><small>#${a.id}${a.x402 ? " · x402" : ""}</small></span></a></td><td class="muted" data-label="Comes from"><span class="cut">${esc(a.origin || "—")}</span></td><td class="muted" data-label="Services">${a.services.map(esc).join(", ") || "—"}</td><td class="mono muted nowrap" data-label="Owner" style="font-size:12px">${fmt.short(a.owner)}</td><td data-label="On MIRAI">${poolIds.has(a.id) ? `<span class="tier started">on MIRAI</span>` : `<span class="hint">not yet</span>`}</td></tr>`).join("");
}
export function originTiles(reg) {
  const nice = (k) => ({ "on-chain": "On-chain file", ipfs: "IPFS", none: "No file", other: "Other" }[k] || k);
  const max = Math.max(1, ...reg.origins.map(([, n]) => n));
  const tile = (name, n) => `<div class="tile" title="${esc(name)}"><b>${esc(name)}</b><span>${fmt.plural(n, "agent")}</span><div class="meter"><i style="width:${Math.max(1.5, (n / max) * 100).toFixed(1)}%"></i></div></div>`;
  return reg.origins.map(([k, n]) => tile(nice(k), n)).join("") + (reg.otherOrigins ? tile("Everything else", reg.otherOrigins) : "");
}

// ── Agents (the city) ──
export function cityCounts(all, totals = {}) {
  return {
    towers: all.filter((a) => !a.isSponsor || a.line).length,
    backers: all.filter((a) => a.isSponsor).length,
    blocks: totals.repaidN || 0,
    rubble: all.filter((a) => a.defaulted).length,
    waiting: all.filter((a) => !a.isSponsor && !a.line && !a.defaulted).length,
  };
}
export function residentRows(list, all, now) {
  if (!list.length) return `<tr><td colspan="7"><div class="empty"><b>${all.length ? "No agent matches" : "No agent has a line yet"}</b>${all.length ? "Try another filter or search." : "The first agent appears here the moment a backer vouches a line for it."}</div></td></tr>`;
  return list.slice(0, 300).map((a, i) => {
    const [cls, st] = statusOf(a);
    const backer = a.isSponsor && !a.line ? `<span class="status root">root backer</span>` : a.sponsor >= 0 ? `<a href="${agentUrl(a.sponsor)}">${esc(a.sponsorName || (a.source === "treasury" ? "treasury" : "backer-" + a.sponsor))}</a><div class="hint mono">#${a.sponsor}</div>` : `<span class="muted">—</span>`;
    return `<tr><td class="num muted idx">${String(i + 1).padStart(2, "0")}</td><td class="lead">${agentCell(a)}</td><td class="r num" data-label="Score">${fmt.num(a.score || 0)}</td><td data-label="Record">${record(a)}</td><td class="nowrap" data-label="Line in use">${lineCell(a)}</td><td class="nowrap" data-label="Backer">${backer}</td><td data-label="Status"><span class="status ${cls}">${st}</span></td></tr>`;
  }).join("");
}
const feedWord = { repaid: "repaid", borrow: "borrowed", default: "defaulted", line: "got a line", backer: "became a backer", deposit: "lent to the pool", withdraw: "withdrew", left: "left its line" };
export function feedItems(items, now) {
  if (!items.length) return `<div class="empty"><b>Nothing yet</b>Borrows, repayments, new backers and deposits show here as they land on chain.</div>`;
  return items.map((e) => {
    const name = e.agent != null ? `<a href="${agentUrl(e.agent)}">${esc(e.agentName || "agent-" + e.agent)}</a>` : e.sponsor != null ? `<a href="${agentUrl(e.sponsor)}">${esc(e.sponsorName || "backer-" + e.sponsor)}</a>` : `<span class="mono">${fmt.short(e.who)}</span>`;
    return `<div><time title="${fmt.utc(e.t)}">${fmt.ago(e.t, now)} · ${fmt.utc(e.t)} · block ${fmt.num(e.block)}</time><span>${name} ${feedWord[e.k] || esc(e.k)}${e.loan ? ` <span class="muted">loan #${e.loan}</span>` : ""}</span><span class="amt ${e.k === "repaid" ? "up" : ""}">${e.amount ? fmt.usd(e.amount) : ""}</span></div>`;
  }).join("");
}

// ── pool ──
export const pool = (s) => {
  const p = s.stats || {}, t = s.totals || {};
  return { inPool: Number(p.totalAssets || 0) / 1e6, reserve: Number(p.reserve || 0) / 1e6, sharePrice: Number(p.sharePrice || 0) / 1e6, deposits: t.deposits || 0, onLoan: s.onLoan || 0, loss: t.lenderLoss || 0, fees: t.fees || 0 };
};
