// Board and Participate show the clearing from their own spot, as that spot's seamless loop. Once the page has
// entered, the room takes a calm grade so the column reads clearly. Reduced motion: the still, graded at once.
import { A } from "/js/studio.js";
import { orbitScene, handoff } from "/js/studio-orbit.js";

export function park(frame) {
  const wrap = document.getElementById("still");
  handoff();
  const o = orbitScene(document.getElementById("orbitCanvas"), { start: frame, world: document.getElementById("panel"), inset: A.inset });
  A.onEnter(({ reduce }) => {
    const g = window.gsap;
    if (reduce || !g) { wrap.classList.add("settled"); return; }
    g.to(wrap, { "--k": 1, duration: 1.6, ease: "power2.inOut", delay: 0.6 });
  });
  return o;
}
