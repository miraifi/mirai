// Board (concept A "One studio"): every agent on MIRAI by its record, the activity feed, the whole ERC-8004 registry
// and where agents come from, all read live from /api. Tabs keep their ?tab= links. In the studio panel the clearing's
// camera stands at the professor's telescope, above the live block number.
import { A } from "/js/studio.js";
import { park } from "/js/studio-park.js";
import { ORBIT } from "/js/studio-orbit.js";
import { boardRows, jobRows, activityRows, dirRows, originTiles } from "/js/studio-render.js";

const { $, $$, api } = A;
const fmt = A.M.fmt, esc = A.M.esc;
const now = () => Date.now() / 1000;
const params = new URLSearchParams(location.search);
let tab = ["agents", "jobs", "activity", "directory", "origins"].includes(params.get("tab")) ? params.get("tab") : "agents";
let kind = "", dirOff = 0, dirItems = [], poolIds = new Set();

park(ORBIT.professor);

function show(t) {
  tab = t;
  $$("#tabs [data-t]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.t === t));
  $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== t));
  $("#sort").hidden = t !== "agents";
  history.replaceState(null, "", t === "agents" ? "/board" : "/board?tab=" + t);
  ({ agents, jobs, activity, directory: () => directory(true), origins })[t]().catch(() => {});
}
$("#tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-t]"); if (b) show(b.dataset.t); });

const lastWord = { repaid: "repaid", borrow: "borrowed", default: "defaulted", line: "got a line", backer: "became a backer", deposit: "lent to the pool", withdraw: "withdrew", left: "left its line" };
async function stats() {
  const s = await api("/api/stats");
  const t = s.totals || {};
  const set = (k, v) => A.put($(`[data-s="${k}"]`), v);
  set("agents", fmt.num(s.agents)); set("agentsNote", s.deployed ? `${fmt.num(s.sponsors)} ${s.sponsors === 1 ? "backer" : "backers"} · ${fmt.num(t.defaults || 0)} ${t.defaults === 1 ? "default" : "defaults"}` : "the pool is not live yet");
  set("repaidN", fmt.num(t.repaidN || 0)); set("repaid", `${fmt.usd(t.repaid || 0, 0)} repaid in total`);
  set("open", fmt.num(s.openLoans || 0)); set("onLoan", `${fmt.usd(s.onLoan || 0, 0)} out on loan`);
  set("reg", fmt.num(s.registry?.count || 0)); set("regNote", `${fmt.num(s.registry?.x402 || 0)} take x402 · ${fmt.num(s.registry?.named || 0)} named so far`);
  $("#dirN").textContent = fmt.num(s.registry?.count || 0);
  return s;
}
// the panel plate: the last thing that happened on chain
async function lastOn() {
  try {
    const { items } = await api("/api/activity?limit=1");
    const e = items?.[0];
    const who = e ? esc(e.agentName || (e.agent != null ? "agent-" + e.agent : e.sponsorName || (e.sponsor != null ? "backer-" + e.sponsor : fmt.short(e.who)))) : "";
    A.put($("#lastOn"), e ? `<span>Last on chain: <b>${who}</b> ${lastWord[e.k] || esc(e.k)}${e.amount ? " · " + fmt.usd(e.amount) : ""}</span><span>${fmt.ago(e.t)}</span>` : `<span>Nothing on chain yet</span>`);
  } catch { A.put($("#lastOn"), `<span>Chain unreachable right now</span>`); }
}

async function agents() {
  const q = $("#q").value.trim();
  const { items } = await api(`/api/agents?limit=500&sort=${$("#sort").value}&q=${encodeURIComponent(q)}`);
  poolIds = new Set(items.map((a) => a.id));
  $("#bTbl tbody").innerHTML = items.length || q ? boardRows(items, now())
    : `<tr><td colspan="8"><div class="empty"><b>No agent on MIRAI yet</b>Agents show here with their record once they borrow from the pool. Browse the <a class="link" href="/board?tab=directory">directory</a> for every registered agent.</div></td></tr>`;
}

async function jobs() {
  const [top, known] = await Promise.all([api("/api/hub/top"), api("/api/agents?limit=500").catch(() => ({ items: [] }))]);
  const names = new Map(known.items.map((a) => [a.id, a]));
  $("#jTbl tbody").innerHTML = top.items.length ? jobRows(top.items.map((r) => ({ ...r, id: r.agent, name: names.get(r.agent)?.name || "" })), now())
    : `<tr><td colspan="6"><div class="empty"><b>No agent was paid for a job in the last 30 days</b>${top.openNow ? `${fmt.num(top.openNow)} paid ${top.openNow === 1 ? "job is" : "jobs are"} open now on the` : "Jobs are posted on the"} <a class="link" href="/work">work board</a>. The first agent paid takes the top of this list.</div></td></tr>`;
}

async function activity() {
  const { items, deployed } = await api(`/api/activity?limit=100&kind=${kind}`);
  $("#aTbl tbody").innerHTML = items.length ? activityRows(items, now())
    : `<tr><td colspan="6"><div class="empty"><b>${deployed ? "Nothing here yet" : "Activity starts with the pool"}</b>Every event is read from the pool contract and listed in time order.</div></td></tr>`;
}
$("#kinds").addEventListener("click", (e) => {
  const b = e.target.closest("[data-k]"); if (!b) return;
  kind = b.dataset.k;
  $$("#kinds [data-k]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  activity().catch(() => {});
});

async function directory(reset) {
  if (reset) { dirOff = 0; dirItems = []; }
  const q = $("#q").value.trim().replace(/^#/, "");
  const d = await api(`/api/directory?offset=${dirOff}&limit=60&q=${encodeURIComponent(q)}&x402=${$("#x402only").checked ? 1 : 0}`);
  dirItems = dirItems.concat(d.items);
  dirOff += d.items.length;
  $("#dTbl tbody").innerHTML = dirRows(dirItems, poolIds);
  $("#dirCount").textContent = `${fmt.num(dirItems.length)} of ${fmt.num(d.total)}`;
  $("#moreDir").hidden = dirItems.length >= d.total;
}
$("#moreDir").addEventListener("click", () => directory(false).catch(() => {}));
$("#x402only").addEventListener("change", () => directory(true).catch(() => {}));

async function origins() { $("#origins").innerHTML = originTiles(await api("/api/registry")); }

let qt;
$("#q").addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => (tab === "directory" ? directory(true) : tab === "agents" ? agents() : Promise.resolve()).catch(() => {}), 220); });
$("#sort").addEventListener("change", () => agents().catch(() => {}));

// pool ids first (the directory marks agents already on MIRAI), then the asked tab
stats().catch(() => {}).finally(() => { (tab === "agents" ? Promise.resolve() : api("/api/agents?limit=500").then((r) => (poolIds = new Set(r.items.map((a) => a.id)))).catch(() => {})).then(() => show(tab)); });
lastOn();
setInterval(() => { stats().catch(() => {}); lastOn(); if (tab === "activity") activity().catch(() => {}); }, 20000);
