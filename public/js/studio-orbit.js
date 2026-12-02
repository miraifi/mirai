// The world behind the studio pages: the MIRAI clearing, one continuous camera move stored as a 24 fps frame sequence
// (/img/orbit/{960,1600}/f001…f257.webp), drawn full-bleed on a canvas behind the glass reading column.
//
// Drawing. Exactly one sharp frame at a time, the nearest one already loaded; neighbours are never blended (blending
// ghosts when the camera turns fast). The frame is laid out for the visible area right of the column: a little
// smaller than "cover" so the visitor sees a wide landscape, placed so its subject (a focus x per station,
// interpolated between them) sits in the middle of that area. What is left (under the glass column, thin bands above
// and below) is the same frame, blurred and dimmed, so nothing is ever empty. The sharp frame's top and bottom edges
// are feathered into that blur.
//
// Moving. Each page parks the camera at its own spot (home 0 → kite 126 on scroll, board 200, participate 248). The
// wheel or trackpad over the world turns the camera too (about one frame per 8 px, 0…256), and on touch screens a
// sideways drag on the world does; vertical swipes still scroll the page. Leaving a page remembers the frame on
// screen; the next page starts there and glides to its own spot, so pages read as one camera in one place.
//
// Alive. When the camera rests on a station (0 mechanic, 126 kite, 200 professor) for a moment, that station's
// 4-second seamless loop (/img/orbit/live/s<frame>.webm|mp4, first and last frame equal to the station frame) fades
// in, drawn into the same canvas at exactly the frame's size and place (so colour, grade, feather and clipping are
// identical), and fades out the moment the camera moves. Loops load only when their station is near. Reduced
// motion: stills only.
export const ORBIT = { count: 257, kite: 126, professor: 200, sea: 248 };
// Owner, 2 Dec: only three views, in this order: 1 the mechanic with MIRA, 2 the professor, 3 the friend with the kite.
export const STOPS = [0, 200, 126];
export const stopGlide = (from, to) => 700 + Math.abs(from - to) * 5;
// fx: the subject's x in the frame. fit: how each loop's picture sits on the sequence frame (scale, shift x, shift y as
// fractions of the frame), measured against frames 0, 126 and 200
export const STATIONS = [
  { f: 0, fx: 0.30, loop: "s0", fit: [1.015, 0.0078, 0.0167] },
  { f: 126, fx: 0.52, loop: "s126", fit: [1.023, 0.0094, 0.0153] },
  { f: 200, fx: 0.42, loop: "s200", fit: [1.0155, 0.0086, 0.0139] },
  { f: 248, fx: 0.5 },
];
const KEY = "mirai.orbit";
const ASPECT = 16 / 9;

// the subject's x in the frame (0…1 of its width), interpolated between stations
export function focusAt(f) {
  if (f <= STATIONS[0].f) return STATIONS[0].fx;
  for (let i = 1; i < STATIONS.length; i++) {
    const a = STATIONS[i - 1], b = STATIONS[i];
    if (f <= b.f) return a.fx + (b.fx - a.fx) * ((f - a.f) / (b.f - a.f));
  }
  return STATIONS[STATIONS.length - 1].fx;
}

// the frame the previous page left on screen (only if that was a moment ago, on the page we just came from)
export function handoff() {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) || "null");
    sessionStorage.removeItem(KEY);
    let ref = "";
    try { ref = document.referrer ? new URL(document.referrer).pathname : ""; } catch {}
    if (v && Date.now() - v.t < 8000 && v.f >= 0 && v.f < ORBIT.count && v.path === ref) return v.f;
  } catch {}
  return null;
}

export function orbitScene(canvas, { base = "/img/orbit", count = ORBIT.count, start = 0, world = canvas.parentElement, inset = () => 0, onInput } = {}) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const phone = () => matchMedia("(max-width: 960px)").matches;
  const dir = `${base}/${Math.max(canvas.clientWidth, innerWidth) * dpr > 1100 ? 1600 : 960}`;
  const frames = new Array(count).fill(null);           // null: not asked, Promise: loading, Image: ready, false: failed
  const src = (i) => `${dir}/f${String(i + 1).padStart(3, "0")}.webp`;
  const clamp = (f) => Math.max(0, Math.min(count - 1, f));
  let cur = clamp(start), target = cur, rate = 0.16, glide = null, raf = 0, shown = -1, W = 0, H = 0;
  const md = document.createElement("canvas"); md.width = 192; md.height = 108; const mdx = md.getContext("2d");
  const sm = document.createElement("canvas"); sm.width = 48; sm.height = 27; const smx = sm.getContext("2d"); // tiny copy → a soft blur when stretched
  mdx.imageSmoothingQuality = smx.imageSmoothingQuality = "high";
  const off = document.createElement("canvas"); const ox = off.getContext("2d"); // the sharp frame with feathered edges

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

  // where frame f sits, in CSS pixels of the canvas: a wide view of the area right of the column, subject centred
  function layout(f) {
    const vx0 = Math.max(0, Math.min(W - 120, inset())), vw = W - vx0;
    const k = phone() ? 0.86 : 0.82;                     // up to 18% smaller than cover: more landscape, thin blur bands
    const dw = Math.max(vw, H * k * ASPECT), dh = dw / ASPECT;
    const y0 = (H - dh) / 2;
    let x0 = vx0 + vw / 2 - focusAt(f) * dw;
    x0 = Math.min(vx0, Math.max(W - dw, x0));            // never leave the visible area uncovered
    return { x0, y0, dw, dh, vx0, feather: Math.min(56, dh * 0.07) };
  }
  function size() {
    W = canvas.clientWidth; H = canvas.clientHeight;
    const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
    if (cw && ch && (canvas.width !== cw || canvas.height !== ch)) { canvas.width = cw; canvas.height = ch; off.width = cw; off.height = ch; shown = -1; }
  }
  function draw(f, force) {
    const k = nearest(Math.round(clamp(f)));
    if (k < 0 || (k === shown && !force && !live) || !W) return;
    const im = frames[k], L = layout(k), d = dpr;
    // 1. the blur: the frame shrunk to a few dozen pixels and stretched back, over everything, dimmed
    mdx.drawImage(im, 0, 0, md.width, md.height); smx.drawImage(md, 0, 0, sm.width, sm.height); // two steps: no shimmer
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    const cs = Math.max(W / ASPECT, H), cw = cs * ASPECT;  // cover the whole canvas
    ctx.globalAlpha = 1;
    ctx.drawImage(sm, (W - cw) / 2 * d, (H - cs) / 2 * d, cw * d, cs * d);
    if (L.x0 <= 0) ctx.drawImage(sm, L.x0 * d, L.y0 * d, L.dw * d, L.dh * d); // lined up with the sharp frame when it spans the glass (no seam)
    ctx.fillStyle = "rgba(9, 9, 11, .42)"; ctx.fillRect(0, 0, W * d, H * d);
    // 2. the sharp frame, right of the column, its top and bottom feathered into the blur
    ox.globalCompositeOperation = "source-over";
    ox.clearRect(0, 0, off.width, off.height);
    ox.drawImage(im, L.x0 * d, L.y0 * d, L.dw * d, L.dh * d);
    if (live && live.a > 0 && live.v.readyState >= 2 && Math.abs(k - live.f) <= 2) {
      // the station's loop over its own frame. Each loop is framed a touch differently from the sequence (measured:
      // 1.5–2.3% larger, nudged right and down), so its station's fit scales and shifts it onto the frame exactly
      const [sc, fdx, fdy] = STATIONS.find((x) => x.f === live.f)?.fit || [1, 0, 0];
      const vw = L.dw * sc, vh = L.dh * sc;
      ox.globalAlpha = live.a;
      ox.drawImage(live.v, (L.x0 + (L.dw - vw) / 2 + fdx * L.dw) * d, (L.y0 + (L.dh - vh) / 2 + fdy * L.dh) * d, vw * d, vh * d);
      ox.globalAlpha = 1;
    }
    const g = ox.createLinearGradient(0, L.y0 * d, 0, (L.y0 + L.dh) * d), fr = L.feather / L.dh;
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(fr, "#000"); g.addColorStop(1 - fr, "#000"); g.addColorStop(1, "rgba(0,0,0,0)");
    ox.globalCompositeOperation = "destination-in"; ox.fillStyle = g; ox.fillRect(0, 0, off.width, off.height);
    ctx.save(); ctx.beginPath(); ctx.rect(L.vx0 * d, 0, (W - L.vx0) * d, H * d); ctx.clip();
    ctx.drawImage(off, 0, 0);
    ctx.restore();
    if (shown < 0) canvas.classList.add("on");
    shown = k;
    canvas.dataset.frame = k;                            // which frame is on screen, and whether its loop plays
    canvas.dataset.loop = live && live.a > 0.99 ? live.f : "";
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
    nearLoops();
    if (cur === target && !glide) { raf = 0; rested(); } else raf = requestAnimationFrame(tick);
  }
  const kick = () => { hideLoop(); clearTimeout(restT); if (!raf) raf = requestAnimationFrame(tick); };

  // ── live loops ──
  const vids = {};      // station frame → { v, ok }
  const fmt = (() => { const t = document.createElement("video"); return t.canPlayType('video/webm; codecs="vp9"') || t.canPlayType("video/webm") ? "webm" : "mp4"; })();
  const REST = STOPS;   // where a camera that stops settles: the three views only
  let live = null, lastInput = 0, restT = 0, loopRaf = 0;   // live: { f, v, a (opacity 0…1), to (fading to), t0, from }
  function nearLoops() {
    if (reduce) return;
    for (const s of STATIONS) if (s.loop && (Math.abs(cur - s.f) < 20 || Math.abs(target - s.f) < 20) && !vids[s.f]) {
      const v = document.createElement("video");
      v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto"; v.setAttribute("muted", ""); v.setAttribute("playsinline", "");
      const rec = (vids[s.f] = { v, ok: true });
      v.addEventListener("error", () => (rec.ok = false), { once: true });
      v.src = `${base}/live/${s.loop}.${fmt}`;
    }
  }
  function rested() {
    if (reduce) return;
    clearTimeout(restT);
    restT = setTimeout(() => {
      if (raf || glide || performance.now() - lastInput < 240) return;
      // the camera always comes to rest on a view: the nearest friend (mechanic, kite, professor) or the sea
      const f = REST.reduce((a, b) => (Math.abs(b - cur) < Math.abs(a - cur) ? b : a));
      if (cur !== f) { target = f; rate = Math.abs(cur - f) > 3 ? 0.08 : 0.2; if (!raf) raf = requestAnimationFrame(tick); return; }
      if (STATIONS.some((x) => x.f === f && x.loop)) showLoop(f);
    }, 260);
  }
  function fade(to, ms) { if (!live) return; live.from = live.a; live.to = to; live.t0 = performance.now(); live.ms = ms; if (!loopRaf) loopRaf = requestAnimationFrame(loopTick); }
  let lastT = -1;
  function loopTick(now) {
    loopRaf = 0;
    if (!live) return;
    const k = Math.min(1, (now - live.t0) / live.ms);
    live.a = live.from + (live.to - live.from) * (live.to > live.from ? ease(k) : k);
    const t = live.v.currentTime;
    if (t !== lastT || k < 1) { lastT = t; draw(cur, true); }   // redraw on each new video frame (24 fps) and while fading
    if (live.to === 0 && k >= 1) { const v = live.v; live = null; v.pause(); draw(cur, true); return; }
    loopRaf = requestAnimationFrame(loopTick);
  }
  function showLoop(f) {
    nearLoops();
    const rec = vids[f];
    if (!rec || !rec.ok || (live && live.f === f && live.to === 1)) return;
    const v = rec.v;
    try { v.currentTime = 0; } catch {}
    v.play().then(() => {
      if (raf || glide || Math.abs(cur - f) > 0.01) { v.pause(); return; }   // the camera moved meanwhile
      live = { f, v, a: 0, to: 1, from: 0, t0: performance.now(), ms: 700 };
      fade(1, 700);
    }).catch(() => {});
  }
  function hideLoop() { if (live && live.to !== 0) fade(0, 140); }

  // ── input over the world: wheel / trackpad, and a sideways drag, step between the three views ──
  // One gesture moves one view. Trackpad momentum after a step is swallowed by a short cooldown, and pushing past the
  // first or last view does nothing (so a playing scene keeps playing).
  let acc = 0, coolUntil = 0;
  const stopIndex = () => { const t = glide ? glide.to : target; let k = 0; STOPS.forEach((f, i) => { if (Math.abs(f - t) < Math.abs(STOPS[k] - t)) k = i; }); return k; };
  function stepBy(dir) {
    const i = stopIndex(), j = Math.max(0, Math.min(STOPS.length - 1, i + dir));
    if (j === i) return;
    const to = STOPS[j], dur = stopGlide(cur, to);
    lastInput = performance.now(); coolUntil = lastInput + dur + 450;
    onInput?.();
    hideLoop(); clearTimeout(restT);
    target = to; glide = { from: cur, to, t0: performance.now(), dur };
    if (!raf) raf = requestAnimationFrame(tick);
  }
  function nudge(d, need) {
    const now = performance.now();
    if (now < coolUntil) { coolUntil = Math.max(coolUntil, now + 180); acc = 0; return; }  // momentum of the last step
    acc += d;
    if (Math.abs(acc) >= need) { const dir = Math.sign(acc); acc = 0; stepBy(dir); }
  }
  if (!reduce) {
    world.addEventListener("wheel", (e) => {
      const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1;
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * px;
      if (!d) return;
      e.preventDefault();
      nudge(d, 40);
    }, { passive: false });
    let drag = null;
    world.addEventListener("pointerdown", (e) => { if (e.button === 0 && !e.target.closest("a, button")) drag = { x: e.clientX, id: e.pointerId }; });
    world.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) < 2) return;
      drag.x = e.clientX;
      nudge(-dx, 60);
    });
    const end = () => { drag = null; acc = 0; };
    world.addEventListener("pointerup", end); world.addEventListener("pointercancel", end); world.addEventListener("pointerleave", end);
  }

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
  new ResizeObserver(() => { size(); draw(cur, true); }).observe(canvas);
  rested();

  return {
    get frame() { return cur; },
    get target() { return target; },
    follow(f, r = 0.16) { const t = clamp(f); if (!glide && Math.abs(t - target) < 0.05) return; target = t; rate = r; glide = null; kick(); },      // eased chase (column scroll); no move, no interruption
    glideTo(f, dur = 1600) { target = clamp(f); glide = { from: cur, to: target, t0: performance.now(), dur }; kick(); },
    jump(f) { cur = target = clamp(f); glide = null; load(cur).then(() => { draw(cur, true); rested(); }); },
    warm,
    remember() { try { sessionStorage.setItem(KEY, JSON.stringify({ f: Math.round(cur), t: Date.now(), path: location.pathname })); } catch {} },
  };
}
