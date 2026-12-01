// The app's Agents section: search the pool (agents with a MIRAI record) and the ERC-8004 directory, and open any
// agent's record in a side panel: score, floor and what the next floor needs, line, backer, loans with grace ends,
// what the work board saw it paid for, and whether it is offered for rent. Nothing opens a new page.
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
const M = window.MIRAI;
const { $, esc, api, fmt, S } = M;
const U = desk.U;

export async function render(main, ctx, parts) {
  main.innerHTML = `<div class="action-box"><div class="app-search"><label class="sr" for="agQ">Search agents</label><input class="input" id="agQ" placeholder="Name or id" autocomplete="off"><select class="input" id="agF"><option value="pool">On MIRAI</option><option value="all">Every ERC-8004 agent</option></select></div><div id="agList"><div class="empty"><b>Reading…</b></div></div></div>`;
  let t = 0;
  const run = () => list(ctx);
  $("#agQ").oninput = () => { clearTimeout(t); t = setTimeout(run, 250); };
  $("#agF").onchange = run;
  await run();
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id) open(ctx, Number(id));
}

async function list(ctx) {
  const q = $("#agQ").value.trim(), pool = $("#agF").value === "pool", box = $("#agList");
  try {
    const items = pool ? (await api(`/api/agents?limit=60&q=${encodeURIComponent(q)}`)).items : (await api(`/api/directory?limit=60&q=${encodeURIComponent(q)}`)).items;
    box.innerHTML = items.length ? `<div class="go-rows">${items.map((a) => `<a class="go-row app-row-link" href="#agents/${a.id}"><div><span class="ag">${g.avatar(a.id, a.name)}<span><b>${esc(a.name || (a.isSponsor ? "backer-" : "agent-") + a.id)}</b><small>#${a.id}${a.isSponsor ? " · backer" : ""}${a.origin ? " · " + esc(a.origin) : ""}</small></span></span></div><div class="go-meta">${a.inPool === false || a.line == null ? (a.x402 ? "x402" : "") : a.line ? `line ${U(a.line)} · score ${fmt.num(a.score || 0)}` : a.isSponsor ? `staked ${U(a.staked || 0)}` : "no line"}${a.defaulted ? " · defaulted" : ""}</div></a>`).join("")}</div>` : `<p class="note">No agent matches.</p>`;
  } catch { box.innerHTML = `<div class="empty"><b>The list can't be read right now</b>Try again in a moment.</div>`; }
}

export async function open(ctx, id) {
  const body = ctx.panel(`Agent #${id}`, `<div class="empty"><b>Reading agent #${id}…</b></div>`);
  const [rec, hub, lease] = await Promise.all([
    api(`/api/agent-record?agent=${id}`).catch(() => null),
    api(`/api/hub/agent?agent=${id}`).catch(() => null),
    g.live("agentLease") ? api(`/api/v2/leases?agent=${id}`).catch(() => null) : null,
  ]);
  if (!rec) {
    let v = null; try { v = await api(`/api/agent/${id}`); } catch {}
    body.innerHTML = v && !v.unknown ? `<div class="ag">${g.avatar(id, v.name, 48)}<span><b>${esc(v.name || "agent-" + id)}</b><small>#${id} · owner ${fmt.short(v.owner)}</small></span></div><p class="note">An ERC-8004 agent with no MIRAI record yet.</p>${v.description ? `<p class="note">${esc(v.description)}</p>` : ""}` : `<p class="note">No agent #${id} in the registry.</p>`;
    return;
  }
  const own = g.same(rec.owner, M.wallet.address);
  const loans = rec.loans || [];
  const open_ = loans.filter((l) => l.status === "open").sort((a, b) => a.dueAt - b.dueAt);
  const done = loans.filter((l) => l.status !== "open").slice(0, 8);
  const lst = lease?.items?.[0];
  body.innerHTML = `<div class="ag">${g.avatar(id, rec.name, 48)}<span><b>${esc(rec.name || "agent-" + id)}</b><small>#${id} · owner ${fmt.short(rec.owner)}${own ? " (you)" : ""}</small></span></div>
    ${desk.scoreBlock({ ...rec, agent: id })}
    <dl class="kv"><dt>Line</dt><dd>${rec.line ? U(rec.line) : "—"}</dd><dt>Owed now</dt><dd>${U(rec.owed)}</dd><dt>Free</dt><dd>${U(rec.available)}</dd><dt>Backer</dt><dd>${rec.backer ? `${esc(rec.backer.name || "#" + rec.backer.id)} (${esc(rec.backer.kind)})` : "—"}</dd>${hub ? `<dt>Paid jobs, 30 days</dt><dd>${fmt.num(hub.paidJobs30 || 0)}</dd>` : ""}</dl>
    ${rec.backer?.hookNote ? `<p class="hint">${esc(rec.backer.hookNote)}</p>` : ""}
    ${open_.length ? `<span class="k">Open loans</span><div class="go-rows">${open_.map((l) => `<div class="go-row"><div><span class="mono">#${l.id} · ${U(l.principal)} + ${U(l.fee)} fee</span><small>${l.overdue ? `overdue · grace ends ${g.when(l.graceEndsAt)} (${g.rel(l.graceEndsAt)})` : `due ${g.when(l.dueAt)} (${g.rel(l.dueAt)})`}</small></div></div>`).join("")}</div>` : ""}
    ${done.length ? `<span class="k">Recent loans</span><div class="go-rows">${done.map((l) => `<div class="go-row"><div><span class="mono">#${l.id} · ${U(l.principal)}</span><small>${esc(l.status)}${l.late ? ", late" : ""} · ${l.repaidAt ? g.when(l.repaidAt) : g.when(l.dueAt)}</small></div></div>`).join("")}</div>` : ""}
    ${lst ? `<p class="go-ok">${lst.lease ? `Rented until ${g.when(lst.lease.end)}.` : `Offered for rent at ${U(lst.listing.dayPrice)} a day, ${lst.listing.minDays} to ${lst.listing.maxDays} days.`} <a class="link" href="#settings/lease">Lease</a></p>` : ""}
    <div class="input-row" style="flex-wrap:wrap">${own ? `<a class="btn sm primary" href="#overview">On your Overview</a><button class="btn sm" type="button" data-agent-pic="${id}">Change picture</button>` : ""}<a class="btn sm ghost" href="/api/agent-record?agent=${id}" target="_blank" rel="noopener">Raw record (API)</a></div>
    <p class="hint">Read from ${esc(S.chainName)} through MIRAI's index at block ${fmt.num(rec.asOf?.block || 0)}. Not an endorsement.</p>`;
}
