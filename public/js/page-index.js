// Home (concept A "One studio"): the MIRAI clearing fills the window behind the glass column. The camera follows the
// reading column's scroll (the page scroll on phones): the top of the page is the mechanic repairing MIRA (frame 0),
// the end of the page the friend flying the kite (frame 126). The wheel over the world (a sideways drag on phones)
// turns it further, over the whole clearing. Arriving from Board or Participate, the camera glides back from
// where that page left it. Live numbers from /api/stats; the CA chip comes from the site config (see /js/site.js).
// The tower teaser in the column is /js/home-city.js.
import { A } from "/js/studio.js";
import { orbitScene, handoff, ORBIT } from "/js/studio-orbit.js";

const { $ } = A;
const fmt = A.M.fmt;
const col = $(".col");
const desk = () => matchMedia("(min-width: 961px)").matches;
const progress = () => (desk() ? col.scrollTop / Math.max(1, col.scrollHeight - col.clientHeight) : scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight));
// the column's path, warped: a calm start on the mechanic, a quick pass behind his back (frames 18–96 are his blurred
// shoulder), then a slow reveal of the friend with the kite at the end
const warp = (p) => (p < 0.35 ? (p / 0.35) * 18 : p < 0.55 ? 18 + ((p - 0.35) / 0.2) * 78 : 96 + ((p - 0.55) / 0.45) * (ORBIT.kite - 96));
const want = () => (A.reduce ? 0 : warp(Math.max(0, Math.min(1, progress()))));
const from = A.reduce ? null : handoff();
const hint = $("#worldHint");
const o = orbitScene($("#orbitCanvas"), { start: from ?? want(), world: $("#panel"), inset: A.inset, onInput: () => hint?.classList.add("gone") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (from != null) Promise.race([o.warm(from, want(), [24, 8]), sleep(320)]).then(() => o.glideTo(want(), Math.min(1800, 700 + Math.abs(from - want()) * 4.5)));
// the scroll range first, coarse to fine; then the path to the other pages' spots, lightly, so a later move is ready
o.warm(0, ORBIT.kite).then(() => o.warm(ORBIT.kite, ORBIT.count - 1, [8, 4]));
if (!A.reduce) {
  // the column maps absolutely (top 0, end the kite); after the world was turned by hand, ease back without a jump
  const go = () => o.follow(want(), Math.abs(o.frame - want()) > 24 ? 0.07 : 0.16);
  col.addEventListener("scroll", go, { passive: true });
  addEventListener("scroll", go, { passive: true });
}
addEventListener("pageswap", () => o.remember());
addEventListener("pagehide", () => o.remember());

// live numbers (dashes until the chain answers, never sample data)
async function stats() {
  try {
    const s = await A.api("/api/stats");
    A.put($("#s-repaid"), Number(s.totals?.repaid || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    A.put($("#s-loans"), fmt.num(s.totals?.repaidN || 0));
    A.put($("#s-agents"), fmt.num(s.agents || 0));
    A.put($("#s-slots"), s.treasury ? fmt.num(s.treasury.slots) : "–");
  } catch { ["#s-repaid", "#s-loans", "#s-agents", "#s-slots"].forEach((k) => A.put($(k), "–")); }
}
stats();
setInterval(stats, 30000);
