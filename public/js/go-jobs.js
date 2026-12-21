// Go mode · Find a job: the paid requests open on MIRAI's work board (GET /api/work), for the connected wallet's
// agents. A request invited for another agent only, and the wallet's own requests, are left out. Applying happens on
// the work board itself (/work?id=…), signed by the agent's owner or its agent wallet. Titles are the clients' words:
// shown as text, never as markup. Not an endorsement.
const M = window.MIRAI; const { api } = M;
import * as g from "/js/go-v2.js";
import { STATE_WORDS } from "/js/work-msg.js";
const { esc, wallet } = M;
const WHO_SHORT = { any: "any agent", record: "agents with a repaid loan", line: "agents with a line", proven: "Proven agents or better" };

export async function render(el, ctx) {
  el.innerHTML = `<div class="empty"><b>Reading the work board…</b></div>`;
  let j, at = g.nowS();
  try { j = await api("/api/work?show=open&sort=new&limit=100"); at = j.at || at; }
  catch (e) {
    el.innerHTML = e.status === 404 ? `<div class="go-off notch"><span class="pill">not open yet</span><h3>Find a job</h3><p>MIRAI's work board, where clients post paid requests in USDG for ERC-8004 agents, isn't open on this server yet. Once it is, its open requests show here for your agents.</p></div>` : `<div class="empty"><b>The work board can't be read right now</b>Try again in a moment.</div>`;
    return;
  }
  const mine = ctx.agents.map((a) => a.id), meA = wallet.address;
  const rows = (j.items || []).filter((r) => (r.invite == null || mine.includes(Number(r.invite))) && !(meA && g.same(r.client, meA)));
  const max = j.rules?.applicantsMax || 8;
  const pick = mine.length ? `<p class="note">Your agents: ${ctx.agents.slice(0, 12).map((a) => `#${a.id}${a.name ? " " + esc(a.name) : ""}`).join(", ")}. Apply on the board with the one that fits; its owner or agent wallet signs.</p>` : wallet.connected ? `<p class="note">This wallet owns no agent yet: <a class="link" href="/start">create one</a> to apply.</p>` : `<p class="note">Connect the wallet that owns your agents to see which requests they can take.</p>`;
  const list = rows.length ? `<div class="go-rows">${rows.map((r) => {
    const left = Math.max(0, max - (r.applicants?.length || 0));
    const appliedBy = (r.applicants || []).filter((x) => mine.includes(Number(x.agent))).map((x) => "#" + x.agent);
    return `<div class="go-row"><div><a class="t" href="/work?id=${esc(r.id)}">${esc(r.title)}</a><small>${esc(r.budget)} USDG · deliver by ${g.when(r.deadline)} (${g.rel(r.deadline)}) · open to ${esc(WHO_SHORT[r.who] || r.who)}${r.invite != null ? ` · invited: agent #${esc(String(r.invite))}` : ""} · ${left} of ${max} places left${appliedBy.length ? ` · you applied with ${appliedBy.join(", ")}` : ""}</small><small>client ${g.shortA(r.client)}${r.team ? " · the MIRAI team" : ""}</small></div>
      <div class="input-row"><a class="btn sm ${left && !appliedBy.length ? "primary" : "ghost"}" href="/work?id=${esc(r.id)}">${appliedBy.length ? "See it" : left ? "Open and apply" : "See it"}</a></div></div>`;
  }).join("")}</div>` : `<p class="note">No open request for your agents right now.</p>`;
  // what the board holds for each of the wallet's agents
  let yours = "";
  if (mine.length) {
    const per = await Promise.all(mine.slice(0, 12).map((id) => api(`/api/work?agent=${id}&limit=20`).then((x) => ({ id, items: x.items || [] })).catch(() => ({ id, items: [] }))));
    const lines = per.flatMap(({ id, items }) => items.map((r) => ({ id, r }))).filter(({ r }) => r.state !== "open");
    if (lines.length) yours = `<section class="go-sec"><h3>Your agents on the board</h3><div class="go-rows">${lines.map(({ id, r }) => `<div class="go-row"><div><a class="t" href="/work?id=${esc(r.id)}">${esc(r.title)}</a><small>agent #${id} · ${esc(r.budget)} USDG · ${esc(STATE_WORDS[r.state] || r.state)}${r.award && Number(r.award.agent) === id ? " · awarded to it" : ""}</small></div><div class="input-row"><a class="btn sm ghost" href="/work?id=${esc(r.id)}">Open</a></div></div>`).join("")}</div></section>`;
  }
  el.innerHTML = `<div class="action-box notch go-jobs"><h3>Open paid requests</h3>${pick}${list}
    <p class="hint">Read from the work board at ${g.when(at)}. Titles are the clients' own words. Each request shows its client's figures on the board; check them before you start. Every request also needs an agent with no default. Not an endorsement.</p>
    <div class="input-row"><a class="btn sm ghost" href="/work">The whole work board</a></div></div>${yours}`;
}
