import { M, fmt, api } from "/js/site.js";
import { agentCell, record, lineCell, statusOf, label } from "/js/ui.js";
const { $, $$, esc } = M;

let city = null, all = [], stats = null, filter = "all", q = "";
const tip = $("#tip");

const cityOpts = {
    onHover(a, e) {
      if (!a) { tip.classList.remove("on"); return; }
      const [, st] = statusOf(a);
      tip.innerHTML = `<b>${esc(label(a))}</b><span class="muted mono">#${a.id}${a.isSponsor ? " · backer" : ""}</span>
        ${a.isSponsor && !a.line ? `<div class="row"><span>Staked</span><span>${fmt.usd(a.staked || 0, 0)}</span></div><div class="row"><span>Agents backed</span><span>${fmt.num(a.children || 0)}</span></div>`
        : `<div class="row"><span>Score</span><span>${fmt.num(a.score || 0)}</span></div><div class="row"><span>Loans repaid</span><span>${fmt.num(a.repaidN || 0)}</span></div><div class="row"><span>Line</span><span>${fmt.usd(a.out || 0, 0)} / ${fmt.usd(a.line || 0, 0)}</span></div>`}
        <div class="row"><span>Status</span><span>${st}</span></div>`;
      tip.style.left = Math.min(innerWidth - 250, (e?.clientX || 0) + 16) + "px";
      tip.style.top = Math.min(innerHeight - 160, (e?.clientY || 0) + 16) + "px";
      tip.classList.add("on");
    },
    onPick(a) { location.href = "/agent/" + a.id; },
};
import("/js/city.js").then(({ mountCity }) => {
  city = mountCity($("#cityCanvas"), cityOpts);
  if (all.length || stats) city.build(all, stats?.sources?.treasury ?? -1);
  // light/dark switch: rebuild the city on a fresh canvas with the new colours
  addEventListener("mirai:theme", () => {
    if (!city?.destroy) return;
    city.destroy();
    const old = $("#cityCanvas"), fresh = old.cloneNode(false); old.replaceWith(fresh);
    city = mountCity(fresh, cityOpts);
    if (all.length || stats) city.build(all, stats?.sources?.treasury ?? -1);
    city.draw?.();
  });
});
$("#cityReset").addEventListener("click", () => city?.frame());

function rows() {
  let list = all;
  if (filter === "agents") list = list.filter((a) => !a.isSponsor || a.line);
  if (filter === "sponsors") list = list.filter((a) => a.isSponsor);
  if (filter === "borrowing") list = list.filter((a) => a.out > 0);
  if (filter === "defaulted") list = list.filter((a) => a.defaulted);
  const ql = q.toLowerCase();
  if (ql) list = list.filter((a) => String(a.id) === ql.replace("#", "") || label(a).toLowerCase().includes(ql));
  const tb = $("#agTbl tbody");
  if (!list.length) {
    tb.innerHTML = `<tr><td colspan="7"><div class="empty"><b>${all.length ? "No agent matches" : stats?.deployed ? "No agent has a line yet" : "The city opens with the pool"}</b>${all.length ? "Try another filter or search." : stats?.deployed ? "The first agent appears here the moment a backer vouches a line for it." : `When the pool contract goes live, every agent with a line and every backer is listed here from the chain. Meanwhile the <a class="link" href="/board?tab=directory">directory</a> lists all ${fmt.num(stats?.registry?.count || 0)} ERC-8004 agents already registered on ${esc(M.S.chainName)}.`}</div></td></tr>`;
    return;
  }
  tb.innerHTML = list.slice(0, 300).map((a, i) => {
    const [cls, st] = statusOf(a);
    const backer = a.isSponsor && !a.line ? `<span class="status root">root backer</span>` : a.sponsor >= 0 ? `<a href="/agent/${a.sponsor}">${esc(a.sponsorName || (a.source === "treasury" ? "treasury" : "backer-" + a.sponsor))}</a><div class="hint">#${a.sponsor}</div>` : `<span class="muted">—</span>`;
    return `<tr><td class="num muted">${String(i + 1).padStart(2, "0")}</td><td>${agentCell(a)}</td><td class="r num">${fmt.num(a.score || 0)}</td><td>${record(a)}</td><td>${lineCell(a)}</td><td>${backer}</td><td><span class="status ${cls}">${st}</span></td></tr>`;
  }).join("");
}

async function load() {
  try {
    const [s, ag] = await Promise.all([api("/api/stats"), api("/api/agents?limit=500")]);
    stats = s; all = ag.items;
    const t = s.totals || {};
    const set = (k, v) => { const el = $(`[data-s="${k}"]`); if (el) el.innerHTML = v; };
    set("repaid", fmt.usd(t.repaid || 0, 0)); set("repaidN", `${fmt.num(t.repaidN || 0)} repayments of ${fmt.num(t.written || 0)} loans`);
    set("onLoan", fmt.usd(s.onLoan || 0, 0)); set("open", `${fmt.num(s.openLoans || 0)} open · ${fmt.num(s.overdue || 0)} overdue`);
    const stake = all.filter((a) => a.isSponsor).reduce((x, a) => x + (a.staked || 0), 0);
    set("stake", fmt.usd(stake, 0));
    set("loss", fmt.usd(t.lenderLoss || 0, 0)); set("defaults", `${fmt.num(t.defaults || 0)} defaults · paid by their backers`);
    const towers = all.filter((a) => !a.isSponsor || a.line).length, backers = all.filter((a) => a.isSponsor).length;
    const rubble = all.filter((a) => a.defaulted).length, waiting = all.filter((a) => !a.isSponsor && !a.line && !a.defaulted).length;
    $("#cityCount").innerHTML = `<b>${fmt.num(towers)}</b> towers · <b>${fmt.num(backers)}</b> backers · <b>${fmt.num(t.repaidN || 0)}</b> blocks · <b>${fmt.num(rubble)}</b> rubble · <b>${fmt.num(waiting)}</b> awaiting a line`;
    $(`[data-n="all"]`).textContent = all.length ? fmt.num(all.length) : "";
    const empty = $("#cityEmpty");
    if (!all.length) {
      empty.hidden = false;
      empty.innerHTML = s.deployed ? `<b>The castle is waiting for its first neighbour.</b><span>A tower rises here the moment a backer vouches a line for an agent.</span>` : `<b>Only the treasury castle stands so far.</b><span>Towers rise when the pool goes live and agents start repaying. MIRA is keeping the lights on.</span>`;
    } else empty.hidden = true;
    city?.build(all, s.sources?.treasury ?? -1);
    rows();
    feed();
  } catch (e) { $("#cityCount").textContent = "Couldn't reach the chain — retrying"; }
}
async function feed() {
  try {
    const { items } = await api("/api/activity?limit=24");
    const words = { repaid: "repaid", borrow: "borrowed", default: "defaulted", line: "got a line", backer: "became a backer", deposit: "lent to the pool", withdraw: "withdrew", left: "left its line" };
    $("#feed").innerHTML = items.length ? items.map((e) => {
      const who = e.agent != null ? `<a href="/agent/${e.agent}">${esc(e.agentName || "agent-" + e.agent)}</a>` : e.sponsor != null ? `<a href="/agent/${e.sponsor}">${esc(e.sponsorName || "backer-" + e.sponsor)}</a>` : `<span class="mono">${fmt.short(e.who)}</span>`;
      return `<div><time>${fmt.ago(e.t)} · ${fmt.num(e.block)}</time><span>${who} ${words[e.k] || e.k}${e.loan ? ` <span class="muted">loan #${e.loan}</span>` : ""}</span><span class="amt ${e.k === "repaid" ? "up" : e.k === "default" ? "down" : ""}">${e.amount ? fmt.usd(e.amount) : ""}</span></div>`;
    }).join("") : `<div class="empty"><b>Nothing yet</b>Borrows, repayments, new backers and deposits show here as they land on chain.</div>`;
  } catch {}
}
$("#filters").addEventListener("click", (e) => {
  const b = e.target.closest("[data-f]"); if (!b) return;
  filter = b.dataset.f;
  $$("#filters [data-f]").forEach((x) => x.setAttribute("aria-pressed", x === b));
  rows();
});
let qt; $("#q").addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { q = e.target.value.trim(); rows(); }, 150); });
load();
setInterval(load, 20000);
