// Board and Participate park the clearing's camera at their own spot. If the previous page showed the clearing, the
// camera starts where it was and glides here; otherwise it settles in from a few frames away. Then the room takes a
// calm grade so the caption plate reads clearly. Reduced motion: the spot at once, no move.
import { A } from "/js/studio.js";
import { orbitScene, handoff } from "/js/studio-orbit.js";

export function park(frame) {
  const wrap = document.getElementById("still");
  const from = A.reduce ? null : handoff();
  const start = A.reduce ? frame : from ?? frame - 18;
  const hint = document.getElementById("worldHint");
  const o = orbitScene(document.getElementById("orbitCanvas"), { start, world: document.getElementById("panel"), inset: A.inset, onInput: () => hint?.classList.add("gone") });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // start the move once a coarse pass of the path is in (cached frames take a few ms); the rest fills in as it goes
  const warmed = Promise.race([o.warm(start, frame, [24, 8]), sleep(320)]);
  warmed.then(() => o.warm(start, frame));
  addEventListener("pageswap", () => o.remember());
  addEventListener("pagehide", () => o.remember());
  A.onEnter(({ reduce }) => {
    const g = window.gsap;
    if (reduce || !g) { o.jump(frame); wrap.classList.add("settled"); return; }
    const dur = from != null ? Math.min(1800, 700 + Math.abs(from - frame) * 4.5) : 1900;
    warmed.then(() => {
      o.glideTo(frame, dur);
      g.to(wrap, { "--k": 1, duration: 1.6, ease: "power2.inOut", delay: (dur / 1000) * 0.55 });
    });
  });
  return o;
}
