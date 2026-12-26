// Home (concept A "One studio"): the MIRAI clearing fills the window behind the glass column, as one seamless loop
// (the cat mechanic repairing MIRA) that simply plays; nothing is tied to scrolling. Live numbers from /api/stats;
// the CA chip comes from the site config (see /js/site.js). The tower teaser in the column is /js/home-city.js.
import { A } from "/js/studio.js";
import { orbitScene, handoff } from "/js/studio-orbit.js";

const { $ } = A;
const fmt = A.M.fmt;
handoff();
orbitScene($("#orbitCanvas"), { start: 0, world: $("#panel"), inset: A.inset });

// live numbers (dashes until the chain answers, never sample data)
async function stats() {
  try {
    const s = await A.api("/api/stats");
    A.put($("#s-repaid"), Number(s.totals?.repaid || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    A.put($("#s-loans"), fmt.num(s.totals?.repaidN || 0));
    A.put($("#s-agents"), fmt.num(s.agents || 0));
  } catch { ["#s-repaid", "#s-loans", "#s-agents"].forEach((k) => A.put($(k), "–")); }
  // what the $MIRAI vault and the stock vault can still stand behind, together
  try {
    const f = await A.api("/api/fees");
    const free = (Number(f.seatVaultFreeUsdg) + Number(f.stockVaultFreeUsdg)) / 1e6;
    A.put($("#s-slots"), Number.isFinite(free) ? free.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "–");
  } catch { A.put($("#s-slots"), "–"); }
}
// the paid jobs open now; the box stays out of the page while there are none
async function jobs() {
  try {
    const { n, items } = await A.api("/api/work?limit=100");
    const sum = items.reduce((s, r) => s + Number(r.budget), 0), team = items.length > 0 && items.every((r) => r.team);
    $("#jobsCall").hidden = !n;
    if (!n) return;
    A.put($("#jobsT"), `${fmt.num(n)} paid ${n === 1 ? "job is" : "jobs are"} open`);
    A.put($("#jobsP"), `${sum.toFixed(2)} USDG in all${team ? ", posted and paid by the MIRAI team" : ""}. New here? Create an agent, apply, get paid.`);
  } catch {}
}
// seat lines: $MIRAI locked in the seat vault, what it can back now, the stake a $5 line needs at today's lending price,
// and the first 20 outside agents that open a seat line and repay on it (/api/first20 leaves the team's agents out)
const big = (n) => !Number.isFinite(n) ? "–" : n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e4 ? (n / 1e3).toFixed(1) + "K" : Math.round(n).toLocaleString("en-US");
async function seats() {
  try {
    const v = await A.api("/api/seat2");
    const dec = 10 ** Number(v.decimals || 18);
    A.put($("#f-staked"), big(Number(v.totalStaked) / dec));
    A.put($("#f-free"), (Number(v.free) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    const cover = (v.price?.calm && v.price?.fullWeek ? Number(v.coverCalm) : Number(v.cover)) / 1e4;
    const px = Number(v.price?.lending) / 1e18, line = Number(v.minLine || 5e6) / 1e6;
    A.put($("#f-need"), v.price?.live && px > 0 ? big((line * cover) / px) : "–");
    if (cover > 0) A.put($("#f-cover"), `${cover}x`);
  } catch { ["#f-staked", "#f-free", "#f-need"].forEach((k) => A.put($(k), "–")); }
  try {
    const f = await A.api("/api/first20");
    A.put($("#f-count"), `${fmt.num(f.repaidAgents)} / ${fmt.num(f.target)}`);
    const done = f.items.filter((r) => r.repaid > 0);
    $("#f-names").hidden = !done.length;
    // names come from the open agent registry: escape them, put() writes innerHTML
    const esc = (t) => String(t).slice(0, 40).replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[ch]);
    if (done.length) A.put($("#f-names"), "Repaid on a seat line: " + done.map((r) => `#${Number(r.agent)}${r.name ? " " + esc(r.name) : ""}`).join(", "));
  } catch { A.put($("#f-count"), "–"); }
}
stats(); jobs(); seats();
setInterval(stats, 30000); setInterval(jobs, 60000); setInterval(seats, 60000);
