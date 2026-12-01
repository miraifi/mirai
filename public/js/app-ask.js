// Ask Mirai, the panel on the right of the app: docked beside the page on a wide screen, sliding over it from 761 to
// 1279px, full screen from the phone's bottom bar. It asks the server (POST /api/ask { question, address?, agent? })
// and types the answer in. The answer is plain text: everything is escaped first, then **bold** becomes <b> and line
// breaks become <br>; no HTML from the answer is ever rendered. The panel keeps the last 10 messages of this visit.
import { gsap, RM, FINE, isPhone, I, MIRAI, livePulse } from "/js/app-ui.js";
const M = window.MIRAI;
const { $, $$, esc, wallet } = M;
const KEEP = 10;
const AVX = `<span class="avx">${MIRAI()}</span>`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// the robot cat: a crisp crop of the brand still over the blurred film, in layers that part under the pointer
const ART = { w: 1493, h: 2000, fx: 1232, fy: 724 };

/** Plain answer text → [text, bold] segments. */
function segments(text) {
  const out = [], re = /\*\*([\s\S]+?)\*\*/g;
  let last = 0, m;
  while ((m = re.exec(text))) { if (m.index > last) out.push([text.slice(last, m.index), false]); out.push([m[1], true]); last = re.lastIndex; }
  if (last < text.length) out.push([text.slice(last), false]);
  return out;
}
/** The first n characters of the segments as safe HTML: escaped, then bold and line breaks. */
function segHTML(segs, n) {
  let left = n, out = "";
  for (const [t, b] of segs) {
    if (left <= 0) break;
    const part = t.slice(0, left); left -= part.length;
    const h = esc(part).replace(/\n/g, "<br>");
    out += b ? `<b>${h}</b>` : h;
  }
  return out;
}
const waitWords = (s) => { s = Math.max(1, Math.round(Number(s) || 0)); return s < 90 ? `${s} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`; };

export function initAsk(ctx) {
  const ai = $("#ai"), thread = $("#thread"), tog = $("#aiTog"), cIn = $("#cIn"), send = $("#cSend");
  $("#aiT").innerHTML = MIRAI() + "Ask Mirai";
  tog.innerHTML = MIRAI();
  $("#aiNew").innerHTML = I("pen");
  $("#aiClose").innerHTML = I("right");
  send.innerHTML = I("up");
  const mode = () => (isPhone() ? "sheet" : matchMedia("(max-width: 1279px)").matches ? "float" : "dock");
  let pref = ""; try { pref = localStorage.getItem("mirai.ask") || ""; } catch {}
  let open = mode() === "dock" && pref !== "closed";
  let busy = false;
  const depth = [];

  // ── the suggested questions, from the wallet's real agent when there is one
  function sugs() {
    const a = ctx.focus?.();
    const label = a ? (a.name || `agent #${a.id}`) : "";
    const next = a ? ctx.records?.[a.id]?.score?.next?.floor : "";
    const had = a && (a.line > 0 || a.firstLineAt || a.loans > 0);
    return [
      a ? (next ? `What does ${label} need to reach ${next}?` : `What is ${label}'s MIRAI Score made of?`) : "How do I create an agent?",
      a && had ? `How do I borrow on ${label}'s line?` : "How do I open my first line?",
      "What is in the pool right now?",
    ];
  }
  function emptyHTML() {
    return `<div class="ai-empty" id="aiEmpty">
      <div class="bot" id="bot" aria-hidden="true">
        <video class="bot-film" id="botFilm" muted loop playsinline preload="none" poster="/img/hero-workshop.jpg"><source src="/img/hero-workshop.webm" type="video/webm"><source src="/img/hero-workshop.mp4" type="video/mp4"></video>
        <div class="bot-shade"></div>
        <div class="bot-l bot-crop" data-depth="10"><img src="/img/hero-workshop.jpg" alt=""></div>
        <div class="bot-l bot-motes" data-depth="22">${"<i></i>".repeat(8)}</div>
        <span class="bot-tag"><span class="dot live"><i></i></span>Mirai</span>
      </div>
      <h3>Ask about your agent</h3>
      <p>Mirai reads your agent, its line and the pool on ${esc(M.S.chainName || "Robinhood Chain")} and answers in plain words. It never signs anything: what it suggests waits for your wallet.</p>
      <div class="sugs">${sugs().map((q) => `<button class="sug" type="button" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</div>
    </div>`;
  }
  function fitBot() {
    const bot = $("#bot"); if (!bot || !bot.clientWidth) return;
    const W = bot.clientWidth, H = bot.clientHeight, s = H / 380;
    const L = W * .5 - ART.fx * s, T = H * .5 - ART.fy * s;
    $$(".bot-crop img", bot).forEach((im) => Object.assign(im.style, { width: ART.w * s + "px", height: ART.h * s + "px", left: L + "px", top: T + "px" }));
  }
  function botIn(delay = 0) {
    const bot = $("#bot"); if (!bot) return;
    fitBot();
    const motes = $$(".bot-motes i", bot);
    motes.forEach((m) => Object.assign(m.style, { left: 18 + Math.random() * 64 + "%", top: 14 + Math.random() * 72 + "%" }));
    const film = $("#botFilm", bot);
    film.playbackRate = .6; film.addEventListener("loadedmetadata", () => (film.playbackRate = .6));
    depth.length = 0;
    if (RM) return;
    if (open) { film.preload = "metadata"; film.play().catch(() => {}); }
    gsap.from($(".bot-crop", bot), { opacity: 0, scale: 1.1, duration: 1.6, ease: "expo.out", delay });
    gsap.to($(".bot-crop", bot), { y: -4, duration: 4.2, repeat: -1, yoyo: true, ease: "sine.inOut" });
    motes.forEach((m) => gsap.to(m, { y: gsap.utils.random(-28, -10), x: gsap.utils.random(-8, 8), opacity: gsap.utils.random(.15, .9), duration: gsap.utils.random(4, 8), repeat: -1, yoyo: true, ease: "sine.inOut", delay: gsap.utils.random(0, 3) }));
    if (!FINE) return;
    $$("[data-depth]", bot).forEach((el) => depth.push({ d: +el.dataset.depth, x: gsap.quickTo(el, "x", { duration: 1, ease: "power3" }), r: gsap.quickTo(el, "rotationY", { duration: 1, ease: "power3" }) }));
  }
  if (!RM && FINE) addEventListener("pointermove", (e) => {
    if (!depth.length || !open) return;
    const nx = e.clientX / innerWidth - .5;
    for (const L of depth) { L.x(nx * L.d); L.r(nx * 6); }
  }, { passive: true });
  function reset(animate) {
    if (!RM) $$("#bot *").forEach((el) => gsap.killTweensOf(el));
    thread.innerHTML = emptyHTML();
    botIn(animate ? .35 : 0);
    livePulse(thread);
    if (animate && !RM) gsap.from($$(".ai-empty > *", thread), { opacity: 0, y: 10, duration: .7, stagger: .07, ease: "expo.out", delay: .2 });
  }
  /** New suggestions once the wallet's agents are read (only while nothing has been asked). */
  function refresh() {
    const box = $(".sugs", thread); if (!box || !$("#aiEmpty")) return;
    const want = sugs(), have = $$(".sug", box).map((b) => b.dataset.q);
    if (want.join("|") === have.join("|")) return;
    box.innerHTML = want.map((q) => `<button class="sug" type="button" data-q="${esc(q)}">${esc(q)}</button>`).join("");
  }
  const nearBottom = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
  function trim() {
    const msgs = $$(".msg", thread);
    for (let i = 0; i < msgs.length - KEEP; i++) msgs[i].remove();
  }

  async function ask(text) {
    const q = String(text || "").replace(/\s+/g, " ").trim().slice(0, 600);
    if (!q || busy) return;
    busy = true; send.disabled = true;
    setOpen(true, true);
    const empty = $("#aiEmpty");
    if (empty) { $$("#bot *").forEach((el) => gsap?.killTweensOf(el)); empty.remove(); depth.length = 0; }
    thread.insertAdjacentHTML("beforeend", `<div class="msg u"><span></span></div>`);
    const u = thread.lastElementChild; $("span", u).textContent = q;
    if (!RM) gsap.from(u, { opacity: 0, y: 8, scale: .97, transformOrigin: "100% 100%", duration: .4, ease: "back.out(2)" });
    thread.insertAdjacentHTML("beforeend", `<div class="msg a">${AVX}<div><div class="mt"><span class="typing" aria-label="Mirai is answering"><i></i><i></i><i></i></span></div></div></div>`);
    const m = thread.lastElementChild, mt = $(".mt", m);
    trim();
    thread.scrollTop = thread.scrollHeight;
    let dots = null;
    if (!RM) dots = gsap.to($$(".typing i", m), { y: -3, opacity: .4, duration: .35, stagger: .12, repeat: -1, yoyo: true, ease: "sine.inOut" });
    const body = { question: q };
    if (wallet.connected) body.address = wallet.address;
    const agent = ctx.askAgent?.();
    if (agent) body.agent = agent;
    let answer = "", err = "";
    try {
      const r = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && typeof j.answer === "string" && j.answer.trim()) answer = j.answer.trim();
      else if (r.status === 429) err = `${String(j.error || "That's a lot of questions at once.").trim()} Try again in ${waitWords(j.retryAfter || 30)}.`;
      else err = String(j.error || "Mirai can't answer right now.").trim();
    } catch { err = "Mirai can't answer right now."; }
    dots && dots.kill();
    if (err) {
      m.classList.add("err");
      mt.textContent = err;
    } else {
      const segs = segments(answer.slice(0, 4000)), total = segs.reduce((n, [t]) => n + t.length, 0);
      if (RM) mt.innerHTML = segHTML(segs, total);
      else await new Promise((res) => {
        const o = { n: 0 }, stick = () => { if (nearBottom()) thread.scrollTop = thread.scrollHeight; };
        gsap.to(o, { n: total, duration: Math.min(3.2, Math.max(.6, total / 120)), ease: "none", onUpdate: () => { mt.innerHTML = segHTML(segs, Math.round(o.n)); stick(); }, onComplete: () => { mt.innerHTML = segHTML(segs, total); stick(); res(); } });
      });
    }
    if (nearBottom() || err) thread.scrollTop = thread.scrollHeight;
    busy = false; send.disabled = false;
  }

  // ── open, close, dock
  function apply(animate) {
    const md = mode(), dur = animate && !RM ? (md === "dock" ? .55 : .5) : 0;
    tog.setAttribute("aria-expanded", String(open));
    ai.setAttribute("aria-hidden", String(!open));
    ai.inert = !open;
    if (!gsap) { ai.style.display = open ? "" : "none"; return; }
    gsap.killTweensOf(ai);
    if (md === "dock") { gsap.set(ai, { xPercent: 0, yPercent: 0, autoAlpha: 1 }); gsap.to(ai, { width: open ? 368 : 0, borderLeftWidth: open ? 1 : 0, duration: dur, ease: "power3.inOut", onComplete: fitBot }); }
    else if (md === "float") { gsap.set(ai, { width: 368, yPercent: 0, borderLeftWidth: 1 }); gsap.to(ai, { xPercent: open ? 0 : 104, autoAlpha: open ? 1 : 0, duration: dur, ease: open ? "expo.out" : "power2.in" }); }
    else { gsap.set(ai, { width: "auto", xPercent: 0 }); gsap.to(ai, { yPercent: open ? 0 : 102, autoAlpha: open ? 1 : 0, duration: dur, ease: open ? "expo.out" : "power2.in" }); }
    if (open && animate && !RM && md !== "dock") gsap.from($$(".ai-h, .thread > *, .composer", ai), { opacity: 0, y: 10, duration: .5, stagger: .05, delay: .12, ease: "power2.out" });
    if (open) setTimeout(fitBot, dur * 1000 + 20);
    const film = $("#botFilm"); if (film && !RM) { if (open) { film.preload = "metadata"; film.play().catch(() => {}); } else film.pause(); }
    document.body.classList.toggle("ai-sheet", open && md === "sheet");
  }
  function setOpen(v, animate = true) {
    if (open === v) return;
    open = v;
    if (mode() === "dock") { try { localStorage.setItem("mirai.ask", v ? "open" : "closed"); } catch {} }
    apply(animate);
    if (v && mode() !== "dock" && FINE) setTimeout(() => cIn.focus({ preventScroll: true }), RM ? 0 : 200);
  }
  tog.addEventListener("click", () => setOpen(!open));
  $("#aiClose").addEventListener("click", () => setOpen(false));
  $("#aiNew").addEventListener("click", () => { if (!busy) reset(true); });
  $("#composer").addEventListener("submit", (e) => { e.preventDefault(); const v = cIn.value.trim(); if (!v || busy) return; cIn.value = ""; ask(v); });
  thread.addEventListener("click", (e) => { const b = e.target.closest("[data-q]"); if (b) ask(b.dataset.q); });
  let lastMode = mode();
  addEventListener("resize", () => {
    const md = mode();
    if (md !== lastMode) { lastMode = md; open = md === "dock" && pref !== "closed"; if (gsap) gsap.set(ai, { clearProps: "all" }); apply(false); }
    fitBot();
  });
  reset(false);
  apply(false);
  if (!RM && open && mode() === "dock") { gsap.from(".ai-in", { opacity: 0, x: 18, duration: 1, ease: "expo.out", delay: .25 }); gsap.from(".ai-empty > *", { opacity: 0, y: 10, duration: .8, stagger: .07, ease: "expo.out", delay: .45 }); }
  document.fonts?.ready.then(fitBot);
  return {
    ask, refresh,
    open: () => setOpen(true), close: () => setOpen(false),
    get isOpen() { return open; }, mode,
    context(icon, label) { $("#aiCtx").innerHTML = `${I(icon)}${esc(label)}`; },
  };
}
