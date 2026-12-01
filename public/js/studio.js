// Shared runtime for the four studio pages (home, board, agents, participate; concept A "One studio"): the entrance
// that never fights the cross-page view transition, the reading column's scroll memory and small helpers.
// The header, footer, live block, wallet and toast come from /js/site.js like on every page.
import { M, api, toast } from "/js/site.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const root = document.documentElement;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const phone = () => matchMedia("(max-width: 960px)").matches;

// ── the reading column remembers where it was (desktop: the column scrolls, not the page) ──
const col = $(".col");
const key = "mirai.col." + location.pathname;
const remember = () => { try { sessionStorage.setItem(key, String(col?.scrollTop || 0)); } catch {} };
addEventListener("pageswap", remember);
addEventListener("pagehide", remember);
try {
  const nav = performance.getEntriesByType("navigation")[0];
  if (col && nav?.type === "back_forward" && !phone()) col.scrollTop = +sessionStorage.getItem(key) || 0;
} catch {}

// ── entrance ──
// A cross-page view transition already cross-fades the column and the panel, so then the column is left alone and
// only the scene's own settle runs (onEnter hooks). On a fresh load (or without view transitions) it rises in.
const hooks = [];
let entered = null;
export function onEnter(fn) { hooks.push(fn); if (entered) fn(entered); }
function enter(vt) {
  if (entered) return;
  entered = { vt: Boolean(vt), reduce, transition: vt || null };
  const g = window.gsap;
  if (!vt && !reduce && g) {
    const items = $$(".col .rise");
    g.set(items, { opacity: 0, y: 14 });
    g.set(".plate", { opacity: 0, y: 10 });
    g.set(".scene", { opacity: 0, scale: 1.035 });
    root.classList.remove("pre");
    g.to(".scene", { opacity: 1, scale: 1, duration: 1.3, ease: "power2.out", clearProps: "transform" });
    g.to(items, { opacity: 1, y: 0, duration: 0.75, ease: "power3.out", stagger: 0.055, delay: 0.05, clearProps: "transform,opacity" });
    g.to(".plate", { opacity: 1, y: 0, duration: 0.8, ease: "power3.out", delay: 0.35, clearProps: "transform,opacity" });
  }
  root.classList.remove("pre");
  hooks.forEach((fn) => fn(entered));
}
// gsap loads deferred; it is there by the time module scripts run (both run after parsing, in order)
if (window.__revealed !== undefined) enter(window.__revealed);
else if ("onpagereveal" in window) addEventListener("pagereveal", (e) => enter(e.viewTransition), { once: true });
else enter(null);

// quiet number swap when live data lands
export function put(el, html) {
  if (!el || el.innerHTML === html) return;
  el.innerHTML = html;
  if (!reduce && el.animate) el.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 380, easing: "ease-out" });
}

// the right edge of the glass reading column (0 on phones, where the world is a band above the page)
const inset = () => { const g = $(".glass"); return !phone() && g ? g.getBoundingClientRect().right : 0; };

export const A = { $, $$, M, S: M.S, api, toast, onEnter, put, reduce, phone, inset };
