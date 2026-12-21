// Go mode · the Desk (shared by /go and the /app shell): the connected wallet's agents with their line, what they owe,
// open loans soonest due first (with the grace end of anything overdue), MIRAI Score, floor and what the next floor
// needs, and quick actions (borrow, repay, leave the line), each listing its steps before the wallet signs.
// ctx: { agents, records, escrow, params, loaded, failed, refresh(), link(tab, agentId) }.
import * as g from "/js/go-v2.js";
const M = window.MIRAI;
const { esc, fmt, api, wallet, toast, S } = M;
const V2 = S.v2 || {};

export const U = (n) => `${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDG`;
export const label = (a) => a.name || (a.isSponsor ? `backer-${a.id}` : `agent-${a.id}`);
const SOURCE = { treasury: "the treasury", sponsor: "a backer", stock: "stock tokens", seat: "a $MIRAI seat", none: "no line", root: "root backer" };
const NEED = {
  backedRepaid: "loans repaid on time with someone else's money behind them",
  spanDays: "days from the first such repayment to the last",
  late: "late repayments (the next floor needs none)",
  recordScore: "record score, income left out",
  daysSinceFirst: "days since the first such repayment",
  incomePoints: "points from outside x402 payers",
  payers: "outside payers in the last 30 days",
};

// agents this browser just created: the server reads them at once, so they show without waiting for its next pass
const fresh = () => { try { return JSON.parse(sessionStorage.getItem("mirai.new") || "[]"); } catch { return []; } };
export const remember = (id) => { try { sessionStorage.setItem("mirai.new", JSON.stringify([Number(id), ...fresh().filter((x) => x !== Number(id))].slice(0, 3))); } catch {} };

// a read the agent list can do without: its answer when it comes in time, else what was known, and the next pass asks again
const soon = (p, ms) => Promise.race([p.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);

/** Owned agents (registry + pool index), each one's record, the wallet's agents in lease escrow, pool parameters. */
export async function loadAgents(ctx) {
  if (!wallet.connected) { ctx.agents = []; ctx.loaded = false; return ctx; }
  try {
    const [r, st, esc_] = await Promise.all([
      api("/api/owned?addr=" + wallet.address + (fresh().length ? "&new=" + fresh().join() : "")),
      ctx.params ? null : api("/api/stats").catch(() => null),
      V2.agentLease ? soon(api("/api/v2/leases?owner=" + wallet.address), 1500) : { items: [] },
    ]);
    if (st?.params) ctx.params = st.params;
    ctx.agents = r.items;
    ctx.escrow = esc_ ? esc_.items || [] : ctx.escrow || [];
    ctx.records ||= {};
    const recs = await Promise.all(ctx.agents.slice(0, 40).map((a) => api("/api/agent-record?agent=" + a.id).catch(() => null)));
    ctx.agents.slice(0, 40).forEach((a, i) => { if (recs[i]) ctx.records[a.id] = recs[i]; });
    if (!ctx.agent) ctx.agent = ctx.agents[0]?.id || 0;
    const sum = (k) => ctx.agents.reduce((x, a) => x + (a[k] || 0), 0);
    ctx.totals = { available: sum("available"), lines: sum("line"), owed: sum("out") };
    // through the wallet's own connection, which can be slow: the agents show without waiting for it
    if (S.deployed) g.usdgToken().then((t) => t.balanceOf(wallet.address)).then((v) => { ctx.usdgBal = Number(v) / 1e6; }).catch(() => {});
    ctx.loaded = true; ctx.failed = false;
  } catch { ctx.loaded = true; ctx.failed = true; }
  return ctx;
}
/** Every open loan of the wallet's agents, soonest due first (overdue ones lead). */
export function openLoansOf(ctx) {
  const out = [];
  for (const a of ctx.agents) for (const l of (ctx.records[a.id]?.loans || []).filter((x) => x.status === "open")) out.push({ ...l, agent: a });
  return out.sort((x, y) => (y.overdue ? 1 : 0) - (x.overdue ? 1 : 0) || x.dueAt - y.dueAt);
}

export function scoreBlock(r) {
  const s = r?.score;
  if (!s || s.unknown) return `<div class="go-score"><div><b>—</b><span>MIRAI Score</span></div><p class="hint">No record yet: the score starts with the first loan.</p></div>`;
  if (s.defaulted) return `<div class="go-score bad"><div><b>0</b><span>MIRAI Score</span></div><p class="hint">Defaulted: ${esc(s.reason || "a loan of this agent's party defaulted")}.</p></div>`;
  const next = s.next ? `<div class="go-next"><span class="k">Next floor · ${esc(s.next.floor)}</span><ul>${s.next.needs.map((x) => `<li class="${x.met ? "met" : ""}"><span class="mono">${x.key === "late" ? `${fmt.num(x.have)} (needs ${fmt.num(x.need)})` : `${fmt.num(x.have)} / ${fmt.num(x.need)}`}</span><span>${esc(NEED[x.key] || x.key)}</span><em>${x.met ? "done" : "to go"}</em></li>`).join("")}</ul>${s.next.blocked === "late" ? `<p class="hint">A late repayment holds this floor back.</p>` : ""}</div>` : `<p class="hint">Top floor reached.</p>`;
  return `<div class="go-score"><div><b>${fmt.num(s.score)}</b><span>MIRAI Score of ${fmt.num(s.max)} · floor <em>${esc(s.floor)}</em></span></div>${next}<p class="hint">On-chain score the contracts use: ${fmt.num(r.onchainScore || 0)}.</p></div>`;
}
export function loanRow(a, l) {
  const due = l.principal + l.fee;
  const late = l.overdue ? `<span class="pill down">overdue</span><small>due ${g.when(l.dueAt)} · grace ends ${g.when(l.graceEndsAt)} (${g.rel(l.graceEndsAt)})</small>` : `<small>due ${g.when(l.dueAt)} (${g.rel(l.dueAt)})</small>`;
  return `<div class="go-loan${l.overdue ? " over" : ""}"><div><span class="mono">#${l.id} · ${U(l.principal)} + ${U(l.fee)} fee</span>${late}</div><button class="btn sm primary" type="button" data-act="repay" data-loan="${l.id}" data-agent="${a.id}">Repay ${U(due)}</button></div>`;
}
/** Said once under a list holding an overdue loan. */
export const GRACE_NOTE = `<p class="hint">Once an overdue loan's grace ends, anyone may mark it defaulted. The default stays on the agent and on its owner's other agents, so repay before then.</p>`;
export function termOptions(ctx, a = null) {
  // a $MIRAI line on the vault that checks every loan runs at most 10 days
  const seat = Boolean(a?.via && a.source === "seat"), pick = seat ? 10 : 14;
  const p = ctx.params, lo = p ? Number(p.minTerm) / 86400 : 1, hi = Math.min(p ? Number(p.maxTerm) / 86400 : 30, seat ? 10 : 1e9);
  return [1, 3, 7, ...(seat ? [10] : []), 14, 21, 30, 45, 60].filter((d) => d >= lo && d <= hi).map((d) => `<option value="${d}" ${d === pick ? "selected" : ""}>${d} day${d === 1 ? "" : "s"}</option>`).join("");
}
function card(ctx, a) {
  const r = ctx.records[a.id] || {};
  const loans = (r.loans || []).filter((l) => l.status === "open").sort((x, y) => x.dueAt - y.dueAt);
  const state = a.defaulted ? ["defaulted", "down"] : loans.some((l) => l.overdue) ? ["overdue", "down"] : a.out > 0 ? ["borrowing", "acc"] : a.line ? ["ready", "up"] : ["no line", ""];
  const links = [["repay", "Repay on time", "autoRepay"], ["key", "Line key", "lineKey"], ["income", "Income box", "incomeRouter"], ["lease", "Rent it out", "agentLease"]].filter(([, , k]) => V2[k]);
  return `<article class="acard go-card" data-agent="${a.id}">
    <header><a class="ag" href="${ctx.agentHref ? ctx.agentHref(a.id) : `/agent/${a.id}`}">${g.avatar(a.id, a.name)}<span><b>${esc(label(a))}</b><small>#${a.id}${a.isSponsor ? " · backer" : ""}</small></span></a><span class="pill ${state[1]}">${state[0]}</span></header>
    <div class="go-card-grid">
      <div>
        <dl class="kv"><dt>Line</dt><dd>${a.line ? U(a.line) : "—"}</dd><dt>Free to borrow</dt><dd>${U(a.available || 0)}${a.hold ? `<small> · ${esc(a.hold)}</small>` : ""}</dd><dt>Owed now</dt><dd>${U(r.owed ?? a.out ?? 0)}</dd><dt>Backed by</dt><dd>${esc(r.backer?.name ? `${r.backer.name} (#${r.backer.id})` : SOURCE[a.source] || "—")}</dd><dt>Loans repaid</dt><dd>${fmt.num(a.repaidN || 0)}</dd></dl>
        ${loans.length ? `<div class="go-loans"><span class="k">Open loans, soonest due first</span>${loans.map((l) => loanRow(a, l)).join("")}${loans.some((l) => l.overdue) ? GRACE_NOTE : ""}</div>` : ""}
      </div>
      ${scoreBlock(r)}
    </div>
    ${a.line && !a.defaulted ? `<div class="go-borrow"><label class="sr" for="amt${a.id}">Amount in USDG</label><input class="input mono" id="amt${a.id}" data-amt="${a.id}" inputmode="decimal" placeholder="amount, USDG"><label class="sr" for="term${a.id}">Term</label><select class="input" id="term${a.id}" data-term="${a.id}">${termOptions(ctx, a)}</select><button class="btn sm" type="button" data-act="borrow" data-agent="${a.id}">Borrow</button>${!loans.length ? `<button class="btn ghost sm" type="button" data-act="leave" data-agent="${a.id}">Leave the line</button>` : ""}</div>` : !a.defaulted && !a.isSponsor ? `<div class="input-row"><a class="btn sm primary" href="${ctx.link("line", a.id)}">Get it a first line</a></div>` : ""}
    ${links.length ? `<nav class="go-links" aria-label="More for agent #${a.id}">${links.map(([t, n]) => `<a href="${ctx.link(t, a.id)}">${n}</a>`).join("")}</nav>` : ""}
  </article>`;
}
function escrowCard(ctx, x) {
  const l = x.lease;
  return `<article class="acard go-card"><header><span class="ag">${g.avatar(x.agentId, x.name)}<span><b>${esc(x.name || "agent-" + x.agentId)}</b><small>#${x.agentId} · in AgentLease escrow</small></span></span><span class="pill ${l ? "acc" : ""}">${l ? "rented out" : "for rent"}</span></header>
    <p class="note">${l ? `Rented by ${fmt.short(l.renter)} until ${g.when(l.end)} (${g.rel(l.end)}). ${x.claimable ? `${U(x.claimable)} of rent is ready to collect.` : "Rent for each day comes to you once the day ends."}` : `Listed at ${U(x.listing.dayPrice)} a day for ${x.listing.minDays} to ${x.listing.maxDays} days, until ${g.when(x.listing.expiry)}.`}</p>
    <div class="input-row"><a class="btn sm" href="${ctx.link("lease")}">Manage the lease</a></div></article>`;
}
/** The agent cards, soonest due first; binds the quick actions on `el`. */
export function renderDesk(el, ctx) {
  if (!wallet.connected) { el.innerHTML = `<div class="empty"><b>Connect a wallet</b>Your agents show here with their lines, open loans, score and next steps.</div>`; return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b>From the registry and the pool.</div>`; return; }
  if (ctx.failed && !ctx.agents.length) { el.innerHTML = `<div class="empty"><b>Couldn't load your agents</b>Trying again shortly.</div>`; return; }
  const order = (a) => { const ls = (ctx.records[a.id]?.loans || []).filter((l) => l.status === "open"); if (ls.some((l) => l.overdue)) return -1e12 + Math.min(...ls.map((l) => l.dueAt)); return ls.length ? Math.min(...ls.map((l) => l.dueAt)) : 1e12 + a.id; };
  const list = [...ctx.agents].sort((x, y) => order(x) - order(y));
  el.innerHTML = list.length || ctx.escrow?.length
    ? list.map((a) => card(ctx, a)).join("") + (ctx.escrow || []).map((x) => escrowCard(ctx, x)).join("")
    : `<div class="empty"><b>No agent in this wallet yet</b>Create one in <a class="link" href="${ctx.link("start")}">Start</a>; it takes about a minute.</div>`;
  bindActions(el, ctx);
}
export function bindActions(el, ctx) {
  el.onclick = async (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    if (!S.deployed) return toast("Opens when the MIRAI contracts are live");
    b.disabled = true;
    try {
      const id = Number(b.dataset.agent);
      if (b.dataset.act === "borrow") { const amt = el.querySelector(`[data-amt="${id}"]`); if (await borrowFlow(ctx, id, amt.value, Number(el.querySelector(`[data-term="${id}"]`).value))) amt.value = ""; }
      if (b.dataset.act === "repay") await repayFlow(ctx, id, Number(b.dataset.loan));
      if (b.dataset.act === "leave") await leaveFlow(ctx, id);
    } catch (err) { console.warn(err); } finally { b.disabled = false; }
  };
}
const later = (ctx) => { setTimeout(() => ctx.refresh(), 1500); setTimeout(() => ctx.refresh(), 6000); };

export async function borrowFlow(ctx, id, amountText, daysV) {
  let amt; try { amt = g.toUnits(amountText); } catch (e) { toast(e.message); return false; }
  const p = ctx.params, a = ctx.agents.find((x) => x.id === id);
  if (p && (amt < BigInt(p.minLoan) || amt > BigInt(p.maxLoan))) { toast(`One loan is ${g.usdg(p.minLoan)} to ${g.usdg(p.maxLoan)}`); return false; }
  if (a?.hold && !(a.available > 0)) { toast(a.hold); return false; }
  if (a && Number(amt) / 1e6 > (a.available || 0) + 1e-9) { toast(`That is more than the ${U(a.available || 0)} free on this line`); return false; }
  const term = BigInt(Math.round(daysV * 86400));
  let fee = 0n, prem = 0n;
  try { [fee, prem] = await (await g.lens()).quoteFee(id, amt, term); } catch {}
  const to = wallet.address;
  const list = [{
    title: `Borrow ${g.usdg(amt)} for ${daysV} day${daysV === 1 ? "" : "s"}`,
    body: `The pool sends ${g.usdg(amt)} to your wallet ${fmt.short(to)}. The fee, about ${g.usdg(fee + prem)}, is set now; repay ${g.usdg(amt + fee + prem)} by ${g.when(g.nowS() + Number(term))}. The loan is agent #${id}'s and shows on its public record.`,
    run: async (c) => g.takeLoan(c, id, amt, term, to),
  }];
  // an owner plan on AutoRepay pays only the loans the owner marks: mark this one right after the borrow
  if (V2.autoRepay) {
    try {
      const ar = await g.v2("autoRepay"), [plan, ep] = await Promise.all([ar.planOf(id, 0), ar.epochsOf(id)]);
      if (plan.on && g.same(plan.funder, wallet.address) && g.same(plan.owner, wallet.address) && Number(plan.epoch) === Number(ep.ownerEpoch)) {
        const left = BigInt(plan.budget) - BigInt(plan.spent);
        list.push({
          title: "Mark it for Repay on time",
          body: `Your owner plan on AutoRepay repays the loans you mark, in the hours before they are due, from your wallet: at most ${g.usdg(plan.capPerLoan)} a loan, ${g.usdg(left)} left in its budget. It makes an on-time repayment likely, not certain.`,
          skip: async (c) => (c.data.loanId == null ? "No loan id came back, so there is nothing to mark." : amt + fee + prem > BigInt(plan.capPerLoan) ? `This loan owes more than the plan's cap per loan (${g.usdg(plan.capPerLoan)}), so the plan would not repay it. Raise the cap in Repay on time, or repay it by hand.` : false),
          run: async (c) => c.tx(await g.v2("autoRepay", true), "cover", [c.data.loanId]),
        });
      }
    } catch {}
  }
  const r = await g.steps({ title: `Borrow on agent #${id}'s line`, list });
  later(ctx);
  return r.ok && !r.data.failed;
}
export async function repayFlow(ctx, id, loanId) {
  let due;
  try { ({ due } = await g.dueOf(loanId)); } catch { toast("Couldn't read the loan; try again"); return; }
  await g.steps({
    title: `Repay loan #${loanId}`,
    intro: `The pool takes exactly what the loan owes: principal, fee and any premium. Anyone may repay a loan; it counts on agent #${id}'s record.`,
    list: [
      g.approveStep(S.contracts.usdg, S.contracts.pool, due, { title: `Approve ${g.usdg(due)} to the pool`, body: `Lets the pool take exactly ${g.usdg(due)} from your wallet for this repayment.` }),
      { title: `Repay ${g.usdg(due)}`, body: `Closes loan #${loanId}.`, run: async (c) => c.tx(await g.pool(true), "repay", [loanId, id, due]) },
    ],
  });
  later(ctx);
}
export async function leaveFlow(ctx, id) {
  const r = ctx.records[id];
  await g.steps({
    title: `Leave agent #${id}'s line`,
    intro: `Closes the line: the backer's money behind it comes back to the backer, and the agent can't borrow until it gets a new line. Only with no loan open. The record stays.${r?.backer?.kind === "treasury" ? " For a treasury line, the 5 USDG bond can then be withdrawn from 4 days after it was posted." : ""}`,
    list: [{ title: "Leave the line", body: "One transaction from the agent's owner.", run: async (c) => c.tx(await g.pool(true), "leave", [id]) }],
  });
  later(ctx);
}
