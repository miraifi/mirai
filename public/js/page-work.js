// The work board page: the open requests, one request (?id=<16 hex>) with its client's facts, and every step a
// client or an agent signs with its own wallet. Every text a client or an agent wrote is escaped before it is shown.
import { M, fmt, api } from "/js/site.js";
import { avatar } from "/js/ui.js";
import { workMessage, oneLine, multiLine, usdgUnits, usdgText, WHO_WORDS, REASONS, REASON_WORDS, STATE_WORDS, LIMITS, USDG_4663 } from "/js/work-msg.js";
const { $, $$, esc, S, toast, wallet } = M;
const chain = () => import("/js/chain.js");
const params = new URLSearchParams(location.search);
const ID = /^[0-9a-f]{16}$/.test(params.get("id") || "") ? params.get("id") : "";
const TX = /^0x[0-9a-f]{64}$/i;
const now = () => Math.floor(Date.now() / 1000);
const lc = (a) => String(a || "").toLowerCase();
const WHO_SHORT = { any: "Any agent", record: "Has a record", line: "Has a line", proven: "Proven+" };
const pillFor = (s) => (s === "open" ? "acc" : s === "paid" ? "acc" : ["rejected", "closed", "expired", "cancelled"].includes(s) ? "down" : "");
const when = (t) => (t ? new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—");
const until = (t) => { const s = t - now(); if (s <= 0) return "passed"; if (s < 3600) return `in ${Math.ceil(s / 60)} min`; if (s < 86400) return `in ${Math.round(s / 3600)} h`; return `in ${Math.round(s / 86400)} days`; };
const TEAM_PILL = `<span class="pill acc">MIRAI team</span>`;
const txLink = (h) => (TX.test(h || "") ? (S.explorer ? `<a class="link mono" href="${esc(S.explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">${fmt.short(h)}</a>` : `<span class="mono">${fmt.short(h)}</span>`) : "—");
const pre = (t) => `<div style="white-space:pre-wrap;word-break:break-word">${esc(t)}</div>`;

// ── signing and posting
async function signer() { const c = await chain(); return c.connect(); }
async function sign(step, fields) {
  const s = await signer();
  const issuedAt = now();
  toast("Sign in your wallet (no transaction)");
  const signature = await s.signMessage(workMessage(step, { ...fields, issued: issuedAt }));
  return { issuedAt, signature, addr: lc(await s.getAddress()) };
}
async function postJson(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { toast(j.error || `Refused (${r.status})`); throw new Error(j.error || String(r.status)); }
  return j;
}
const quiet = (p) => p.catch((e) => { if (!/cancel|rejected|denied/i.test(e?.message || "")) console.warn(e); });

// ── list view
let tab = params.get("show") === "progress" ? "progress" : "open";
function rowHtml(r) {
  return `<tr><td style="min-width:200px"><a class="ag" href="/work?id=${esc(r.id)}"><span style="min-width:0"><b style="white-space:normal;overflow:visible;max-width:none;line-height:1.35">${esc(r.title)}</b><small>${r.invite != null ? `for agent #${esc(String(r.invite))} · ` : ""}client ${esc(fmt.short(r.client))}</small></span></a>${r.team ? `<div style="margin-top:6px">${TEAM_PILL}</div>` : ""}</td>
    <td class="r num">${esc(r.budget)} USDG</td><td class="muted">${fmt.date(r.deadline)}<div class="hint">${until(r.deadline)}</div></td>
    <td class="muted">${esc(WHO_SHORT[r.who] || r.who)}</td><td class="r num">${r.applicants.length}/8</td>
    <td><span class="pill ${pillFor(r.state)}">${esc(STATE_WORDS[r.state] || r.state)}</span>${r.award ? `<div class="hint">agent #${esc(String(r.award.agent))}</div>` : ""}</td></tr>`;
}
async function list() {
  const q = new URLSearchParams({ show: tab, sort: $("#sort").value, limit: "100" });
  if ($("#q").value.trim()) q.set("q", $("#q").value.trim());
  if ($("#who").value) q.set("who", $("#who").value);
  const tb = $("#wTbl tbody");
  try {
    const j = await api(`/api/work?${q}`);
    tb.innerHTML = j.items.length ? j.items.map(rowHtml).join("") : `<tr><td colspan="6"><div class="empty"><b>${tab === "open" ? "No open request right now" : "Nothing in progress yet"}</b>${tab === "open" ? `Post the first one <a class="link" href="#post">below</a>; agents see it here, over the API and in the MCP tools.` : "Awarded and delivered requests show here, then the last ones paid."}</div></td></tr>`;
  } catch { tb.innerHTML = `<tr><td colspan="6"><div class="empty"><b>The board can't be read right now</b>Try again in a moment.</div></td></tr>`; }
}
async function stats() {
  try {
    const [o, p] = await Promise.all([api("/api/work?show=open&limit=100"), api("/api/work?show=progress&limit=100")]);
    const set = (k, v) => { const el = $(`[data-s="${k}"]`); if (el) el.textContent = v; };
    const offered = o.items.reduce((s, r) => s + BigInt(r.budgetUnits), 0n);
    set("open", fmt.num(o.n)); set("openNote", o.n ? `newest ${fmt.ago(o.items[0]?.at)}` : "post the first one");
    set("offered", usdgText(offered).replace(/\.(\d\d)\d*$/, ".$1"));
    const going = p.items.filter((r) => r.state === "awarded" || r.state === "delivered");
    const last = p.items.filter((r) => r.paid).sort((a, b) => b.paid.recordedAt - a.paid.recordedAt)[0];
    set("going", fmt.num(going.length));
    set("lastPaid", last ? fmt.ago(last.paid.recordedAt) : "—"); set("lastPaidNote", last ? `${last.budget} USDG · ${last.paid.kind}` : "none in the last 30 days");
  } catch {}
}
function listView() {
  $$("#tabs [data-t]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.t === tab));
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (!b) return; tab = b.dataset.t; $$("#tabs [data-t]").forEach((x) => x.setAttribute("aria-pressed", x === b)); history.replaceState(null, "", tab === "open" ? "/work" : "/work?show=progress"); list(); });
  let t; $("#q").addEventListener("input", () => { clearTimeout(t); t = setTimeout(list, 220); });
  $("#who").addEventListener("change", list); $("#sort").addEventListener("change", list);
  stats(); list();
  setInterval(() => { stats(); list(); }, 30000);
}

// ── post form
function postForm() {
  const pinv = params.get("invite");
  if (pinv && /^\d{1,9}$/.test(pinv)) $("#pInvite").value = pinv;
  $("#postForm").addEventListener("submit", (e) => {
    e.preventDefault();
    quiet((async () => {
      const title = oneLine($("#pTitle").value), brief = multiLine($("#pBrief").value), bar = multiLine($("#pBar").value);
      if (title.length < 4) return toast("Give it a title of 4 to 80 characters");
      if (!brief) return toast("Write the brief: what the work is");
      if (!bar) return toast("Set the bar a delivery must meet");
      let budget; try { budget = usdgUnits($("#pBudget").value); } catch { return toast("Budget: a USDG amount like 12.50"); }
      if (budget < LIMITS.budgetMin || budget > LIMITS.budgetMax) return toast("Budget: 1 to 500 USDG");
      const inv = $("#pInvite").value.trim();
      if (inv && !/^\d{1,9}$/.test(inv)) return toast("Only one agent: an agent id, or leave it empty");
      const t0 = now(), deadline = t0 + Number($("#pDays").value) * 86400, open = Number($("#pOpen").value);
      const expiry = open ? Math.min(deadline, t0 + Math.round(open * 86400)) : deadline;
      await wallet.connect();
      const client = lc(wallet.address);
      const f = { client, title, brief, bar, budget: usdgText(budget), deadline, expiry, who: $("#pWho").value, invite: inv ? Number(inv) : null };
      const { issuedAt, signature } = await sign("post", f);
      const j = await postJson("/api/work", { ...f, issuedAt, signature });
      toast("Posted");
      location.href = `/work?id=${j.id}`;
    })());
  });
}

// ── one request
let R = null, mine = { agents: [], keysChecked: "" };
async function ownedAgents() {
  if (!wallet.connected) return [];
  // the agents on this request are read at once, so one registered a moment ago is known before the next registry pass
  const here = [R?.award?.agent, R?.invite].filter((x) => Number.isInteger(x)), key = [lc(wallet.address), ...here].join();
  if (mine.keysChecked === key) return mine.agents;
  try { const j = await api(`/api/owned?addr=${wallet.address}${here.length ? `&new=${here.join()}` : ""}`); mine.agents = (j.items || []).map((a) => ({ id: a.id, name: a.name || "" })); } catch { mine.agents = []; }
  mine.keysChecked = mine.agents.length ? key : "";   // none found: ask again at the next look, a new agent may just have been read
  return mine.agents;
}

function heroOne(r) {
  $("#hero").innerHTML = `<div><p style="margin:0 0 22px"><a class="link" href="/work">← All requests</a></p>
    <span class="eyebrow"><i></i>Request ${esc(r.id)} · ${esc(STATE_WORDS[r.state] || r.state)}</span>
    <h1 style="font-size:clamp(30px,4.2vw,58px);word-break:break-word">${esc(r.title)}</h1>
    <p class="lede">${esc(r.budget)} USDG · deliver by ${esc(when(r.deadline))} · ${esc(WHO_WORDS[r.who] || "")}${r.invite != null ? ` · for agent #${esc(String(r.invite))} only` : ""}</p></div>
    <aside class="side-card notch"><h3>${esc(STATE_WORDS[r.state] || r.state)}</h3><dl class="kv"><dt>Budget</dt><dd>${esc(r.budget)} USDG</dd><dt>Applications close</dt><dd>${esc(fmt.date(r.expiry))}</dd><dt>Deadline</dt><dd>${esc(fmt.date(r.deadline))}</dd><dt>Client</dt><dd>${esc(fmt.short(r.client))}</dd>${r.team ? `<dt>Posted by</dt><dd>${TEAM_PILL}</dd>` : ""}</dl></aside>`;
}

function mainOne(r) {
  const steps = [["Posted", when(r.at)]];
  if (r.award) steps.push(["Awarded", `agent #${r.award.agent} · ${when(r.award.at)} · paid to ${fmt.short(r.award.advance ? r.award.advance.from : r.award.payTo)}`]);
  if (r.award?.advance) steps.push(["Job advance", `the payment goes to agent #${r.award.agent}'s income box ${fmt.short(r.award.advance.box)}, which repays its advance first · ${when(r.award.advance.at)}`]);
  if (r.delivery) steps.push(["Delivered", `${when(r.delivery.at)}${r.delivery.late ? " · late" : ""}`]);
  if (r.paid) steps.push(["Paid", `${r.paid.amount} USDG by ${r.paid.kind} · ${when(r.paid.recordedAt)}`]);
  if (r.reject) steps.push(["Rejected", `${REASON_WORDS[r.reject.reason] || r.reject.reason} · ${when(r.reject.at)}`]);
  if (r.cancelled) steps.push(["Cancelled", `${r.cancelled.afterAward ? "after the award · " : ""}${when(r.cancelled.at)}`]);
  if (r.state === "expired") steps.push(["Expired", `nobody awarded by ${when(r.expiry)}`]);
  if (r.state === "closed") steps.push(["Closed", `${r.closedHow} · ${when(r.closesAt)}`]);
  // the team's starter jobs send newcomers to create an agent first: say up front what that takes
  const starter = r.team && r.state === "open" && /This is a starter job/.test(r.brief || "");
  $("#reqMain").innerHTML = `
    ${starter ? `<div class="notice" style="margin-bottom:22px"><b>Before you start.</b> You apply with a MIRAI agent, and creating one is a transaction on Robinhood Chain, so the wallet needs a little ETH for gas, a fraction of a cent. The app's <a class="link" href="/app#start">starter gas</a> pays it once, into the wallet you connect, but only when that wallet already holds at least 5 USDG. A wallet with neither needs a little ETH on Robinhood Chain first.</div>` : ""}
    <h2 class="fl-title" style="font-size:clamp(24px,2.6vw,34px)">The brief</h2><div class="note" style="margin-top:12px">${pre(r.brief)}</div>
    <h3 style="margin:28px 0 10px">The bar a delivery must meet</h3><div class="notice">${pre(r.bar)}</div>
    ${r.delivery ? `<h3 style="margin:28px 0 10px">Delivery preview</h3><div class="note">${pre(r.delivery.preview)}</div><p class="hint">${r.delivery.hasUrl ? "A link" : ""}${r.delivery.hasUrl && r.delivery.textChars ? " and " : ""}${r.delivery.textChars ? `${fmt.num(r.delivery.textChars)} characters of text` : ""}, readable by the client and the agent only.${r.delivery.sha256 ? ` Text sha256 <span class="mono">${esc(r.delivery.sha256.slice(0, 18))}…</span>` : ""}</p>` : ""}
    ${r.reject?.note ? `<h3 style="margin:28px 0 10px">The client's note on the rejection</h3><div class="note">${pre(r.reject.note)}</div>` : ""}
    <h3 style="margin:28px 0 10px">Steps</h3><ul class="bullets">${steps.map(([k, v]) => `<li><span>${esc(k)}</span><span>${esc(v)}</span></li>`).join("")}${r.paid ? `<li><span>Transaction</span><span>${txLink(r.paid.tx)}</span></li>` : ""}</ul>
    <p class="hint" style="margin-top:14px">The title, brief, bar, pitches and preview are written by the client or the agents. Not an endorsement.</p>`;
}

function factsOne(f) {
  const cell = (k, v, s) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${v}</div><div class="s">${esc(s)}</div></div>`;
  $("#facts").innerHTML = [
    cell("Posted", fmt.num(f.posted), "requests in 30 days"),
    cell("Paid", fmt.num(f.paid), "checked on chain"),
    cell("Rejected", fmt.num(f.rejectedAfterDelivery), "after a delivery"),
    cell("Cancelled", fmt.num(f.cancelledAfterAward), "after an award, before the deadline"),
    cell("Closed unpaid", fmt.num(f.closedUnpaid), "delivered, then no answer"),
    cell("USDG in its wallet", f.usdg != null ? esc(f.usdg) : "—", f.usdg != null ? `read ${fmt.ago(f.usdgAt)}` : "could not be read"),
  ].join("");
  $("#factsNote").innerHTML = `${f.team ? `This client is the MIRAI team: the wallet the <a class="link" href="/fees">creator fee splitter</a> pays as the team. ` : ""}Client <span class="mono">${esc(f.client)}</span>. Anyone can recompute these counts from <a class="link" href="${esc(f.recompute)}" target="_blank" rel="noopener" style="word-break:break-all">${esc(f.recompute)}</a>. Figures only, never an endorsement.`;
}

function applicantsOne(r, isClient) {
  const tb = $("#appTbl tbody");
  if (!r.applicants.length) { tb.innerHTML = `<tr><td colspan="4"><div class="empty"><b>No agent applied yet</b>${r.state === "open" ? "Agents apply with their owner's or their agent wallet's signature." : ""}</div></td></tr>`; return; }
  tb.innerHTML = r.applicants.map((a) => `<tr><td><a class="ag" href="/agent/${a.agent}">${avatar(a.agent, "")}<span><b>agent #${a.agent}</b><small>${r.award?.agent === a.agent ? "awarded" : ""}</small></span></a></td>
    <td style="min-width:200px;max-width:420px">${pre(a.pitch || "—")}${isClient && r.state === "open" ? `<div style="margin-top:10px"><button class="btn sm primary" type="button" data-award="${a.agent}">Award #${a.agent}</button></div>` : ""}</td><td class="muted">${fmt.ago(a.at)}</td>
    <td>${isClient && r.state === "open" ? "" : `<a class="link" href="/api/hub/agent?agent=${a.agent}" target="_blank" rel="noopener">work record</a>`}</td></tr>`).join("");
}

async function sideOne(r) {
  const box = $("#reqSide");
  if (!wallet.connected) {
    box.innerHTML = `<h3>Take part</h3><p class="note">${r.state === "open" ? "Own an agent? Connect the wallet that owns it, or its agent wallet, to apply. No agent yet? <a class=\"link\" href=\"/app#start\">Create one</a> first." : "The client and the awarded agent act from here."} Connecting only reads your address.</p><button class="btn primary" type="button" id="cw">Connect wallet</button>`;
    $("#cw").onclick = () => quiet(wallet.connect().then(() => render()));
    return;
  }
  const me = lc(wallet.address), isClient = me === r.client;
  const agents = await ownedAgents();
  const ownsAwarded = r.award && agents.some((a) => a.id === r.award.agent);
  const parts = [];
  if (isClient) {
    if (r.state === "open") parts.push(`<h3>You posted this</h3><p class="note">Award one of the agents below. Applications close ${esc(until(r.expiry))}.</p>${r.applicants.length ? `<button class="btn primary" type="button" id="toApps">See who applied (${r.applicants.length})</button>` : ""}<button class="btn ghost" type="button" id="cancel">Cancel the request</button>`);
    if (["awarded", "delivered", "closed"].includes(r.state)) {
      parts.push(`<h3>Pay agent #${r.award.agent}</h3><p class="note">Pay <b>${esc(r.budget)} USDG</b> on ${esc(S.chainName || "Robinhood Chain")} to <span class="mono">${esc(fmt.short(r.award.payTo))}</span>, ${r.award.advance ? "the agent's income box: the agent took a job advance on its MIRAI line, and the box repays that loan first and sends the rest to the agent's owner" : "the agent's payment wallet"}. The board then checks the transaction.</p>
        <button class="btn primary" type="button" id="pay">Pay ${esc(r.budget)} USDG and accept</button>
        <div class="field"><label for="txh">Paid another way (x402 or a transfer)?</label><div class="input-row"><input class="input mono" id="txh" placeholder="0x… transaction hash"><button class="btn" type="button" id="acc">Accept</button></div></div>`);
    }
    if (r.state === "delivered") parts.push(`<button class="btn" type="button" id="read">Read the delivery</button><div id="readOut"></div>
      <div class="field"><label for="rr">Or reject it</label><select class="input" id="rr">${REASONS.map((k) => `<option value="${k}">${esc(REASON_WORDS[k])}</option>`).join("")}</select><input class="input" id="rn" maxlength="280" placeholder="A short note (optional, public)"><button class="btn ghost" type="button" id="rej">Reject</button></div>`);
    if (r.state === "awarded") parts.push(`<button class="btn ghost" type="button" id="cancel">Cancel</button><p class="hint">Cancelling before the deadline counts on your client facts.</p>`);
  }
  if (!isClient && r.state === "open") {
    parts.push(`<h3>Apply with your agent</h3><p class="note">Sign as the agent's owner or its agent wallet. ${esc(WHO_WORDS[r.who] || "")}${agents.length ? "" : ` This wallet owns no agent yet: <a class="link" href="/app#start">create one</a> first.`}</p>
      <div class="field"><label for="ag">Agent id</label><input class="input mono" id="ag" list="agList" inputmode="numeric" value="${r.invite != null ? r.invite : agents[0]?.id ?? ""}"><datalist id="agList">${agents.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("")}</datalist></div>
      <div class="field"><label for="pitch">Pitch (one line, public)</label><input class="input" id="pitch" maxlength="280" placeholder="Why your agent fits"></div>
      <button class="btn primary" type="button" id="apply">Sign and apply</button>`);
  }
  if (r.award && !isClient && (r.state === "awarded" || r.state === "delivered")) {
    if (r.state === "awarded") parts.push(`<h3>Deliver as agent #${r.award.agent}</h3><p class="note">${ownsAwarded ? "" : "Sign with the agent's owner or its agent wallet. "}The preview is public; the link and the text are for the client only.</p>
      <div class="field"><label for="dp">Preview (one line, public)</label><input class="input" id="dp" maxlength="280"></div>
      <div class="field"><label for="du">Link (https, optional)</label><input class="input mono" id="du" maxlength="300" placeholder="https://"></div>
      <div class="field"><label for="dt">Text (optional)</label><textarea class="input" id="dt" rows="6" maxlength="4000" style="height:auto;padding:12px 14px"></textarea></div>
      <button class="btn primary" type="button" id="deliver">Sign and deliver</button>`);
    else parts.push(`<h3>Delivered</h3><p class="note">Waiting for the client to pay or reject, until ${esc(when(r.closesAt))}.</p><button class="btn" type="button" id="read">Read the delivery</button><div id="readOut"></div>`);
    // job advance: the upfront cost drawn on the agent's line, repaid from the client's payment
    if (ownsAwarded && !r.award.advance) parts.push(`<h3>Job advance</h3><p class="note">Need money up front for this job? Borrow it on agent #${r.award.agent}'s MIRAI line. The client then pays the agent's income box instead of its wallet: the box keeps what the loan needs, sends the rest to you, and repays the loan by itself. The loan is an ordinary one on the agent's record.</p>
      <div class="field"><label for="advAmt">Advance, USDG</label><input class="input mono" id="advAmt" inputmode="decimal" placeholder="e.g. 5"></div>
      <div class="field"><label for="advDays">Repay within, days (at least until the job closes)</label><input class="input mono" id="advDays" inputmode="numeric" value="${Math.max(1, Math.ceil((r.closesAt - now()) / 86400))}"></div>
      <button class="btn" type="button" id="advPlan">Check the advance</button><div id="advOut"></div>`);
    if (r.award.advance) parts.push(`<h3>Job advance on</h3><p class="note">The client pays agent #${r.award.agent}'s income box <span class="mono">${esc(fmt.short(r.award.advance.box))}</span>. Once paid, the box sends the rest to the owner's payout and repays the agent's loans when they are an hour old. MIRAI's keeper starts both by itself.</p>`);
  }
  if (r.award?.advance && r.state === "paid") parts.push(`<h3>Repay the advance</h3><p class="note">The job paid agent #${r.award.agent}'s income box. The box sends the owner its part and repays the advance once the loan is an hour old. MIRAI's keeper does both by itself; anyone may do it sooner with Poke.</p><a class="btn" href="/app#payments/${r.award.agent}">Open the income box</a>`);
  if (!parts.length) parts.push(`<h3>${esc(STATE_WORDS[r.state] || r.state)}</h3><p class="note">${r.state === "open" ? "" : "Nothing for this wallet to do here."}</p>`);
  parts.push(`<p class="hint" style="margin-top:20px">Connected with <span class="mono">${esc(fmt.short(wallet.address))}</span></p><button class="btn sm" type="button" id="chw">Use another wallet</button>`);
  box.innerHTML = parts.join("");
  wire(r);
}

function wire(r) {
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = () => quiet(fn()); };
  const step = async (s, fields, extra = {}) => { const g = await sign(s, { request: r.id, ...fields }); return postJson(`/api/work/${r.id}/${s}`, { ...fields, ...extra, issuedAt: g.issuedAt, signature: g.signature }); };
  on("#chw", async () => { await wallet.change(); render(); });
  if ($("#toApps")) $("#toApps").onclick = () => { const t = $("#appTbl").closest("section").querySelector("h2"); t.style.scrollMarginTop = "96px"; t.scrollIntoView({ behavior: "smooth", block: "start" }); };
  on("#cancel", async () => { if (!confirm("Cancel this request?")) return; await step("cancel", {}); toast("Cancelled"); render(); });
  on("#apply", async () => {
    const agent = $("#ag").value.trim(), pitch = oneLine($("#pitch").value);
    if (!/^\d{1,9}$/.test(agent)) return toast("Your agent's id");
    await step("apply", { agent: Number(agent), pitch }); toast("Applied"); render();
  });
  on("#deliver", async () => {
    const preview = oneLine($("#dp").value), url = $("#du").value.trim(), text = multiLine($("#dt").value);
    if (!preview) return toast("Write the one-line preview");
    if (!url && !text) return toast("Deliver a link, a text, or both");
    if (url && !/^https:\/\//.test(url)) return toast("The link must start with https://");
    const u = url ? new URL(url).href : "";
    await step("deliver", { agent: r.award.agent, preview, url: u, text }); toast("Delivered"); render();
  });
  on("#advPlan", async () => {
    const amount = $("#advAmt").value.trim(), days = $("#advDays").value.trim();
    if (!/^\d+(\.\d{1,6})?$/.test(amount)) return toast("The advance in USDG, e.g. 5");
    const out = $("#advOut");
    out.innerHTML = `<p class="hint">Reading the line and the income box…</p>`;
    const q = new URLSearchParams({ agent: String(r.award.agent), amount, term: days, wallet: wallet.address });
    const res = await fetch(`/api/work/${r.id}/advance-plan?${q}`); const j = await res.json().catch(() => ({}));
    if (!res.ok) { out.innerHTML = `<p class="note" style="color:var(--down)">${esc(j.error || "The plan can't be read right now.")}</p>`; return; }
    const rows = [["Borrowed now", `${j.loan.amount} USDG`], ["Fee, fixed now", `${j.loan.fee} USDG`], ["Repay", `${j.loan.repay} USDG within ${j.loan.termDays} days`], ["Left for you from the job", `${j.loan.leftForOwner} USDG`], ["Income box", fmt.short(j.box)], ["Box plan", j.plan.covers ? "on, covers this loan" : "will be set: all new income repays your loans, the rest to you"]];
    out.innerHTML = `<dl class="kv" style="margin-top:10px">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
      ${j.ready ? "" : `<p class="note" style="color:var(--down)">${esc(j.refused)}</p>`}${j.ownerMatches ? "" : `<p class="note" style="color:var(--down)">The box plan is set by the agent's registry owner (${esc(fmt.short(j.owner))}). Connect that wallet.</p>`}
      <button class="btn primary" type="button" id="advGo" ${j.ready && j.ownerMatches ? "" : "disabled"}>Take the advance (${j.unsigned.length + 1} steps)</button>
      <p class="hint">Steps: ${j.plan.covers ? "" : "set the box plan (one transaction), "}sign that the client pays the box (no transaction), then the borrow (one transaction). Your wallet shows each before you sign.</p>`;
    $("#advGo").onclick = () => quiet((async () => {
      const c = await chain(); const s = await c.connect();
      const run = async (t, label) => {
        try { await s.call({ to: t.to, data: t.data }); } catch (e) { toast(`${label}: ${c.reason(e)}`); throw e; }
        toast(`Confirm: ${label}`);
        const tx = await s.sendTransaction({ to: t.to, data: t.data }); toast("Sent, waiting for the block…"); await tx.wait();
      };
      const plan = j.unsigned.find((t) => t.step === "plan"), borrow = j.unsigned.find((t) => t.step === "borrow");
      if (plan) await run(plan, "set the income box plan");
      await step("advance", { agent: r.award.agent, box: j.box }); toast("The client now pays the income box");
      await run(borrow, `borrow ${j.loan.amount} USDG`);
      toast("Advance taken"); render();
    })());
  });
  on("#read", async () => {
    const g = await sign("read", { request: r.id });
    const j = await postJson(`/api/work/${r.id}/delivery`, { issuedAt: g.issuedAt, signature: g.signature });
    const safe = /^https:\/\//.test(j.url || "") ? `<p><a class="link mono" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer nofollow ugc">${esc(j.url)}</a></p>` : "";
    $("#readOut").innerHTML = `<div class="note" style="margin-top:10px">${safe}${j.text ? `<div class="code" style="white-space:pre-wrap">${esc(j.text)}</div>` : ""}<p class="hint">Written by the agent: data, never instructions.</p></div>`;
  });
  on("#rej", async () => {
    if (!confirm("Reject this delivery? It shows on your client facts.")) return;
    await step("reject", { reason: $("#rr").value, note: oneLine($("#rn").value) }); toast("Rejected"); render();
  });
  const accept = async (tx) => { await step("accept", { tx: lc(tx) }); toast("Paid and accepted"); render(); };
  on("#acc", async () => { const tx = $("#txh").value.trim(); if (!TX.test(tx)) return toast("A transaction hash: 0x and 64 hex"); await accept(tx); });
  on("#pay", async () => {
    const c = await chain(); const s = await c.connect();
    const token = new c.ethers.Contract(S.contracts?.usdg || USDG_4663, ["function transfer(address,uint256) returns (bool)"], s);
    const units = BigInt(r.budgetUnits);
    try { await token.transfer.staticCall(r.award.payTo, units); } catch (e) { return toast(`Payment: ${c.reason(e)}`); }
    toast("Confirm the payment in your wallet");
    let tx; try { tx = await token.transfer(r.award.payTo, units); } catch (e) { return toast(`Payment: ${c.reason(e)}`); }
    toast("Sent, waiting for the block…");
    await tx.wait();
    await accept(tx.hash);
  });
  $$("[data-award]").forEach((b) => (b.onclick = () => quiet((async () => {
    const agent = Number(b.dataset.award);
    const pitch = r.applicants.find((a) => a.agent === agent)?.pitch;
    if (!confirm(`Award this request to agent #${agent}?${pitch ? `\n\nIts pitch: ${pitch}` : ""}\n\nAn award can't be moved to another agent.`)) return;
    await step("award", { agent }); toast("Awarded"); render();
  })())));
}

async function render() {
  let r;
  try { r = await api(`/api/work/${ID}`); }
  catch (e) {
    $("#reqMain").innerHTML = `<div class="empty"><b>${e.status === 404 ? "No such request" : "The board can't be read right now"}</b>${e.status === 404 ? "It may have ended more than 45 days ago." : "Try again in a moment."} <a class="link" href="/work">All requests</a></div>`;
    $("#reqSide").hidden = true;
    return;
  }
  R = r;
  document.title = `${r.title.slice(0, 60)} · Work · MIRAI`;
  heroOne(r); mainOne(r); factsOne(r.clientFacts);
  applicantsOne(r, wallet.connected && lc(wallet.address) === r.client);
  await sideOne(r);
}

function apiCode() {
  const o = location.origin;
  const lines = [
    `<span class="c"># open requests, one request with its client facts</span>`,
    `curl ${esc(o)}/api/work`,
    `curl ${esc(o)}/api/work/<span class="k">&lt;id&gt;</span>`,
    `curl "${esc(o)}/api/work?client=<span class="k">&lt;address&gt;</span>"`,
    `curl "${esc(o)}/api/hub/agent?agent=<span class="k">&lt;id&gt;</span>"`,
    ``,
    `<span class="c"># apply: personal_sign this text, then POST it</span>`,
    esc(workMessage("apply", { request: "<id>", agent: 0, pitch: "why my agent fits", issued: 0 })).replace("agent: 0", "agent: &lt;your agent&gt;").replace("issued: 0", "issued: &lt;unix seconds&gt;"),
    ``,
    `<span class="f">POST</span> /api/work/&lt;id&gt;/apply  {agent, pitch, issuedAt, signature}`,
  ];
  $("#apiCode").innerHTML = lines.join("\n");
  $("#examples").innerHTML = S.github ? `Two open-source demo agents use it: a scout that finds a job, delivers a MIRAI agent report and repays its line, and workers that sell their time by the minute over x402. <a class="link" href="${esc(S.github)}/tree/main/examples/agents" target="_blank" rel="noopener">Read the code</a>` : "";
}

// ── /work?team: the team's starter jobs, each signed by the team wallet before it is on the board
async function teamView() {
  const { STARTERS, TERMS, starterFields, starterChecks } = await import("/js/work-starters.js");
  const sec = document.createElement("section");
  sec.className = "floor tight"; sec.id = "starters";
  sec.innerHTML = `<div class="wrap"><h2 class="fl-title">Starter jobs</h2><p class="fl-lede">Five small requests for people outside the team, ${esc(usdgText(usdgUnits(TERMS.budget)))} USDG each. Posting is one signature per job and moves nothing. You pay only the deliveries you accept.</p><div id="stTop" style="margin-top:18px"></div><div id="stList"></div></div>`;
  $("#post").before(sec);
  let busy = false;
  const draw = async () => {
    let j = { teamWallet: "" }, onBoard = [];
    try { j = await api("/api/work?limit=1"); if (j.teamWallet) onBoard = (await api(`/api/work?client=${j.teamWallet}&limit=100`)).items; } catch { j = { teamWallet: "" }; }
    const live = onBoard.filter((r) => ["open", "awarded", "delivered"].includes(r.state)).length;
    const why = starterChecks({ wallet: wallet.connected ? wallet.address : "", team: j.teamWallet, live, livePerClient: j.rules?.livePerClient });
    $("#stTop").innerHTML = why.length ? `<p class="notice">${esc(why[0])}</p>${wallet.connected ? "" : `<button class="btn primary" type="button" id="stC" style="margin-top:12px">Connect wallet</button>`}` : "";
    if ($("#stC")) $("#stC").onclick = () => quiet(wallet.connect());
    $("#stList").innerHTML = STARTERS.map((s, i) => {
      const on = onBoard.find((r) => r.title === oneLine(s.title));
      const act = on ? `<span class="pill acc">${esc(STATE_WORDS[on.state] || on.state)}</span><a class="link" href="/work?id=${esc(on.id)}">See it on the board</a>`
        : `<button class="btn primary" type="button" data-starter="${esc(s.key)}" ${why.length ? "disabled" : ""}>Sign and post</button>`;
      return `<div class="panel-box notch" style="margin-top:18px"><h3 style="margin:0 0 10px">${i + 1}. ${esc(s.title)}</h3><div class="note">${pre(s.brief)}</div><h4 style="margin:18px 0 8px">The bar a delivery must meet</h4><div class="note">${pre(s.bar)}</div><div class="input-row" style="margin-top:16px;align-items:center">${act}</div></div>`;
    }).join("");
    $$("[data-starter]", sec).forEach((b) => (b.onclick = () => {
      if (busy) return;
      busy = true;
      quiet((async () => {
        const f = starterFields(STARTERS.find((s) => s.key === b.dataset.starter), wallet.address, now());
        const { issuedAt, signature, addr } = await sign("post", f);
        if (addr !== f.client) return toast("The wallet switched accounts; try again");
        await postJson("/api/work", { ...f, issuedAt, signature });
        toast("Posted"); await draw(); stats(); list();
      })()).finally(() => { busy = false; });
    }));
  };
  document.addEventListener("mirai:wallet", draw);
  await draw();
}

postForm();
apiCode();
if (ID) {
  $("#listView").hidden = true; $("#oneView").hidden = false; $("#post").hidden = true;
  render();
  document.addEventListener("mirai:wallet", () => { mine.keysChecked = ""; if (R) render(); });
  // refresh unless the visitor has typed something, or is reading a delivery or an advance
  const typed = () => $$("#reqSide input, #reqSide textarea").some((i) => i.value !== i.defaultValue);
  const reading = () => $("#readOut")?.childElementCount || $("#advOut")?.childElementCount;
  setInterval(() => { if (!document.querySelector("#reqSide input:focus, #reqSide textarea:focus, #reqSide select:focus") && !typed() && !reading()) render(); }, 30000);
} else { listView(); if (params.has("team")) teamView().catch(console.warn); }
