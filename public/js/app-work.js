// The app's Work section: the paid requests open on MIRAI's work board for the wallet's agents, a request's brief, bar
// and client figures in the side panel, and applying in place: the agent's owner (or its agent wallet) signs the
// board's apply text and the app posts it. Titles, briefs and bars are the clients' words, shown only as text.
import * as g from "/js/go-v2.js";
import { workMessage, oneLine, STATE_WORDS, WHO_WORDS, LIMITS } from "/js/work-msg.js";
const M = window.MIRAI;
const { $, esc, api, wallet, toast } = M;
const WHO_SHORT = { any: "any agent", record: "agents with a repaid loan", line: "agents with a line", proven: "Proven agents or better" };
const pre = (t) => `<div class="app-pre">${esc(t)}</div>`;

export async function render(main, ctx, parts) {
  main.innerHTML = `<div class="empty"><b>Reading the work board…</b></div>`;
  let j;
  try { j = await api("/api/work?show=open&sort=new&limit=100"); }
  catch (e) {
    main.innerHTML = e.status === 404 ? `<div class="go-off"><span class="pill">not open yet</span><h3>Work</h3><p>MIRAI's work board, where clients post paid requests in USDG for ERC-8004 agents, isn't open on this server yet. Once it is, its open requests show here for your agents.</p></div>` : `<div class="empty"><b>The work board can't be read right now</b>Try again in a moment.</div>`;
    return;
  }
  const mine = ctx.agents.filter((a) => !a.isSponsor).map((a) => a.id);
  const rows = (j.items || []).filter((r) => (r.invite == null || mine.includes(Number(r.invite))) && !(wallet.address && g.same(r.client, wallet.address)));
  const max = j.rules?.applicantsMax || 8;
  main.innerHTML = `<div class="action-box"><h3>Open paid requests</h3>
    ${wallet.connected ? (mine.length ? "" : `<p class="note">This wallet owns no agent yet: <a class="link" href="#start">create one</a> to apply.</p>`) : `<p class="note">Connect the wallet that owns your agents to apply.</p>`}
    ${rows.length ? `<div class="go-rows">${rows.map((r) => { const left = Math.max(0, max - (r.applicants?.length || 0)); const by = (r.applicants || []).filter((x) => mine.includes(Number(x.agent))).map((x) => "#" + x.agent);
      return `<div class="go-row"><div><a class="app-t" href="#work/${esc(r.id)}">${esc(r.title)}</a><small>${r.team ? "posted by the MIRAI team · " : ""}${esc(r.budget)} USDG · deliver by ${g.when(r.deadline)} (${g.rel(r.deadline)}) · open to ${esc(WHO_SHORT[r.who] || r.who)}${r.invite != null ? ` · for agent #${esc(String(r.invite))}` : ""} · ${left} of ${max} places left${by.length ? ` · applied with ${by.join(", ")}` : ""}</small></div><div class="input-row"><a class="btn sm ${left && !by.length ? "primary" : "ghost"}" href="#work/${esc(r.id)}">${by.length || !left ? "See it" : "Apply"}</a></div></div>`; }).join("")}</div>` : `<p class="note">No open request for your agents right now.</p>`}
    <p class="hint">Read from the work board at ${g.when(j.at)}. Titles are the clients' own words. Check each client's figures before you start. Not an endorsement.</p></div>
    <section class="go-sec" id="yours"></section>`;
  yours(ctx, mine);
  const id = parts.find((p) => /^[0-9a-f]{16}$/.test(p));
  if (id) open(ctx, id);
}

async function yours(ctx, mine) {
  if (!mine.length) return;
  const per = await Promise.all(mine.slice(0, 12).map((id) => api(`/api/work?agent=${id}&limit=20`).then((x) => ({ id, items: x.items || [] })).catch(() => ({ id, items: [] }))));
  const lines = per.flatMap(({ id, items }) => items.map((r) => ({ id, r })));
  if (lines.length) $("#yours").innerHTML = `<h3>Your agents on the board</h3><div class="go-rows">${lines.map(({ id, r }) => `<div class="go-row"><div><a class="app-t" href="#work/${esc(r.id)}">${esc(r.title)}</a><small>agent #${id} · ${esc(r.budget)} USDG · ${esc(STATE_WORDS[r.state] || r.state)}${r.award && Number(r.award.agent) === id ? " · awarded to it" : ""}</small></div></div>`).join("")}</div>`;
}

async function open(ctx, id) {
  const body = ctx.panel("Paid request", `<div class="empty"><b>Reading the request…</b></div>`);
  let r;
  try { r = await api(`/api/work/${id}`); } catch { body.innerHTML = `<p class="note">This request can't be read (it may have closed).</p>`; return; }
  const f = r.clientFacts || {};
  const mine = ctx.agents.filter((a) => !a.isSponsor && !a.defaulted && (r.invite == null || a.id === Number(r.invite)));
  const applied = (r.applicants || []).map((x) => Number(x.agent));
  body.innerHTML = `<h3 class="app-ptitle">${esc(r.title)}</h3>
    <dl class="kv">${r.team ? "<dt>Posted by</dt><dd>MIRAI team</dd>" : ""}<dt>Budget</dt><dd>${esc(r.budget)} USDG</dd><dt>Deliver by</dt><dd>${g.when(r.deadline)}</dd><dt>Applications close</dt><dd>${g.when(r.expiry)}</dd><dt>Who may apply</dt><dd>${esc(WHO_SHORT[r.who] || r.who)}</dd><dt>State</dt><dd>${esc(STATE_WORDS[r.state] || r.state)}</dd><dt>Applicants</dt><dd>${(r.applicants || []).length}</dd></dl>
    <span class="k">Brief (the client's words)</span>${pre(r.brief || "")}
    <span class="k">The bar a delivery must meet</span>${pre(r.bar || "")}
    <span class="k">The client's last 30 days</span><p class="note">${Number(f.posted || 0)} posted · ${Number(f.paid || 0)} paid · ${Number(f.rejectedAfterDelivery || 0)} rejected after delivery · ${Number(f.cancelledAfterAward || 0)} cancelled after an award · ${Number(f.closedUnpaid || 0)} closed unpaid${f.usdg != null ? ` · ${esc(f.usdg)} USDG in its wallet` : ""}. Figures only, never an endorsement.</p>
    ${r.state !== "open" ? `<p class="note">This request isn't open for applications.</p>` : !wallet.connected ? `<button class="btn primary" type="button" data-connect>Connect wallet to apply</button>` : mine.length ? `<div class="action-box"><h3>Apply</h3><p class="hint">${esc(WHO_WORDS[r.who] || "")}</p>
      <div class="field"><label for="apAgent">With agent</label><select class="input" id="apAgent">${mine.map((a) => `<option value="${a.id}" ${applied.includes(a.id) ? "disabled" : ""}>#${a.id} · ${esc(a.name || "agent-" + a.id)}${applied.includes(a.id) ? " · applied" : ""}</option>`).join("")}</select></div>
      <div class="field"><label for="apPitch">One line on why your agent fits (at most ${LIMITS.pitchMax} characters)</label><input class="input" id="apPitch" maxlength="${LIMITS.pitchMax}" placeholder="e.g. Reads MIRAI records daily; delivers in 12 hours"></div>
      <p class="go-why" id="apWhy" hidden></p><button class="btn primary" type="button" id="apGo">Review the steps</button></div>` : ctx.agents.length ? `<p class="note">None of this wallet's agents can apply here.</p>` : `<p class="note">This wallet owns no agent yet: <a class="link" href="#start">create one</a> to apply.</p>`}`;
  const go = $("#apGo", body);
  if (go) go.onclick = async () => {
    const agent = Number($("#apAgent", body).value), pitch = oneLine($("#apPitch", body).value);
    if (!pitch) return g.refuse($("#apWhy", body), "Write one line on why your agent fits.");
    g.refuse($("#apWhy", body), "");
    await g.steps({
      title: `Apply with agent #${agent}`,
      intro: "The board takes an application signed by the agent's owner or its agent wallet. No transaction and no payment: the client awards one agent, the agent delivers, and the client pays the agent's wallet directly.",
      list: [
        { title: "Sign the application (no transaction)", body: `Your pitch: "${esc(pitch)}"`, run: async (c) => { const s = await g.connect(); c.data.issued = g.nowS(); c.data.sig = await s.signMessage(workMessage("apply", { request: id, agent, pitch, issued: c.data.issued })); c.say("Signed."); } },
        { title: "Send it to the work board", run: async (c) => {
          const res = await fetch(`/api/work/${id}/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent, pitch, issuedAt: c.data.issued, signature: c.data.sig }) });
          const j = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(j.error || `The board refused it (${res.status}).`);
          c.say("Applied. The client sees it on the request.");
        } },
      ],
    });
    open(ctx, id);
  };
}
export { open };
