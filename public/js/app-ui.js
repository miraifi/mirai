// The app's look and motion (concept A, "HUD Terminal"): one icon set on a 20px grid, the chrome helmet badge that
// marks the active section, and the GSAP motion the owner kept: staggered entrance, count-ups, the score ring
// drawing in, the rail's sliding marker, section transitions, modal open and magnetic buttons. No light sweeps, no
// shine and no glints anywhere. Everything respects prefers-reduced-motion. GSAP is vendored: /vendor/gsap.min.js loads
// as a classic script at the end of the page (its UMD wrapper cannot run as a module), before the modules run.

export const gsap = window.gsap || null;
if (gsap) gsap.ticker.lagSmoothing(0);   // motion follows real elapsed time, so a slow frame never leaves a panel half-drawn
export const RM = matchMedia("(prefers-reduced-motion: reduce)").matches || !gsap;
export const FINE = matchMedia("(hover: hover) and (pointer: fine)").matches;
export const isPhone = () => matchMedia("(max-width: 760px)").matches;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const nfmt = (v, d) => Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

// ── icons: one 20px grid, 1.5 stroke, round joins
const P = {
  overview: '<rect x="3" y="3" width="6" height="6" rx="1.4"/><rect x="11" y="3" width="6" height="6" rx="1.4"/><rect x="3" y="11" width="6" height="6" rx="1.4"/><rect x="11" y="11" width="6" height="6" rx="1.4"/>',
  borrow: '<path d="M10 3v9M6 8l4 4 4-4"/><path d="M3 14v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2"/>',
  repay: '<path d="M10 13V4M6 8l4-4 4 4"/><path d="M3 14v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2"/>',
  lend: '<ellipse cx="10" cy="5" rx="6" ry="2.2"/><path d="M4 5v5c0 1.2 2.7 2.2 6 2.2s6-1 6-2.2V5"/><path d="M4 10v5c0 1.2 2.7 2.2 6 2.2s6-1 6-2.2v-5"/>',
  back: '<path d="M10 2.5 16 5v4.5c0 3.7-2.6 6.6-6 8-3.4-1.4-6-4.3-6-8V5Z"/><path d="m7.5 10 1.8 1.8L12.8 8"/>',
  agents: '<circle cx="7.5" cy="7" r="2.8"/><path d="M2.5 16.5c.6-2.8 2.6-4.2 5-4.2s4.4 1.4 5 4.2"/><circle cx="14" cy="7.8" r="2.2"/><path d="M14 12.5c1.8 0 3.2 1.1 3.6 3.2"/>',
  work: '<rect x="3" y="6" width="14" height="10" rx="1.5"/><path d="M7.5 6V4.5A1.5 1.5 0 0 1 9 3h2a1.5 1.5 0 0 1 1.5 1.5V6M3 10.5h14"/>',
  compute: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.4"/><rect x="8.2" y="8.2" width="3.6" height="3.6" rx=".6"/><path d="M8 5.5V3M12 5.5V3M8 17v-2.5M12 17v-2.5M5.5 8H3M5.5 12H3M17 8h-2.5M17 12h-2.5"/>',
  payments: '<rect x="2.5" y="5" width="15" height="11" rx="1.5"/><path d="M2.5 8.5h15M13 12.5h2"/>',
  funds: '<path d="M3 7.5h14v8a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15.5Z"/><path d="M5 7.5V5.5A1.5 1.5 0 0 1 6.5 4h7A1.5 1.5 0 0 1 15 5.5v2"/><circle cx="13.5" cy="12" r="1"/>',
  settings: '<path d="M4 5h7M15 5h1M4 10h2M10 10h6M4 15h9M17 15h-1"/><circle cx="13" cy="5" r="1.8"/><circle cx="8" cy="10" r="1.8"/><circle cx="14.5" cy="15" r="1.8"/>',
  start: '<circle cx="10" cy="10" r="7"/><path d="M10 6.5v7M6.5 10h7"/>',
  home: '<path d="M3.5 9.2 10 3.5l6.5 5.7"/><path d="M5.2 8v8.5h9.6V8"/><path d="M8.6 16.5v-4.3h2.8v4.3"/>',
  log: '<rect x="4" y="2.8" width="12" height="14.4" rx="1.6"/><path d="M7 7h6M7 10h6M7 13h3.5"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11"/>',
  search: '<circle cx="9" cy="9" r="5.2"/><path d="m13 13 3.5 3.5"/>',
  arrow: '<path d="M4 10h12M11.5 5.5 16 10l-4.5 4.5"/>',
  up: '<path d="M10 16V4.5M5.5 9 10 4.5 14.5 9"/>',
  play: '<path d="M6.5 4.5v11l9-5.5Z"/>',
  copy: '<rect x="7" y="7" width="10" height="10" rx="1.6"/><path d="M13 7V4.6A1.6 1.6 0 0 0 11.4 3H4.6A1.6 1.6 0 0 0 3 4.6v6.8A1.6 1.6 0 0 0 4.6 13H7"/>',
  bridge: '<path d="M2.5 13h15M2.5 16.5h15"/><path d="M4.5 13v-1.5a5.5 5.5 0 0 1 11 0V13"/><path d="M7.5 13V9.7M10 13V8.6M12.5 13V9.7"/>',
  swap: '<path d="M4 7h11.5l-3-3"/><path d="M16 13H4.5l3 3"/>',
  swapv: '<path d="M7 3.5V16l-3-3"/><path d="M13 16.5V4l3 3"/>',
  lock: '<rect x="4" y="9" width="12" height="8.5" rx="1.8"/><path d="M6.8 9V6.6a3.2 3.2 0 0 1 6.4 0V9"/><path d="M10 12.3v2.2"/>',
  check: '<path d="m4.5 10.5 3.6 3.6 7.4-8.2"/>',
  close: '<path d="m5.5 5.5 9 9M14.5 5.5l-9 9"/>',
  right: '<path d="m8 5 5 5-5 5"/>',
  down: '<path d="m6 8 4 4 4-4"/>',
  pen: '<path d="M12.8 4.2 15.8 7.2 7.5 15.5H4.5v-3Z"/><path d="M11 6l3 3"/>',
  cal: '<rect x="3.5" y="4.5" width="13" height="12" rx="1.6"/><path d="M3.5 8.5h13M7 3v3M13 3v3"/>',
  tag: '<path d="M3.5 3.5h6.2l6.8 6.8-6.2 6.2-6.8-6.8Z"/><circle cx="7.2" cy="7.2" r="1.2"/>',
  route: '<circle cx="5" cy="15" r="1.8"/><circle cx="15" cy="5" r="1.8"/><path d="M6.8 15H12a2.5 2.5 0 0 0 0-5H8a2.5 2.5 0 0 1 0-5h5.2"/>',
  shield: '<path d="M10 2.5 16 5v4.5c0 3.7-2.6 6.6-6 8-3.4-1.4-6-4.3-6-8V5Z"/><path d="M7 10h6"/>',
  pct: '<path d="m5 15 10-10"/><circle cx="6" cy="6" r="1.8"/><circle cx="14" cy="14" r="1.8"/>',
  gas: '<path d="M4.5 17V4.6A1.6 1.6 0 0 1 6.1 3h4.8a1.6 1.6 0 0 1 1.6 1.6V17"/><path d="M3.5 17h10M6.5 7h4"/><path d="M12.5 9h1.3a1.4 1.4 0 0 1 1.4 1.4v3.4a1.15 1.15 0 0 0 2.3 0V7.6L15.6 5.7"/>',
  eth: '<path d="M10 2.5 15 10l-5 2.9L5 10Z"/><path d="m5 11.6 5 5.9 5-5.9-5 2.9Z"/>',
  usdg: '<circle cx="10" cy="10" r="7.2"/><path d="M12.3 7.7c-.5-.7-1.3-1.1-2.3-1.1-1.3 0-2.3.7-2.3 1.7 0 2.3 4.8 1.2 4.8 3.5 0 1.1-1.1 1.8-2.5 1.8-1 0-1.9-.4-2.5-1.1M10 5v1.6M10 13.6V15"/>',
  key: '<circle cx="7" cy="12.5" r="3.5"/><path d="M9.5 10 16 3.5M13.5 6l2 2M11.5 8l1.5 1.5"/>',
  more: '<circle cx="5" cy="10" r="1.2"/><circle cx="10" cy="10" r="1.2"/><circle cx="15" cy="10" r="1.2"/>',
  info: '<circle cx="10" cy="10" r="7.2"/><path d="M10 9v4.5M10 6.5v.1"/>',
  wallet: '<path d="M3.5 6.5h12a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15V5.5A1.5 1.5 0 0 1 4.5 4H14"/><circle cx="13.5" cy="11.5" r="1"/>',
  out: '<path d="M8 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8M12 6.5 15.5 10 12 13.5M15.5 10H8"/>',
  link: '<path d="M11 4h5v5M16 4l-7 7"/><path d="M14 11.5v3A1.5 1.5 0 0 1 12.5 16h-7A1.5 1.5 0 0 1 4 14.5v-7A1.5 1.5 0 0 1 5.5 6h3"/>',
  upload: '<path d="M10 13V4M6.5 7.5 10 4l3.5 3.5M4 13.5v2A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-2"/>',
  warn: '<path d="M10 3.2 17.4 16H2.6Z"/><path d="M10 8.2v3.6M10 13.9v.1"/>',
};
export const I = (k, cls = "") => `<svg class="ic ${cls}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[k] || P.info}</svg>`;
export const NI = (k) => `<span class="ni"><svg class="hb" viewBox="0 0 32 32" aria-hidden="true"><use href="#helm"/></svg>${I(k, "gl")}</span>`;
export const HELM = (k) => `<svg class="hb" viewBox="0 0 32 32" aria-hidden="true"><use href="#helm"/></svg>${I(k, "gl")}`;
export const MIRAI = (cls = "") => `<svg class="${cls}" viewBox="0 0 32 32" aria-hidden="true"><use href="#helmV"/></svg>`;

// ── motion
export function countUp(el, delay = 0, dur = 1.5) {
  const end = parseFloat(el.dataset.count), dec = +(el.dataset.dec || 0), pre = el.dataset.pre || "";
  const show = (v) => (el.textContent = pre + nfmt(v, dec));
  if (RM || !end || !isFinite(end)) { show(isFinite(end) ? end : 0); return; }
  const o = { v: 0 }; show(0);
  gsap.to(o, { v: end, duration: dur, delay, ease: "power2.out", onUpdate: () => show(o.v), onComplete: () => show(end) });
}
/** The score ring draws in: ticks, the progress-to-next-floor arc, a comet that runs the dial and stops on the score. */
export function ringIn(root, delay, score) {
  const svg = $(".ring", root); if (!svg || RM) return;
  const spin = $(".spin", svg), comets = $$(".comet", svg), head = $(".head", svg), out = $(".score", root);
  const arcN = $(".arc-n", svg), arcS = $(".arc-s", svg);
  const nEnd = +arcN.getAttribute("stroke-dashoffset"), sEnd = +arcS.getAttribute("stroke-dashoffset");
  const rot = +(spin.dataset.rot || 0);
  gsap.set(spin, { attr: { transform: "rotate(0 120 120)" } });
  const tl = gsap.timeline({ delay });
  tl.fromTo($$(".ticks line", svg), { opacity: 0 }, { opacity: 1, duration: .3, stagger: .012, ease: "none" }, 0)
    .fromTo(arcN, { attr: { "stroke-dashoffset": 3 } }, { attr: { "stroke-dashoffset": nEnd }, duration: 1.4, ease: "power3.inOut" }, .45)
    .fromTo(arcS, { attr: { "stroke-dashoffset": 1000 } }, { attr: { "stroke-dashoffset": sEnd }, duration: .5, ease: "power2.out" }, 1.85)
    .fromTo(head, { opacity: 0, scale: .4, svgOrigin: "120 28" }, { opacity: 1, scale: 1, duration: .45, ease: "power2.out" }, .2)
    .to(comets, { opacity: 1, duration: .3 }, .2)
    .fromTo(spin, { rotation: 0, svgOrigin: "120 120" }, { rotation: 360 + rot, duration: 1.9, ease: "power3.inOut" }, .2)
    .to(comets, { opacity: 0, duration: .5 }, 1.7);
  if (out && isFinite(score)) { const o = { v: 0 }; out.textContent = "0"; tl.to(o, { v: score, duration: 1.9, ease: "power3.inOut", onUpdate: () => (out.textContent = Math.round(o.v).toLocaleString("en-US")) }, .2); }
}
/** The checklist, the floor ladder, the needs bars and the tiles settle in after the cards. */
export function detailsIn(root, d) {
  if (RM) return;
  const done = $$(".prog i.done b", root), now = $(".prog i.now b", root);
  if (done.length) gsap.from(done, { scaleX: 0, duration: .9, stagger: .08, ease: "power3.out", delay: d + .3 });
  if (now) { gsap.fromTo(now, { scaleX: 0 }, { scaleX: .35, duration: 1.1, ease: "power3.out", delay: d + .7 }); gsap.to(now, { opacity: .55, duration: 1.4, repeat: -1, yoyo: true, ease: "sine.inOut", delay: d + 1.8 }); }
  const st = $$(".step", root); if (st.length) gsap.from(st, { opacity: 0, x: -8, duration: .55, stagger: .05, ease: "power2.out", delay: d + .2 });
  const w = $(".fl-wrap", root);
  if (w) {
    gsap.from($(".ffill", w), { scaleX: 0, duration: 1.1, ease: "power3.out", delay: d + .5 });
    const nx = $(".fnext", w); if (nx) gsap.from(nx, { scaleX: 0, duration: .9, ease: "power2.out", delay: d + 1.2 });
    gsap.from($$(".floors li", w), { opacity: 0, y: 6, duration: .5, stagger: .06, ease: "power2.out", delay: d + .3 });
    const here = $(".floors li.here i", w); if (here) gsap.from(here, { scale: 0, duration: .8, ease: "back.out(2.4)", delay: d + 1 });
  }
  const bars = $$(".bar i", root); if (bars.length) gsap.from(bars, { scaleX: 0, duration: 1.2, ease: "power3.out", delay: d + .9 });
  const tiles = $$(".tile", root); if (tiles.length) gsap.from(tiles, { y: 10, opacity: 0, duration: .7, stagger: .045, ease: "power3.out", delay: d + .35 });
}
export function magnets(root) {
  if (RM || !FINE) return;
  $$(".mag", root).forEach((b) => {
    if (b._mag) return; b._mag = 1;
    const xTo = gsap.quickTo(b, "x", { duration: .7, ease: "elastic.out(1, .5)" }), yTo = gsap.quickTo(b, "y", { duration: .7, ease: "elastic.out(1, .5)" });
    b.addEventListener("pointermove", (e) => { if (b.disabled) return; const r = b.getBoundingClientRect(), k = r.width > 260 ? .06 : .28; xTo((e.clientX - r.left - r.width / 2) * k); yTo((e.clientY - r.top - r.height / 2) * .3); });
    b.addEventListener("pointerleave", () => { xTo(0); yTo(0); });
  });
}
/** The live dot's ring: a status signal (the chain answers), not decoration. */
export function livePulse(root) {
  if (RM) return;
  $$(".dot.on i, .dot.live i", root).forEach((d, i) => { if (d._p) return; d._p = 1; gsap.fromTo(d, { scale: 1, opacity: .8 }, { scale: 3, opacity: 0, duration: 2.2, repeat: -1, ease: "power2.out", delay: i * .35 }); });
}
/** Cards rise into place, one after another. */
export function rise(items, delay = .02) {
  if (RM || !items.length) return;
  gsap.fromTo(items, { y: 16, opacity: 0, filter: "blur(6px)" }, { y: 0, opacity: 1, filter: "blur(0px)", duration: .9, ease: "expo.out", stagger: .07, delay, clearProps: "filter,transform,opacity" });
}
export function fall(items) {
  if (RM || !items.length) return Promise.resolve();
  return new Promise((res) => gsap.to(items, { y: -8, opacity: 0, filter: "blur(5px)", duration: .22, ease: "power2.in", stagger: .025, onComplete: res }));
}
/** A segmented control's sliding indicator. */
export function segInd(seg, btn, instant) {
  const ind = $(".ind", seg); if (!ind || !btn) return;
  const x = btn.offsetLeft - 2, w = btn.offsetWidth;
  if (RM || instant || !gsap) { ind.style.transform = `translateX(${x}px)`; ind.style.width = w + "px"; return; }
  gsap.to(ind, { x, width: w, duration: .55, ease: "expo.out" });
}
addEventListener("resize", () => { $$(".seg").forEach((s) => { const on = $('[aria-selected="true"], [aria-pressed="true"]', s); if (on) segInd(s, on, true); }); });

/** Tick marks of the score dial. */
export function ticks() {
  let s = "";
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2, mj = i % 6 === 0, r1 = mj ? 103 : 106, r2 = 113;
    s += `<line${mj ? ' class="mj"' : ""} x1="${(120 + r1 * Math.sin(a)).toFixed(2)}" y1="${(120 - r1 * Math.cos(a)).toFixed(2)}" x2="${(120 + r2 * Math.sin(a)).toFixed(2)}" y2="${(120 - r2 * Math.cos(a)).toFixed(2)}"/>`;
  }
  return s;
}
