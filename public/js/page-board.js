import { M, fmt, api } from "/js/site.js";
import { agentCell, lineCell, r7, label, avatar, sourceName } from "/js/ui.js";
const { $, $$, esc, S } = M;
const params = new URLSearchParams(location.search);
let tab = ["agents", "activity", "directory", "origins"].includes(params.get("tab")) ? params.get("tab") : "agents";
let kind = "", dirOff = 0, dirItems = [], poolIds = new Set();

function show(t) {
  tab = t;
  $$("#tabs [data-t]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.t === t));
  $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== t));
  history.replaceState(null, "", t === "agents" ? "/board" : "/board?tab=" + t);
  ({ agents, activity, directory: () => directory(true), origins })[t]();
}
$("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (b) show(b.dataset.t); });

async function stats() {
  const s = await api("/api/stats");
  const t = s.totals || {};
  const set = (k, v) => { const el = $(`[data-s="${k}"]`); if (el) el.innerHTML = v; };
  set("agents", fmt.num(s.agents)); set("agentsNote", s.deployed ? `${fmt.num(s.sponsors)} backers · ${fmt.num(t.defaults || 0)} defaults` : "the pool is not live yet");
  set("repaidN", fmt.num(t.repaidN || 0)); set("repaid", `${fmt.usd(t.repaid || 0, 0)} repaid in total`);
  set("open", fmt.num(s.openLoans || 0)); set("onLoan", `${fmt.usd(s.onLoan || 0, 0)} out on loan`);
  set("reg", fmt.num(s.registry?.count || 0)); set("regNote", `${fmt.num(s.registry?.x402 || 0)} take x402 · ${fmt.num(s.registry?.named || 0)} named so far`);
  $("#dirN").textContent = fmt.num(s.registry?.count || 0);
  return s;
}

const tierName = { unproven: "Unproven", started: "Started", proven: "Proven", earned: "Earned", defaulted: "Defaulted", backer: "Backer" };
async function agents() {
  const { items } = await api(`/api/agents?limit=500&sort=${$("#sort").value}&q=${encodeURIComponent($("#q").value.trim())}`);
  poolIds = new Set(items.map((a) => a.id));
  const tb = $("#bTbl tbody");
  if (!items.length) { tb.innerHTML = `<tr><td colspan="8"><div class="empty"><b>No agent on MIRAI yet</b>Agents show here with their record once they borrow from the pool. Browse the <a class="link" href="/board?tab=directory">directory</a> for every registered agent.</div></td></tr>`; return; }
  tb.innerHTML = items.map((a) => `<tr><td>${agentCell(a)}</td><td><span class="pill ${a.tier === "defaulted" ? "down" : a.tier === "earned" || a.tier === "proven" ? "acc" : ""}">${tierName[a.tier] || "—"}</span></td><td class="r num">${fmt.num(a.score || 0)}</td><td>${lineCell(a)}<div class="hint">${sourceName[a.source] || ""}</div></td><td class="r num">${fmt.num(a.repaidN || 0)}</td><td>${r7(a)}</td><td class="r num">${fmt.usd(a.repaid || 0)}</td><td class="muted">${fmt.ago(a.lastRepaidAt)}</td></tr>`).join("");
}

async function activity() {
  const { items, deployed } = await api(`/api/activity?limit=100&kind=${kind}`);
  const tb = $("#aTbl tbody");
  const w = { repaid: "Repaid", borrow: "Borrowed", default: "Defaulted", line: "New line", backer: "New backer", deposit: "Lent", withdraw: "Withdrew", left: "Left" };
  if (!items.length) { tb.innerHTML = `<tr><td colspan="6"><div class="empty"><b>${deployed ? "Nothing here yet" : "Activity starts with the pool"}</b>Every event is read from the pool contract and listed in time order.</div></td></tr>`; return; }
  tb.innerHTML = items.map((e) => `<tr><td class="muted mono">${fmt.ago(e.t)}</td><td><span class="entry ${e.k}"><i></i>${w[e.k] || e.k}</span></td><td>${e.agent != null ? `<a href="/agent/${e.agent}">#${e.agent} ${esc(e.agentName || "")}</a>` : e.sponsor != null ? `<a href="/agent/${e.sponsor}">#${e.sponsor} ${esc(e.sponsorName || "")}</a>` : `<span class="mono">${fmt.short(e.who)}</span>`}</td><td class="muted">${e.loan ? "loan #" + e.loan : e.k === "line" ? "line" : ""}</td><td class="r num">${e.amount ? fmt.usd(e.amount) : ""}</td><td>${S.explorer ? `<a class="link mono" href="${esc(S.explorer)}/tx/${esc(e.tx)}" target="_blank" rel="noopener">${fmt.short(e.tx)}</a>` : `<span class="mono muted">${fmt.short(e.tx)}</span>`}</td></tr>`).join("");
}
$("#kinds").addEventListener("click", (e) => { const b = e.target.closest("[data-k]"); if (!b) return; kind = b.dataset.k; $$("#kinds [data-k]").forEach((x) => x.setAttribute("aria-pressed", x === b)); activity(); });

async function directory(reset) {
  if (reset) { dirOff = 0; dirItems = []; }
  const q = $("#q").value.trim().replace(/^#/, "");
  const d = await api(`/api/directory?offset=${dirOff}&limit=60&q=${encodeURIComponent(q)}&x402=${$("#x402only").checked ? 1 : 0}`);
  dirItems = dirItems.concat(d.items);
  dirOff += d.items.length;
  const tb = $("#dTbl tbody");
  tb.innerHTML = dirItems.length ? dirItems.map((a) => `<tr><td><a class="ag" href="/agent/${a.id}">${avatar(a.id, a.name)}<span><b>${esc(a.name || "unnamed agent")}</b><small>#${a.id}${a.x402 ? " · x402" : ""}</small></span></a></td><td class="muted">${esc(a.origin || "—")}</td><td class="muted">${a.services.map(esc).join(", ") || "—"}</td><td class="mono muted">${fmt.short(a.owner)}</td><td>${poolIds.has(a.id) ? `<span class="pill acc">on MIRAI</span>` : `<span class="hint">not yet</span>`}</td></tr>`).join("") : `<tr><td colspan="5"><div class="empty"><b>No agent matches</b>Try a name, a number or a site.</div></td></tr>`;
  $("#dirCount").textContent = `${fmt.num(dirItems.length)} of ${fmt.num(d.total)}`;
  $("#more").hidden = dirItems.length >= d.total;
}
$("#more").addEventListener("click", () => directory(false));
$("#x402only").addEventListener("change", () => directory(true));

async function origins() {
  const r = await api("/api/registry");
  const nice = (k) => ({ "on-chain": "On-chain file", ipfs: "IPFS", none: "No file", other: "Other" }[k] || k);
  $("#origins").innerHTML = r.origins.map(([k, n]) => `<div class="tok"><b style="font-family:var(--f-body);font-size:14px;word-break:break-all">${esc(nice(k))}</b><span>${fmt.num(n)} agents</span></div>`).join("") + (r.otherOrigins ? `<div class="tok"><b style="font-family:var(--f-body);font-size:14px">Everything else</b><span>${fmt.num(r.otherOrigins)} agents</span></div>` : "");
}

let qt; $("#q").addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => (tab === "directory" ? directory(true) : tab === "agents" ? agents() : null), 220); });
$("#sort").addEventListener("change", agents);
stats().then(() => show(tab)).catch(() => show(tab));
setInterval(() => { stats(); if (tab === "activity") activity(); }, 20000);
