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
stats(); jobs();
setInterval(stats, 30000); setInterval(jobs, 60000);
