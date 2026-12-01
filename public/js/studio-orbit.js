// The studio panel's window onto the MIRAI clearing: one continuous camera move stored as a 24 fps frame sequence
// (/img/orbit/{960,1600}/f001…f257.webp), drawn on a canvas. Exactly one sharp frame is drawn at a time, the nearest
// one already loaded; neighbours are never blended (blending ghosts when the camera turns fast).
// Each studio page parks the camera at its own spot (ORBIT: home 0 → kite 126 on scroll, board 200, participate 248).
// Leaving a page that shows the clearing remembers the frame on screen; the next page starts there and glides to its
// own spot, so moving between pages reads as one camera moving through one place.
export const ORBIT = { count: 257, kite: 126, professor: 200, sea: 248 };
const KEY = "mirai.orbit";

// the frame the previous page left on screen (only if that was a moment ago); read once per page
export function handoff() {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) || "null");
    sessionStorage.removeItem(KEY);
    // only from the page we just came from (a page in between that did not show the clearing breaks the chain)
    let ref = "";
    try { ref = document.referrer ? new URL(document.referrer).pathname : ""; } catch {}
    if (v && Date.now() - v.t < 8000 && v.f >= 0 && v.f < ORBIT.count && v.path === ref) return v.f;
  } catch {}
  return null;
}

export function orbitScene(canvas, { base = "/img/orbit", count = ORBIT.count, start = 0, position = 0.5 } = {}) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const dir = `${base}/${(canvas.clientWidth || innerWidth) * dpr > 1000 ? 1600 : 960}`;
  const frames = new Array(count).fill(null);           // null: not asked, Promise: loading, Image: ready, false: failed
  const src = (i) => `${dir}/f${String(i + 1).padStart(3, "0")}.webp`;
  const clamp = (f) => Math.max(0, Math.min(count - 1, f));
  let cur = clamp(start), target = cur, rate = 0.16, glide = null, raf = 0, w = 0, h = 0, shown = -1;

  function load(i) {
    i = Math.round(clamp(i));
    if (frames[i] !== null) return frames[i] instanceof Promise ? frames[i] : Promise.resolve();
    return (frames[i] = new Promise((ok) => {
      const im = new Image(); im.decoding = "async";
      im.onload = () => { (im.decode ? im.decode() : Promise.resolve()).catch(() => {}).then(() => { frames[i] = im; ok(); if (shown < 0 || Math.abs(i - cur) < Math.abs(shown - cur)) draw(cur, true); }); };
      im.onerror = () => { frames[i] = false; ok(); };
      im.src = src(i);
    }));
  }
  const ready = (i) => frames[i] instanceof Image;
  const nearest = (i) => { for (let d = 0; d < count; d++) { if (ready(i - d)) return i - d; if (ready(i + d)) return i + d; } return -1; };
  function size() {
    const W = Math.round(canvas.clientWidth * dpr), H = Math.round(canvas.clientHeight * dpr);
    if (W && H && (canvas.width !== W || canvas.height !== H)) { canvas.width = W; canvas.height = H; shown = -1; }
    w = canvas.width; h = canvas.height;
  }
  function draw(f, force) {
    const k = nearest(Math.round(clamp(f)));
    if (k < 0 || (k === shown && !force)) return;
    const im = frames[k], s = Math.max(w / im.naturalWidth, h / im.naturalHeight);
    const dw = im.naturalWidth * s, dh = im.naturalHeight * s;
    ctx.drawImage(im, (w - dw) * position, (h - dh) / 2, dw, dh);
    if (shown < 0) canvas.classList.add("on");
    shown = k;
  }
  const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
  function tick(now) {
    if (glide) {
      const k = Math.min(1, (now - glide.t0) / glide.dur);
      cur = glide.from + (glide.to - glide.from) * ease(k);
      if (k >= 1) { glide = null; cur = target; }
    } else {
      cur += (target - cur) * rate;
      if (Math.abs(target - cur) < 0.3) cur = target;
    }
    draw(cur);
    raf = cur === target && !glide ? 0 : requestAnimationFrame(tick);
  }
  const kick = () => { if (!raf) raf = requestAnimationFrame(tick); };

  // coarse to fine between two frames; resolves when the pass list is done
  async function warm(from, to, steps = [24, 8, 4, 2, 1]) {
    const lo = Math.round(clamp(Math.min(from, to))), hi = Math.round(clamp(Math.max(from, to)));
    for (const step of steps) {
      const jobs = [];
      for (let i = lo; i <= hi; i += step) jobs.push(load(i));
      jobs.push(load(hi));
      await Promise.all(jobs);
    }
  }
  size();
  load(cur);
  addEventListener("resize", () => { size(); draw(cur, true); }, { passive: true });

  return {
    get frame() { return cur; },
    follow(f, r = 0.16) { target = clamp(f); rate = r; glide = null; kick(); },         // eased chase (scroll)
    glideTo(f, dur = 1600) { target = clamp(f); glide = { from: cur, to: target, t0: performance.now(), dur }; kick(); },
    jump(f) { cur = target = clamp(f); glide = null; load(cur).then(() => draw(cur, true)); },
    warm,
    remember() { try { sessionStorage.setItem(KEY, JSON.stringify({ f: Math.round(cur), t: Date.now(), path: location.pathname })); } catch {} },
  };
}
