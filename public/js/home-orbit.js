// Scroll-driven camera move: one continuous shot of the MIRAI world, stored as a 24 fps frame sequence and drawn on a
// canvas. Scrolling only moves the camera: the frame follows scroll progress with easing. Exactly one sharp frame is
// drawn at a time (no blending of neighbours, which ghosts when the camera turns fast). Frames load near the current
// view first, then coarse to fine; until a frame arrives the nearest loaded one stands in.
//   orbit(canvas, { base: "/img/orbit", count: 257, from: 0, to: 126, progress: () => 0..1 })
// Reduced motion: the first frame stays still.

export const ORBIT = { count: 257, kite: 126, professor: 200, sea: 248 };

export function orbit(canvas, { base = "/img/orbit", count = ORBIT.count, from = 0, to = count - 1, progress, position = 0.5 } = {}) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const dir = `${base}/${innerWidth * Math.min(devicePixelRatio || 1, 2) > 1400 ? 1600 : 960}`;
  const frames = new Array(count).fill(null);
  const src = (i) => `${dir}/f${String(i + 1).padStart(3, "0")}.webp`;
  const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let cur = from, target = from, raf = 0, w = 0, h = 0, shown = -1;

  function load(i) {
    if (i < 0 || i >= count || frames[i] !== null) return Promise.resolve();
    frames[i] = false;
    return new Promise((ok) => { const im = new Image(); im.decoding = "async"; im.onload = () => { frames[i] = im; ok(); }; im.onerror = () => ok(); im.src = src(i); });
  }
  const nearest = (i) => { for (let d = 0; d < count; d++) { if (frames[i - d]) return i - d; if (frames[i + d]) return i + d; } return -1; };

  function size() {
    const r = Math.min(devicePixelRatio || 1, 2);
    w = Math.round(canvas.clientWidth * r); h = Math.round(canvas.clientHeight * r);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; shown = -1; }
  }
  function draw(f, force) {
    const k = nearest(Math.max(0, Math.min(count - 1, Math.round(f))));
    if (k < 0 || (k === shown && !force)) return;
    const im = frames[k], s = Math.max(w / im.naturalWidth, h / im.naturalHeight);
    const dw = im.naturalWidth * s, dh = im.naturalHeight * s;
    ctx.drawImage(im, (w - dw) * position, (h - dh) / 2, dw, dh);
    shown = k;
  }
  function tick() {
    cur += (target - cur) * 0.16;
    if (Math.abs(target - cur) < 0.3) cur = target;
    draw(cur);
    raf = cur === target ? 0 : requestAnimationFrame(tick);
  }
  function update() {
    const p = RM ? 0 : Math.max(0, Math.min(1, progress()));
    target = from + p * (to - from);
    if (!raf) raf = requestAnimationFrame(tick);
  }

  size();
  load(from).then(() => { draw(from, true); canvas.classList.add("on"); });
  if (!RM) {
    (async () => {
      const lo = Math.min(from, to), hi = Math.max(from, to);
      for (const step of [24, 8, 4, 2, 1]) {           // the scroll range first, coarse to fine
        const jobs = []; for (let i = lo; i <= hi; i += step) jobs.push(load(i)); await Promise.all(jobs); draw(cur, true);
      }
      for (let i = 0; i < count; i += 4) await load(i); // then the rest of the world, lightly
    })();
    addEventListener("scroll", update, { passive: true });
  }
  addEventListener("resize", () => { size(); draw(cur, true); }, { passive: true });
  update();
  return { update, redraw: () => draw(cur, true), setTarget: (f) => { target = f; if (!raf) raf = requestAnimationFrame(tick); } };
}
