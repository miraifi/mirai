// Agents (concept A "One studio"): the Block City lives in the studio panel, built from the live agents (drag to turn
// it, hover a tower to read it, click a tower to open its page). The column holds the counts, the legend, the pool
// figures, the residents and what just happened, all read from /api and refreshed every 20 s.
import { A } from "/js/studio.js";
import { handoff } from "/js/studio-orbit.js";
import { label, statusOf, residentRows, feedItems, cityCounts } from "/js/studio-render.js";

handoff(); // the city is its own scene: forget the clearing's last camera spot
const { $, $$, api } = A;
const fmt = A.M.fmt, esc = A.M.esc;
const now = () => Date.now() / 1000;
let city = null, all = [], stats = null, filter = "all", query = "";
const tip = $("#tip"), canvas = $("#cityCanvas");

// ── the city in the panel ──
import("/js/studio-city.js").then(({ mountWorld }) => {
  city = mountWorld(canvas, {
    view: "city",
    inset: A.inset,
    onReady() {
      const g = window.gsap;
      if (g && !A.reduce) g.to(canvas, { opacity: 1, duration: 1.1, ease: "power2.out" }); else canvas.style.opacity = 1;
    },
    onHover(a, e) {
      if (!a) { tip.classList.remove("on"); return; }
      const [, st] = statusOf(a);
      tip.innerHTML = `<b>${esc(label(a))}</b><span class="mono" style="color:var(--dim);font-size:11.5px">#${a.id}${a.isSponsor ? " · backer" : ""}</span>
        ${a.isSponsor && !a.line ? `<div class="row"><span>Staked</span><span>${fmt.usd(a.staked || 0, 0)}</span></div><div class="row"><span>Agents backed</span><span>${fmt.num(a.children || 0)}</span></div>`
        : `<div class="row"><span>Score</span><span>${fmt.num(a.score || 0)}</span></div><div class="row"><span>Loans repaid</span><span>${fmt.num(a.repaidN || 0)}</span></div><div class="row"><span>Line</span><span>${fmt.usd(a.out || 0, 0)} / ${fmt.usd(a.line || 0, 0)}</span></div>`}
        <div class="row"><span>Status</span><span>${st}</span></div>`;
      tip.style.left = Math.min(innerWidth - 250, (e?.clientX || 0) + 16) + "px";
      tip.style.top = Math.min(innerHeight - 170, (e?.clientY || 0) + 16) + "px";
      tip.classList.add("on");
    },
    onPick(a) { location.href = "/agent/" + a.id; },
  });
  if (all.length || stats) city.build(all, stats?.sources?.treasury ?? -1);
}).catch(() => { canvas.style.opacity = 1; });
$("#cityReset").addEventListener("click", () => city?.frame());

// ── residents ──
function rows() {
  let list = all;
  if (filter === "agents") list = list.filter((a) => !a.isSponsor || a.line);
  if (filter === "sponsors") list = list.filter((a) => a.isSponsor);
  if (filter === "borrowing") list = list.filter((a) => a.out > 0);
  if (filter === "defaulted") list = list.filter((a) => a.defaulted);
  const ql = query.toLowerCase().replace("#", "");
  if (ql) list = list.filter((a) => String(a.id) === ql || label(a).toLowerCase().includes(ql));
  const tb = $("#agTbl tbody");
  if (!list.length && !all.length) {
    tb.innerHTML = `<tr><td colspan="7"><div class="empty"><b>${stats?.deployed ? "No agent has a line yet" : "The city opens with the pool"}</b>${stats?.deployed ? "The first agent appears here the moment a backer vouches a line for it." : `When the pool contract goes live, every agent with a line and every backer is listed here from the chain. Meanwhile the <a class="link" href="/board?tab=directory">directory</a> lists all ${fmt.num(stats?.registry?.count || 0)} ERC-8004 agents already registered on ${esc(A.S.chainName || "Robinhood Chain")}.`}</div></td></tr>`;
    return;
  }
  tb.innerHTML = residentRows(list, all, now());
}
$("#filters").addEventListener("click", (e) => {
  const b = e.target.closest("[data-f]"); if (!b) return;
  filter = b.dataset.f;
  $$("#filters [data-f]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  rows();
});
let qt; $("#q").addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { query = e.target.value.trim(); rows(); }, 150); });

const word = (n, one, many) => (Number(n) === 1 ? one : many);
async function load() {
  try {
    const [s, ag] = await Promise.all([api("/api/stats"), api("/api/agents?limit=500")]);
    stats = s; all = ag.items;
    const t = s.totals || {};
    const set = (k, v) => A.put($(`[data-s="${k}"]`), v);
    set("repaid", fmt.usd(t.repaid || 0, 0)); set("repaidN", `${fmt.num(t.repaidN || 0)} ${word(t.repaidN, "repayment", "repayments")} of ${fmt.num(t.written || 0)} ${word(t.written, "loan", "loans")}`);
    set("onLoan", fmt.usd(s.onLoan || 0, 0)); set("open", `${fmt.num(s.openLoans || 0)} open · ${fmt.num(s.overdue || 0)} overdue`);
    set("stake", fmt.usd(all.filter((a) => a.isSponsor).reduce((x, a) => x + (a.staked || 0), 0), 0));
    set("loss", fmt.usd(t.lenderLoss || 0, 0)); set("defaults", `${fmt.num(t.defaults || 0)} ${word(t.defaults, "default", "defaults")} · paid by their backers`);
    const c = cityCounts(all, t);
    const names = { towers: ["tower", "towers"], backers: ["backer", "backers"], blocks: ["block", "blocks"], rubble: ["rubble", "rubble"], waiting: ["awaiting a line", "awaiting a line"] };
    for (const k of Object.keys(names)) { const b = $(`[data-c="${k}"]`); A.put(b, fmt.num(c[k])); b.nextElementSibling.textContent = word(c[k], ...names[k]); }
    A.put($("#plateCount"), `<b>${fmt.num(c.towers)}</b> ${word(c.towers, "tower", "towers")} · <b>${fmt.num(c.blocks)}</b> ${word(c.blocks, "block", "blocks")} · <b>${fmt.num(c.rubble)}</b> rubble`);
    $(`[data-n="all"]`).textContent = all.length ? fmt.num(all.length) : "";
    const empty = $("#cityEmpty");
    if (!all.length) {
      empty.hidden = false;
      empty.innerHTML = s.deployed ? `<b>The castle is waiting for its first neighbour.</b><span>A tower rises here the moment a backer vouches a line for an agent.</span>` : `<b>Only the treasury castle stands so far.</b><span>Towers rise when the pool goes live and agents start repaying.</span>`;
    } else empty.hidden = true;
    city?.build(all, s.sources?.treasury ?? -1);
    rows();
    feed();
  } catch { A.put($("#plateCount"), "Couldn't reach the chain, retrying"); }
}
async function feed() {
  try {
    const { items } = await api("/api/activity?limit=24");
    $("#feed").innerHTML = feedItems(items, now());
  } catch {}
}
load();
setInterval(load, 20000);
