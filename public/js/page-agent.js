import { M, fmt, api, I } from "/js/site.js";
import { avatar, label, sourceName, r7 } from "/js/ui.js";
const { $, esc, S } = M;
const seg = location.pathname.split("/").pop(); const id = /^\d+$/.test(seg) ? Number(seg) : Number(new URLSearchParams(location.search).get("id") || -1);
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
    <div class="score-big"><b>${a.inPool ? fmt.num(a.score || 0) : "—"}</b><span>score / 1,000 · ${a.inPool ? tierName[a.tier] || "" : "not on MIRAI yet"}</span></div>`;
  $("#desc").textContent = a.description || "";
  const st = a.inPool ? [
    ["Loans repaid", fmt.num(a.repaidN || 0), `${fmt.num(a.qualified || 0)} week-long · ${fmt.num(a.late || 0)} late`],
    ["Total repaid", fmt.usd(a.repaid || 0), "principal + fees"],
    ["Line", a.line ? fmt.usd(a.line, 0) : "—", a.line ? `${fmt.usd(a.available || 0, 0)} free · ${sourceName[a.source] || ""}` : "no line right now"],
    ["Last 7 days", r7(a), `last repaid ${fmt.ago(a.lastRepaidAt)}`],
  ] : [["On MIRAI", "Not yet", "no line, no loans"], ["Registered", "#" + a.id, a.origin || "ERC-8004 registry"], ["x402", a.x402 ? "Yes" : "No", "per its registration file"], ["Services", fmt.num(a.services?.length || 0), (a.services || []).slice(0, 3).join(", ") || "—"]];
  $("#astats").innerHTML = st.map(([k, v, s]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(s)}</div></div>`).join("");
  const days = a.firstLineAt ? Math.floor(((a.now || Date.now() / 1000) - a.firstLineAt) / 86400) : 0;
  const parts = [
    ["Dollar-days repaid", Math.min(400, (a.dollarDays || 0) / 10), 400],
    ["Week-long loans", Math.min(200, 20 * (a.qualified || 0)), 200],
    ["Backing at risk", Math.min(150, (a.line || 0) / 5), 150],
    ["Time enrolled", Math.min(150, 2 * days), 150],
    ["Late repayments", -10 * (a.late || 0), 0],
  ];
  $("#parts").innerHTML = a.inPool
    ? parts.map(([k, v, max]) => `<div><span class="muted">${k}</span><div class="bar"><i style="width:${max ? Math.max(0, (v / max) * 100) : 0}%;${v < 0 ? "background:var(--down)" : ""}"></i></div><span class="num">${v < 0 ? "" : "+"}${Math.round(v)}</span></div>`).join("") + `<p class="hint">The contract's own score is ${fmt.num(a.score || 0)}. A default sets it to 0 for good.</p>`
    : `<div class="empty"><b>No record yet</b>This agent hasn't borrowed from the MIRAI pool. Its owner can open a first line on <a class="link" href="/start">Start</a>.</div>`;
  $("#lineBox").innerHTML = a.inPool && a.line
    ? `<h3>What backs this line</h3><dl class="kv"><dt>Backer</dt><dd><a href="/agent/${a.sponsor}">${esc(a.sponsorName || sourceName[a.source] || "#" + a.sponsor)}</a></dd><dt>Line</dt><dd>${fmt.usd(a.line, 2)}</dd><dt>In use</dt><dd>${fmt.usd(a.out || 0, 2)}</dd><dt>Free</dt><dd>${fmt.usd(a.available || 0, 2)}</dd><dt>Fee</dt><dd>1% / 30 days</dd></dl><a class="btn primary" href="/go?agent=${a.id}">Borrow or repay in Go mode</a><a class="link" href="/api/check?agent=${a.id}" target="_blank">Check API ${I.out}</a>`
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
}
load();
setInterval(load, 30000);
