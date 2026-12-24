// /check: type an agent, see its real repayments as a tower. Every figure comes from /api/*, nothing is filled in.
import { THREE, palette, renderer, box, mat } from "/js/blocks.js";
import { createMira } from "/js/mira.js";

const $ = (s) => document.querySelector(s);
const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const el = (t, cls, text) => { const e = document.createElement(t); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const usd = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (t) => new Date(t * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const get = async (u) => { const r = await fetch("/api/" + u); if (!r.ok) throw Error(r.status); return r.json(); };
const EXPLORER = "https://robinhoodchain.blockscout.com/tx/";
const TEAM = "0x29a64f28a243a8bee454843e65ad22623bc96c47";   // owner of MIRAI's own test agents
const PARTS = { held: "Borrowed money returned", matured: "Longer loans repaid", backing: "Backed by others now", tenure: "Time on record", recourse: "Debts it covered", income: "Outside income", secured: "Loans on its own stock tokens" };

/* ── the scene ── */
const H = 0.62, W = 1.5, MAX = 24;
const scene3d = (() => {
  let r; const canvas = $("#scene");
  try { r = renderer(canvas); } catch { canvas.parentElement.hidden = true; return { build() {}, light() {} }; }
  const P = palette(), scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(28, 1, 0.1, 80);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x2a2622, 1.15));
  const key = new THREE.DirectionalLight(0xfff1dc, 2.5); key.position.set(-5, 11, 7); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); Object.assign(key.shadow.camera, { left: -7, right: 7, top: 16, bottom: -4, near: 1, far: 34 }); key.shadow.normalBias = 0.03; key.shadow.radius = 5; scene.add(key);
  const rim = new THREE.DirectionalLight(0xd8c08a, 0.9); rim.position.set(6, 4, -7); scene.add(rim);
  const world = new THREE.Group(); scene.add(world);
  const put = (w, h, d, c, x, y, z) => { const m = new THREE.Mesh(box(w, h, d, 0.05, 2), mat(c)); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; world.add(m); return m; };
  put(5, 0.34, 3.3, P.stone, 0.5, -0.17, 0.1); put(4.5, 0.3, 2.8, P.stone2, 0.5, -0.49, 0.1); put(1.86, 0.1, 1.86, P.top, -0.7, 0.05, 0);
  const mira = createMira(P, { scale: 1.12, glow: 0.35 }); mira.group.position.set(1.75, 0, 0.55); mira.group.rotation.y = -0.22; world.add(mira.group);
  const tower = new THREE.Group(); tower.position.set(-0.7, 0.1, 0); world.add(tower);
  const from = new THREE.Vector3(2.2, 1.4, 0.9);
  let blocks = [], jobs = [], cur = null, view = 3, viewS = 3, spin = 0, spinS = 0, drag = null, seen = true, last = 0;
  const tone = (i) => P.mira.clone().offsetHSL(0, 0, [0, -0.045, -0.02][i % 3]);
  const seat = (i) => H / 2 + i * H;
  function build(n, missing = 0, ruined = false) {
    tower.traverse((o) => { if (o.material) o.material.dispose(); }); tower.clear(); blocks = []; jobs = []; cur = null;
    n = Math.min(n, MAX); missing = Math.min(missing, 6);
    for (let i = 0; i < n; i++) {
      const m = new THREE.Mesh(box(W, H * 0.97, W, 0.07, 3), mat(tone(i), { roughness: 0.5 })); m.castShadow = m.receiveShadow = true;
      m.position.y = seat(i); m.rotation.y = ruined ? (i % 2 ? 0.35 : -0.25) : 0; tower.add(m); blocks.push(m);
      if (!RM && i >= n - 8) { m.visible = false; jobs.push({ m, i }); }
    }
    for (let i = n; i < n + missing; i++) {   // still to earn before the next floor
      const g = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(W * 0.98, H * 0.94, W * 0.98)), new THREE.LineBasicMaterial({ color: P.accent, transparent: true, opacity: 0.38 }));
      g.position.y = seat(i); tower.add(g);
    }
    view = Math.max(3, (n + missing) * H + 0.5); mira.hold(jobs.length > 0, false); if (!n) mira.wave();
  }
  function step(dt, t) {
    if (!cur && jobs.length) { cur = { ...jobs.shift(), k: 0 }; mira.toss(); mira.hold(false); cur.m.visible = true; }
    if (cur) {
      cur.k = Math.min(1, cur.k + dt / 0.62); const k = cur.k, e = k * k * (3 - 2 * k), y = seat(cur.i);
      cur.m.position.set((from.x + 0.7) * (1 - e), from.y + (y - from.y) * e + Math.sin(k * Math.PI) * 1.1, from.z * (1 - e));
      cur.m.rotation.y = (1 - e) * 1.2; cur.m.scale.setScalar(0.35 + 0.65 * e);
      if (k === 1) { cur = null; if (jobs.length) mira.hold(true, false); else { mira.mood("happy", 2); mira.hop(); } }
    }
    viewS += (view - viewS) * Math.min(1, dt * 3); spinS += (spin - spinS) * Math.min(1, dt * 7);
    world.rotation.y = 0.32 + spinS + (RM ? 0 : Math.sin(t * 0.25) * 0.05);
    const dist = Math.max(viewS * 2.7 + 4.4, 14.2 / Math.min(1.05, cam.aspect));
    cam.position.set(0.55, viewS * 0.5 + 2.3, dist); cam.lookAt(0.55, viewS * 0.44, 0);
  }
  const size = () => { const b = canvas.parentElement.getBoundingClientRect(); r.setSize(b.width, b.height, false); cam.aspect = b.width / b.height; cam.updateProjectionMatrix(); };
  new ResizeObserver(size).observe(canvas.parentElement); size();
  new IntersectionObserver(([e]) => { seen = e.isIntersecting; }).observe(canvas);
  canvas.addEventListener("pointerdown", (e) => { drag = [e.clientX, spin]; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener("pointermove", (e) => { if (drag) spin = drag[1] + (e.clientX - drag[0]) * 0.008; });
  for (const n of ["pointerup", "pointercancel"]) canvas.addEventListener(n, () => { drag = null; });
  addEventListener("pointermove", (e) => mira.look((e.clientX / innerWidth) * 2 - 1.5, 1 - (e.clientY / innerHeight) * 2), { passive: true });
  r.setAnimationLoop((ms) => { const t = ms / 1000, dt = Math.min(0.05, t - last); last = t; if (!seen) return; step(dt, t); mira.update(t, dt); r.render(scene, cam); });
  return { build, light(i, on) { const m = blocks[i]; if (m) { m.material.emissive.copy(P.accent); m.material.emissiveIntensity = on ? 0.3 : 0; } } };
})();

/* ── the page ── */
let turn = 0;
const backers = new Set();   // pool stakers: /api/agent/:id does not flag them, /api/agents does
function showBlocks(items, total, named) {   // items: oldest first; block n is the tower's nth from the ground
  $("#blocksT").textContent = named ? "Its blocks" : "The blocks";
  const ol = $("#blocks"); ol.replaceChildren();
  if (!items.length) { ol.append(el("li", "empty", total ? "Its repayments could not be listed here." : "No repaid loans yet, so no blocks.")); return; }
  const first = total - items.length;
  items.map((a, i) => [a, first + i]).reverse().forEach(([a, i]) => {
    const li = el("li"), link = el("a", "", "Receipt"); link.href = EXPLORER + a.tx; link.target = "_blank"; link.rel = "noopener";
    li.append(el("span", "", i + 1), el("span", "who", (named ? "" : (a.agentName || "Agent " + a.agent) + ", ") + day(a.t) + (a.late ? ", late" : "")), el("span", "", usd(a.amount)), link);
    li.onpointerenter = () => scene3d.light(i, true); li.onpointerleave = () => scene3d.light(i, false); ol.append(li);
  });
}
const answer = (...n) => $("#answer").replaceChildren(...n);

async function everyone() {
  const my = ++turn;
  try {
    const [s, f, a] = await Promise.all([get("stats"), get("activity?limit=200&kind=repaid"), get("agents")]);
    if (my !== turn) return;
    const paid = f.items.filter((x) => x.k === "repaid").reverse(), n = s.totals.repaidN;
    for (const x of a.items) if (x.isSponsor) backers.add(x.id);
    const pool = a.items.filter((x) => !x.isSponsor), ours = pool.filter((x) => x.owner.toLowerCase() === TEAM).length, team = Number.isFinite(s.team) ? s.team : ours;
    answer(el("p", "big", `${plural(n, "loan")} repaid so far, ${usd(s.totals.repaid)} in all, by ${plural(s.agents, "agent")}. ${s.totals.defaults ? plural(s.totals.defaults, "default") + "." : "No defaults."}`),
      ...(team ? [el("p", "sub", team >= s.agents ? (s.agents === 1 ? "That agent is the team's own." : "All of those agents are the team's own: its tests and the agents it runs itself.") : `${team} of those agents ${team === 1 ? "is" : "are"} the team's own: its tests and the agents it runs itself.`)] : []));
    showBlocks(paid, n, false); $("#scoreBox").hidden = true; scene3d.build(n);
    const row = $("#try"); row.replaceChildren("Try"); pool.slice(0, 3).forEach((x) => { const b = el("button", "", x.name || "Agent " + x.id); b.type = "button"; b.onclick = () => check(x.id, x.name); row.append(b); });
  } catch { if (my === turn) answer(el("p", "big", "The records could not be read just now. Reload to try again.")); }
}

async function check(id, name) {
  const my = ++turn; close(); $("#q").value = name || String(id); answer(el("p", "big", "Reading its record"));
  try {
    const a = await get("agent/" + id); if (my !== turn) return;
    if (backers.has(id) && !a.repaidN) a.isSponsor = true;
    history.replaceState(null, "", "#" + id);
    if (a.unknown) { answer(el("p", "big", `There is no agent ${id} on Robinhood Chain.`)); $("#scoreBox").hidden = true; showBlocks([], 0, true); scene3d.build(0); return; }
    const who = a.name || "Agent " + id, n = a.repaidN || 0, m = a.mirai, num = el("p", "num", m ? m.score : 0); num.append(el("small", "", "MIRAI Score, out of 1,000"));
    if (a.isSponsor) answer(el("p", "big", `${who} is a backer. It stakes money behind other agents and does not borrow, so it has no tower.`));
    else if (!n && !a.defaulted) answer(num, el("p", "big", a.loans ? `${who} has borrowed, and has not repaid a loan yet.` : `${who} has never borrowed on MIRAI. There is nothing to judge it by yet.`));
    else answer(num, el("p", "big" + (a.defaulted ? " bad" : ""), a.defaulted ? `${who} has defaulted on a loan.` : `${who} repaid ${plural(n, "loan")}, ${usd(a.repaid)} in all, ${a.late ? a.late + " late" : "none late"}.`),
      ...(a.owner?.toLowerCase() === TEAM ? [el("p", "sub", "This is one of our own test agents.")] : []));
    const need = m?.next?.needs?.find((x) => x.key === "backedRepaid"), missing = need && !need.met && !a.isSponsor && !a.defaulted ? Math.max(0, need.need - need.have) : 0;
    showBlocks((a.activity || []).filter((x) => x.k === "repaid").reverse(), n, true); scene3d.build(n, missing, a.defaulted);
    const on = Boolean(m && !a.isSponsor); $("#scoreBox").hidden = !on;
    if (on) {
      $("#parts").replaceChildren(...m.components.map((c) => { const d = el("div"), dt = el("dt", "", PARTS[c.key] || c.key), bar = el("i"), b = el("b"); b.style.width = Math.min(100, c.points / c.max * 100) + "%"; bar.append(b); dt.append(el("span", "", `${Math.round(c.points)} of ${c.max}`)); d.append(dt, el("dd", "", c.why), bar); return d; }));
      const more = m.next?.needs?.some((x) => x.key !== "backedRepaid" && !x.met);
      $("#next").textContent = missing ? `Each outlined block is a loan it still has to repay to reach the next floor, ${m.next.floor}.${more ? " That floor asks for more than repaid loans." : ""}` : "";
    }
  } catch { if (my === turn) answer(el("p", "big", "That record could not be read just now. Try again in a moment.")); }
}

/* search box */
const q = $("#q"), list = $("#list"); let hits = [], at = -1, timer, seq = 0;
function close() { clearTimeout(timer); seq++; list.hidden = true; at = -1; q.setAttribute("aria-expanded", "false"); q.removeAttribute("aria-activedescendant"); }
const find = async (v) => (await get("directory?limit=6&q=" + encodeURIComponent(v))).items || [];
function mark() { [...list.children].forEach((li, i) => li.setAttribute("aria-selected", i === at)); if (at >= 0) q.setAttribute("aria-activedescendant", "o" + at); }
q.addEventListener("input", () => {
  close(); const v = q.value.trim(); if (!v) { history.replaceState(null, "", location.pathname); everyone(); return; } if (v.length < 2) return;
  const my = seq; timer = setTimeout(async () => {
    const items = await find(v).catch(() => []); if (my !== seq || !items.length) return; hits = items;
    list.replaceChildren(...hits.map((h, i) => { const li = el("li"); li.id = "o" + i; li.role = "option"; li.append(el("span", "", h.name || "Unnamed agent"), el("span", "", "#" + h.id)); li.onpointerdown = (e) => { e.preventDefault(); check(h.id, h.name); }; return li; }));
    list.hidden = false; q.setAttribute("aria-expanded", "true"); mark();
  }, 180);
});
q.addEventListener("keydown", (e) => {
  if (e.key === "Escape") close();
  if (!list.hidden && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); at = (at + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length; mark(); }
});
q.addEventListener("blur", close);
q.addEventListener("focus", () => setTimeout(() => q.select()));
$("#form").addEventListener("submit", async (e) => {
  e.preventDefault(); const v = q.value.trim().replace(/^#/, ""); if (!v) return;
  if (at >= 0 && !list.hidden) return check(hits[at].id, hits[at].name);
  if (/^\d{1,9}$/.test(v)) return check(+v);
  close(); const my = ++turn;
  try { const h = await find(v); if (my !== turn) return; const x = h.find((i) => (i.name || "").toLowerCase() === v.toLowerCase()) || h[0]; if (x) check(x.id, x.name); else answer(el("p", "big", `No agent called "${v}" is registered on Robinhood Chain.`)); }
  catch { answer(el("p", "big", "The search did not answer. Try again in a moment.")); }
});

await everyone();
if (/^#\d{1,9}$/.test(location.hash)) check(+location.hash.slice(1));
