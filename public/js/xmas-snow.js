// Light holiday snow (owner, 25 Dec 2026): a few slow flakes on one small canvas over the page. It never takes a click,
// stops while the tab is hidden and does not run for visitors who ask for reduced motion. Layer 1 keeps it under the header
// and every menu (50 and up) and, on the home page, under the text column (2) but over the picture (0).
// site.js loads it until 2 Jan 2027 UTC; after that this file and that one line can be deleted.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
if (!calm.matches && !document.getElementById("xmasSnow")) {
  const cv = document.createElement("canvas");
  cv.id = "xmasSnow"; cv.setAttribute("aria-hidden", "true");
  // a canvas is a replaced element: give it a CSS size as well as its pixel size, or it is drawn too large on Retina screens
  Object.assign(cv.style, { position: "fixed", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none", zIndex: "1" });
  document.body.appendChild(cv);
  const g = cv.getContext("2d");
  const rnd = (a, b) => a + Math.random() * (b - a);
  let w = 0, h = 0, flakes = [], raf = 0, last = 0;
  const flake = (anywhere) => {
    const r = rnd(0.8, 2.6);
    return { x: rnd(0, w), y: anywhere ? rnd(0, h) : -4, r, v: 10 + r * 9 + rnd(0, 6), sway: rnd(6, 18), p: rnd(0, 6.28), ps: rnd(0.25, 0.7), a: rnd(0.35, 0.85) };
  };
  const size = () => {
    const d = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    cv.width = Math.round(w * d); cv.height = Math.round(h * d);
    cv.style.width = w + "px"; cv.style.height = h + "px";
    g.setTransform(d, 0, 0, d, 0, 0);
    const n = Math.max(16, Math.min(48, Math.round(w / 28)));
    while (flakes.length < n) flakes.push(flake(true));
    flakes.length = n;
  };
  const draw = (t) => {
    raf = requestAnimationFrame(draw);
    if (t - last < 30) return;                                  // about 30 frames a second is plenty for slow snow
    const dt = Math.min(0.1, (t - last) / 1000); last = t;
    g.clearRect(0, 0, w, h);
    g.fillStyle = document.documentElement.dataset.theme === "dark" ? "#f4f1e8" : "#8b94a6";
    for (const f of flakes) {
      f.y += f.v * dt; f.p += f.ps * dt;
      if (f.y > h + 4) Object.assign(f, flake(false));
      g.globalAlpha = f.a;
      g.beginPath(); g.arc(f.x + Math.sin(f.p) * f.sway, f.y, f.r, 0, 6.2832); g.fill();
    }
  };
  const run = () => { if (!raf && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(draw); } };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };
  let rz = 0;
  addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(size, 150); });
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : run()));
  size(); run();
}
