// Entrance gate for the studio pages (loaded blocking in <head>, so it runs before the first paint). The column waits
// hidden (html.pre) until we know how the page arrived: carried in by a cross-page view transition, the transition
// already fades it, so it shows at once; on a fresh load /js/studio.js lets it rise in with GSAP. Never longer than
// 2.5 s, and never with reduced motion.
(function () {
  var d = document.documentElement;
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) d.classList.add("pre");
  addEventListener("pagereveal", function (e) { window.__revealed = e.viewTransition || null; if (e.viewTransition) d.classList.remove("pre"); });
  setTimeout(function () { d.classList.remove("pre"); }, 2500);
})();
