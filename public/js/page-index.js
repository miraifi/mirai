// Home (concept A "One studio"): the MIRAI clearing fills the window behind the glass column. The camera follows the
// reading column's scroll (the page scroll on phones): the top of the page is the mechanic repairing MIRA (frame 0),
// the end of the page the friend flying the kite (frame 126). The wheel over the world (a sideways drag on phones)
// turns it further, over the whole clearing. Arriving from Board or Participate, the camera glides back from
// where that page left it. Live numbers from /api/stats; the CA chip comes from the site config (see /js/site.js).
// The tower teaser in the column is /js/home-city.js.
import { A } from "/js/studio.js";
import { orbitScene, handoff, ORBIT, STOPS, stopGlide } from "/js/studio-orbit.js";

const { $ } = A;
const fmt = A.M.fmt;
const col = $(".col");
const desk = () => matchMedia("(min-width: 961px)").matches;
const progress = () => (desk() ? col.scrollTop / Math.max(1, col.scrollHeight - col.clientHeight) : scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight));
// the column in three parts, one view each: top the mechanic with MIRA, middle the professor, end the friend with the kite
const want = () => (A.reduce ? 0 : STOPS[Math.min(STOPS.length - 1, Math.floor(Math.max(0, Math.min(0.999, progress())) * STOPS.length))]);
const from = A.reduce ? null : handoff();
const hint = $("#worldHint");
const o = orbitScene($("#orbitCanvas"), { start: from ?? want(), world: $("#panel"), inset: A.inset, onInput: () => hint?.classList.add("gone") });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (from != null) Promise.race([o.warm(from, want(), [24, 8]), sleep(320)]).then(() => o.glideTo(want(), Math.min(1800, 700 + Math.abs(from - want()) * 4.5)));
// the scroll range first, coarse to fine; then the path to the other pages' spots, lightly, so a later move is ready
o.warm(0, ORBIT.professor);
if (!A.reduce) {
  // the column maps absolutely (top 0, end the kite); after the world was turned by hand, ease back without a jump
  let last = want();
  const go = () => { const w = want(); if (w === last) return; last = w; o.glideTo(w, stopGlide(o.frame, w)); };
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
