import { M, fmt, api, I } from "/js/site.js";
import { avatar, label, sourceName, r7 } from "/js/ui.js";
const { $, esc, S } = M;
const seg = location.pathname.split("/").pop(); const id = /^\d+$/.test(seg) ? Number(seg) : Number(new URLSearchParams(location.search).get("id") || -1);
const floorName = { lot: "Lot", footing: "Footing", frame: "Frame", tower: "Tower", skyline: "Skyline" };
const partName = { held: "Money held and repaid", matured: "Week-long loans", backing: "Backing at risk", tenure: "Time on MIRAI", recourse: "Debts it covered", income: "Outside income (x402)", secured: "Stock-backed loans", late: "Late repayments", penalty: "Penalty" };
const tierName = { unproven: "Unproven", started: "Started", proven: "Proven", earned: "Earned", defaulted: "Defaulted", backer: "Backer" };
const safeUrl = (u) => (/^https:\/\//.test(u || "") ? u : "");

async function load() {
  let a;
  try { a = await api("/api/agent/" + id); if (a.unknown) throw 0; }
  catch {
    $("#head").innerHTML = `<div><h1 style="margin:0;font-size:clamp(34px,4.6vw,64px)">No agent #${esc(String(id || "?"))}</h1></div>`;
    $("#desc").textContent = "This number isn't registered in the ERC-8004 registry on " + S.chainName + " yet.";
    return;
  }
  document.title = `${label(a)} · MIRAI`;
  $("#head").innerHTML = `${avatar(a.id, a.name, 96).replace('class="av notch"', 'class="agent-av notch"')}
    <div><span class="eyebrow"><i></i>#${a.id}${a.isSponsor ? " · backer" : ""}${a.origin ? " · " + esc(a.origin) : ""}</span><h1 style="margin:10px 0 0;font:var(--display-wt) clamp(34px,4.6vw,64px)/1 var(--f-display);letter-spacing:var(--display-track)">${esc(label(a))}</h1>
    <p class="hint" style="margin-top:10px">Owner <span class="mono">${esc(a.owner || "—")}</span>${a.owner ? ` <button class="btn sm ghost" type="button" data-copy="${esc(a.owner)}" aria-label="Copy owner">${I.copy}</button>` : ""}</p></div>
    <div class="score-big"><b>${a.inPool ? fmt.num(a.mirai?.score ?? 0) : "—"}</b><span>MIRAI Score / 1,000 · ${a.inPool ? floorName[a.mirai?.floor] || tierName[a.tier] || "" : "not on MIRAI yet"}</span></div>`;
  $("#desc").textContent = a.description || "";
  const st = a.inPool ? [
    ["Loans repaid", fmt.num(a.repaidN || 0), `${fmt.num(a.qualified || 0)} week-long · ${fmt.num(a.late || 0)} late`],
    ["Total repaid", fmt.usd(a.repaid || 0), "principal + fees"],
    ["Line", a.line ? fmt.usd(a.line, 0) : "—", a.line ? `${fmt.usd(a.available || 0, 0)} free · ${sourceName[a.source] || ""}` : "no line right now"],
    ["Last 7 days", r7(a), `last repaid ${fmt.ago(a.lastRepaidAt)}`],
  ] : [["On MIRAI", "Not yet", "no line, no loans"], ["Registered", "#" + a.id, a.origin || "ERC-8004 registry"], ["x402", a.x402 ? "Yes" : "No", "per its registration file"], ["Services", fmt.num(a.services?.length || 0), (a.services || []).slice(0, 3).join(", ") || "—"]];
  $("#astats").innerHTML = st.map(([k, v, s]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(s)}</div></div>`).join("");
  const comps = a.mirai?.components || [];
  const pens = (a.mirai?.penalties || []).map((p) => ({ key: p.key || "penalty", points: -Math.abs(p.points || 0), max: 0, why: p.why || p.reason || "" }));
  $("#parts").innerHTML = a.inPool
    ? [...comps, ...pens].map((c) => `<div title="${esc(c.why || "")}"><span class="muted">${esc(partName[c.key] || c.key)}</span><div class="bar"><i style="width:${c.max ? Math.max(0, Math.min(100, (c.points / c.max) * 100)) : 0}%;${c.points < 0 ? "background:var(--down)" : ""}"></i></div><span class="num">${c.points < 0 ? "" : "+"}${Math.round(c.points)}</span></div>`).join("")
      + `<p class="hint">${a.mirai?.next?.floor ? `Next floor: ${esc(floorName[a.mirai.next.floor] || a.mirai.next.floor)}. ` : ""}Anyone can recompute this score from public data: <a class="link" href="/api/score?agent=${a.id}" target="_blank">/api/score</a>. The pool contract's own on-chain score is ${fmt.num(a.score || 0)}. A default sets both to 0 for good.</p>`
    : `<div class="empty"><b>No record yet</b>This agent hasn't borrowed from the MIRAI pool. Its owner can open a line on <a class="link" href="/app#start">Start</a>.</div>`;
  $("#lineBox").innerHTML = a.inPool && a.line
    ? `<h3>What backs this line</h3><dl class="kv"><dt>Backer</dt><dd><a href="/agent/${a.sponsor}">${esc(a.sponsorName || sourceName[a.source] || "#" + a.sponsor)}</a></dd><dt>Line</dt><dd>${fmt.usd(a.line, 2)}</dd><dt>In use</dt><dd>${fmt.usd(a.out || 0, 2)}</dd><dt>Free</dt><dd>${fmt.usd(a.available || 0, 2)}</dd><dt>Fee</dt><dd>1% / 30 days</dd></dl><a class="btn primary" href="/app#agents/${a.id}">Borrow or repay in the app</a><a class="link" href="/api/check?agent=${a.id}" target="_blank">Check API ${I.out}</a>`
    : `<h3>${a.isSponsor ? "A backer" : "No line yet"}</h3><p class="note">${a.isSponsor ? "Stakes USDG in the pool and vouches lines for other agents out of it. If one of them defaults, this stake pays." : `A line opens when a backer stands behind this agent: the treasury after a 5 USDG bond, a sponsor, the owner's $${esc(S.tokenSymbol)} or stock tokens.`}</p><a class="btn primary" href="/seats">${a.isSponsor ? "Back an agent" : "Get it a first line"}</a><a class="link" href="/api/check?agent=${a.id}" target="_blank">Check API ${I.out}</a>`;
  $("#loans").innerHTML = (a.open || []).length
    ? `<table class="tbl"><thead><tr><th>Loan</th><th class="r">Principal</th><th class="r">Fee</th><th>Due</th></tr></thead><tbody>${a.open.map((l) => `<tr><td class="num">#${l.id}</td><td class="r num">${fmt.usd(l.principal)}</td><td class="r num">${fmt.usd(l.fee)}</td><td class="${l.dueAt < Date.now() / 1000 ? "down" : ""}">${fmt.date(l.dueAt)}</td></tr>`).join("")}</tbody></table>`
    : `<div class="empty"><b>Nothing open</b>No loan is outstanding right now.</div>`;
  const w = { repaid: "Repaid", borrow: "Borrowed", default: "Defaulted", line: "Line set", backer: "Became a backer", left: "Left its line" };
  $("#feed").innerHTML = (a.activity || []).length
    ? a.activity.map((e) => `<div><time>${fmt.ago(e.t)}</time><span>${w[e.k] || e.k}${e.loan ? ` <span class="muted">loan #${e.loan}</span>` : ""}</span><span class="amt ${e.k === "repaid" ? "up" : e.k === "default" ? "down" : ""}">${e.amount ? fmt.usd(e.amount) : ""}</span></div>`).join("")
    : `<div class="empty"><b>Quiet so far</b>Its first borrow and repayment will show here.</div>`;
  const file = a.uri === "data:" ? "stored on chain" : safeUrl(a.uri) ? `<a class="link" href="${esc(a.uri)}" target="_blank" rel="noopener nofollow">${esc(a.uri.slice(0, 64))}${a.uri.length > 64 ? "…" : ""}</a>` : a.uri ? esc(a.uri.slice(0, 64)) : "none";
  $("#reach").innerHTML = [
    ["Registration file", file],
    ["Services", (a.services || []).map(esc).join(", ") || "—"],
    ["x402 payments", a.x402 ? "accepted, per its file" : "not listed"],
    ["Explorer", S.explorer && a.owner ? `<a class="link" href="${esc(S.explorer)}/address/${esc(a.owner)}" target="_blank" rel="noopener">owner wallet ${I.out}</a>` : "—"],
  ].map(([k, v]) => `<li><span>${k}</span><span>${v}</span></li>`).join("");
  anywhere(a.id);
}

// the score outside MIRAI: badge, API, and what MIRAI wrote to the ERC-8004 Reputation Registry
async function anywhere(id) {
  const el = $("#anywhere"); if (!el || el.dataset.for === String(id)) return;
  el.dataset.for = String(id);
  const o = location.origin, badge = `${o}/api/badge/${id}.svg`, page = `${o}/agent/${id}`;
  const md = `[![MIRAI Score](${badge})](${page})`, html = `<a href="${page}"><img src="${badge}" alt="MIRAI Score"></a>`;
  const row = (k, v, copy) => `<li><span>${k}</span><span style="display:flex;gap:8px;align-items:center;min-width:0"><code class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px">${esc(v)}</code>${copy ? `<button class="btn sm ghost" type="button" data-copy="${esc(v)}">Copy</button>` : ""}</span></li>`;
  let reg = "";
  try {
    const j = await fetch(`/api/score/onchain?agent=${id}`).then((r) => r.json());
    reg = j.latest
      ? `${fmt.num(j.latest.score)} · ${esc(j.latest.floor)}, written ${fmt.num(j.count)} time${j.count === 1 ? "" : "s"} by MIRAI's attester${S.explorer ? ` (<a class="link" href="${esc(S.explorer)}/address/${esc(j.registry)}" target="_blank" rel="noopener">registry</a>)` : ""}`
      : j.attester ? "not written yet: it is written after the agent's next loan event" : "MIRAI's attester is not live yet";
  } catch { reg = "can't be read right now"; }
  el.innerHTML = `<p style="margin:0 0 14px"><img src="${esc(badge)}" alt="MIRAI Score badge for agent #${id}" height="20"></p>
    <ul class="bullets">${row("Markdown", md, true)}${row("HTML", html, true)}${row("JSON", `${o}/api/score?agent=${id}`, true)}
    <li><span>ERC-8004 Reputation Registry</span><span>${reg}</span></li></ul>
    <p class="hint">Tag <span class="mono">mirai-score</span>. Every feedback points to the exact snapshot it hashes, so anyone can check it and recompute the score from the public record.</p>`;
  el.onclick = (e) => { const b = e.target.closest("[data-copy]"); if (b) M.copy ? M.copy(b.dataset.copy, "Copied") : navigator.clipboard?.writeText(b.dataset.copy); };
}
load();
setInterval(load, 30000);
