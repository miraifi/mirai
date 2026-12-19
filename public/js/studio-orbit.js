// The world behind the studio pages: the MIRAI clearing, as one short seamless loop per page, drawn full-bleed on a
// canvas behind the glass reading column. Owner, 19 Dec: no scrolling through the world any more, the picture simply
// moves and loops. So a page shows one view (home: the mechanic with MIRA, board: the professor, participate: the
// friend with the kite): its still (/img/orbit/live/s<frame>.jpg) appears at once, then its 4-second loop
// (/img/orbit/live/s<frame>.webm|mp4) plays over it. That is one picture and one small video per page instead of a
// 257-frame sequence.
//
// Drawing. The picture is laid out for the visible area right of the column: a little smaller than "cover" so the
// visitor sees a wide landscape, placed so its subject sits in the middle of that area. What is left (under the glass
// column, thin bands above and below) is the same picture, blurred and dimmed, so nothing is ever empty. The sharp
// picture's top and bottom edges are feathered into that blur. The canvas is redrawn once per video frame, and the
// video pauses while the world is off screen or the tab is hidden. Reduced motion: the still only.
//
// The wheel over the world scrolls the reading column (on desktop the column scrolls, not the page), so a visitor
// can scroll from anywhere on the page.
export const ORBIT = { count: 257, kite: 126, professor: 200, sea: 248 };
export const STOPS = [0, 200, 126];
export const stopGlide = () => 0;
// fx: the subject's x in the picture (0…1 of its width)
export const STATIONS = [
  { f: 0, fx: 0.30, loop: "s0" },
  { f: 126, fx: 0.52, loop: "s126" },
  { f: 200, fx: 0.42, loop: "s200" },
];
const KEY = "mirai.orbit";
const ASPECT = 16 / 9;
const stationOf = (f) => STATIONS.reduce((a, b) => (Math.abs(b.f - f) < Math.abs(a.f - f) ? b : a));
export const focusAt = (f) => stationOf(f).fx;

// pages no longer hand a camera position to each other; the old key is cleared so nothing stale stays behind
export function handoff() {
  try { sessionStorage.removeItem(KEY); } catch {}
  return null;
}

export function orbitScene(canvas, { base = "/img/orbit", start = 0, world = canvas.parentElement, inset = () => 0 } = {}) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const phone = () => matchMedia("(max-width: 960px)").matches;
  const md = document.createElement("canvas"); md.width = 192; md.height = 108; const mdx = md.getContext("2d");
  const sm = document.createElement("canvas"); sm.width = 48; sm.height = 27; const smx = sm.getContext("2d"); // tiny copy → a soft blur when stretched
  mdx.imageSmoothingQuality = smx.imageSmoothingQuality = "high";
  const off = document.createElement("canvas"); const ox = off.getContext("2d"); // the sharp picture with feathered edges
  const fmt = (() => { const t = document.createElement("video"); return t.canPlayType('video/webm; codecs="vp9"') || t.canPlayType("video/webm") ? "webm" : "mp4"; })();
  let st = stationOf(start), still = null, video = null, playing = false, visible = true, W = 0, H = 0, token = 0;

  // where the picture sits, in CSS pixels of the canvas: a wide view of the area right of the column, subject centred
  function layout() {
    const vx0 = Math.max(0, Math.min(W - 120, inset())), vw = W - vx0;
    const k = phone() ? 0.86 : 0.82;                     // up to 18% smaller than cover: more landscape, thin blur bands
    const dw = Math.max(vw, H * k * ASPECT), dh = dw / ASPECT;
    const y0 = (H - dh) / 2;
    let x0 = vx0 + vw / 2 - st.fx * dw;
    x0 = Math.min(vx0, Math.max(W - dw, x0));            // never leave the visible area uncovered
    return { x0, y0, dw, dh, vx0, feather: Math.min(56, dh * 0.07) };
  }
  function size() {
    W = canvas.clientWidth; H = canvas.clientHeight;
    const cw = Math.round(W * dpr), ch = Math.round(H * dpr);
    if (cw && ch && (canvas.width !== cw || canvas.height !== ch)) { canvas.width = cw; canvas.height = ch; off.width = cw; off.height = ch; }
  }
  function draw() {
    const im = playing && video && video.readyState >= 2 ? video : still;
    if (!im || !W) return;
    const L = layout(), d = dpr;
    // 1. the blur: the picture shrunk to a few dozen pixels and stretched back, over everything, dimmed
    mdx.drawImage(im, 0, 0, md.width, md.height); smx.drawImage(md, 0, 0, sm.width, sm.height); // two steps: no shimmer
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    const cs = Math.max(W / ASPECT, H), cw = cs * ASPECT;  // cover the whole canvas
    ctx.globalAlpha = 1;
    ctx.drawImage(sm, (W - cw) / 2 * d, (H - cs) / 2 * d, cw * d, cs * d);
    if (L.x0 <= 0) ctx.drawImage(sm, L.x0 * d, L.y0 * d, L.dw * d, L.dh * d); // lined up with the sharp picture when it spans the glass (no seam)
    ctx.fillStyle = "rgba(9, 9, 11, .42)"; ctx.fillRect(0, 0, W * d, H * d);
    // 2. the sharp picture, right of the column, its top and bottom feathered into the blur
    ox.globalCompositeOperation = "source-over";
    ox.clearRect(0, 0, off.width, off.height);
    ox.drawImage(im, L.x0 * d, L.y0 * d, L.dw * d, L.dh * d);
    const g = ox.createLinearGradient(0, L.y0 * d, 0, (L.y0 + L.dh) * d), fr = L.feather / L.dh;
    g.addColorStop(0, "rgba(0,0,0,0)"); g.addColorStop(fr, "#000"); g.addColorStop(1 - fr, "#000"); g.addColorStop(1, "rgba(0,0,0,0)");
    ox.globalCompositeOperation = "destination-in"; ox.fillStyle = g; ox.fillRect(0, 0, off.width, off.height);
    ctx.save(); ctx.beginPath(); ctx.rect(L.vx0 * d, 0, (W - L.vx0) * d, H * d); ctx.clip();
    ctx.drawImage(off, 0, 0);
    ctx.restore();
    canvas.classList.add("on");
    canvas.dataset.frame = st.f;                         // which view is on screen, and whether its loop plays
    canvas.dataset.loop = playing ? st.f : "";
  }

  // one redraw per new video frame
  function pump(v, my) {
    const next = () => {
      if (my !== token || v !== video) return;
      if (playing && visible && !document.hidden) draw();
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(next); else requestAnimationFrame(next);
    };
    next();
  }
  function show(s) {
    st = s;
    const my = ++token;
    playing = false;
    if (video) { video.pause(); video.removeAttribute("src"); video.load(); video = null; }
    const im = new Image(); im.decoding = "async";
    im.onload = () => { if (my !== token) return; still = im; if (!playing) draw(); };
    im.src = `${base}/live/${s.loop}.jpg`;
    if (reduce) return;
    const v = document.createElement("video");
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = "auto"; v.setAttribute("muted", ""); v.setAttribute("playsinline", "");
    v.addEventListener("playing", () => { if (my !== token) return; playing = true; pump(v, my); }, { once: true });
    v.src = `${base}/live/${s.loop}.${fmt}`;
    video = v;
    if (visible) v.play().catch(() => {});               // refused (data saver, low power): the still stays
  }
  const go = (f) => { const s = stationOf(f); if (s !== st) show(s); };

  // pause while the world is off screen (phones: it is a band above the page) or the tab is hidden
  const wake = () => { if (!video || reduce) return; if (visible && !document.hidden) video.play().catch(() => {}); else video.pause(); };
  if ("IntersectionObserver" in window) new IntersectionObserver((es) => { visible = es[es.length - 1].isIntersecting; wake(); }).observe(canvas);
  document.addEventListener("visibilitychange", wake);

  // the wheel over the world scrolls the reading column (desktop)
  const col = document.querySelector(".col");
  if (col && world) world.addEventListener("wheel", (e) => {
    if (phone() || e.ctrlKey) return;
    const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? col.clientHeight : 1;
    col.scrollTop += e.deltaY * px;
  }, { passive: true });

  size();
  show(st);
  new ResizeObserver(() => { size(); draw(); }).observe(canvas);

  return {
    get frame() { return st.f; },
    get target() { return st.f; },
    follow: go,
    glideTo: go,
    jump: go,
    warm: () => Promise.resolve(),
    remember() {},
  };
}
