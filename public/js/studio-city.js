// The Block City in the Agents page's studio panel (concept A "One studio"), adapted from /js/city.js with the same
// data rules: one tower per agent, the treasury castle in the middle, one block per repaid loan, a lit lamp while a loan is open, rubble after a
// default, backers as wide halls. Re-framed for a tall side panel, with two views:
//   view "city"  (Agents)      the whole city, slowly turning; drag to turn, click a tower to read it
//   view "vault"               the castle at the heart of the city, close (kept as an option; Participate now looks
//                              out over the sea of the clearing instead)
// The canvas starts transparent and settles in (opacity + a short dolly) after its first frame, so it never fights the
// page's view transition. Windows glow brass like a lamp; live things (core, gate, open loans) glow green.
import { THREE, palette, renderer, lights, castle, stars, box, mat, visibility } from "/js/blocks.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createMira } from "/js/mira.js";

const MAXB = 30, H = 0.5;
const BASE = 2 * H; // every agent's tower stands on a ground floor from its first line; repaid loans stack on top
const BRASS = new THREE.Color(0xd8c08a);

export function mountWorld(canvas, { view = "city", onHover, onPick, onReady, inset = () => 0 } = {}) {
  const P = palette();
  const touch = matchMedia("(hover: none)").matches;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const small = innerWidth < 760;
  const r = renderer(canvas, { shadows: !small });
  r.toneMappingExposure = 1.0;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(30, 1, 0.1, 400);
  const L = lights(scene, P, { size: 26 });
  L.warm.color.copy(BRASS); L.warm.intensity = view === "vault" ? 14 : 9; // the castle's own lamp: warm, not neon
  L.key.color.set(0xfff2e2); L.key.intensity = 1.75;                         // warm key, like the workshop lamp
  L.hemi.color.set(0xbdb9b0); L.hemi.groundColor.set(0x1b1a18); L.hemi.intensity = 0.95;
  scene.fog = new THREE.Fog(P.skyMid, 70, 160);
  scene.add(stars(P, 520, 90));
  const clouds = []; // the live city's block clouds read as floating rubble in a small panel, so the sky keeps only its stars

  const controls = new OrbitControls(cam, canvas);
  controls.enableDamping = true; controls.dampingFactor = 0.07;
  controls.minPolarAngle = 0.35; controls.maxPolarAngle = 1.22;
  controls.minDistance = 9; controls.maxDistance = 120;
  controls.autoRotate = !reduce; controls.autoRotateSpeed = view === "vault" ? 0.22 : 0.32;
  controls.enablePan = false; controls.enableZoom = !touch;
  if (touch) { controls.enabled = false; canvas.style.touchAction = "pan-y"; } // phones: the band scrolls with the page
  canvas.addEventListener("pointerdown", () => (controls.autoRotate = false));
  if (reduce) controls.addEventListener("change", () => requestAnimationFrame(() => { controls.update(); r.render(scene, cam); }));

  const world = new THREE.Group(); scene.add(world);
  let built = null;
  const mira = createMira(P, { scale: 1.1 });
  if (!reduce) mira.wave();
  world.add(mira.group);

  const tierColor = {
    unproven: P.mira.clone().lerp(P.stone, 0.35), started: P.mira.clone(), proven: P.mira.clone().lerp(P.accent3, 0.4),
    earned: P.mira.clone().lerp(P.accent, 0.45), backer: P.accent.clone().lerp(P.mira, 0.55), defaulted: P.stone2.clone().lerp(new THREE.Color(0x111111), 0.4),
  };

  function layout(agents, treasuryId) {
    const occ = new Set();
    const key = (x, z) => x + "," + z;
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) occ.add(key(x, z)); // castle
    occ.add(key(2, 4)); occ.add(key(3, 4)); // MIRA's spot
    const taken = new Set(); // tower cells: each tower keeps one free cell around it, so every tower reads on its own
    const free = (x, z) => {
      if (occ.has(key(x, z))) return false;
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (taken.has(key(x + dx, z + dz))) return false;
      return true;
    };
    const place = (ax, az) => {
      for (let rad = 0; rad < 60; rad++) {
        const cand = [];
        for (let x = ax - rad; x <= ax + rad; x++) for (let z = az - rad; z <= az + rad; z++) if (Math.max(Math.abs(x - ax), Math.abs(z - az)) === rad && free(x, z)) cand.push([x, z]);
        if (cand.length) { cand.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1])); const [x, z] = cand[0]; occ.add(key(x, z)); taken.add(key(x, z)); return { x, z }; }
      }
      return { x: 0, z: 0 };
    };
    const halls = agents.filter((a) => a.isSponsor && a.id !== treasuryId);
    const pos = new Map();
    halls.forEach((h, i) => {
      const ang = (i / Math.max(1, halls.length)) * Math.PI * 2 + 0.4;
      const rad = 9 + Math.floor(i / 10) * 7;
      pos.set(h.id, place(Math.round(Math.cos(ang) * rad), Math.round(Math.sin(ang) * rad)));
    });
    const order = [...agents].filter((a) => !(a.isSponsor && a.id !== treasuryId) && a.id !== treasuryId).sort((a, b) => (b.repaidN || 0) - (a.repaidN || 0));
    for (const a of order) {
      const anchor = a.sponsor >= 0 && pos.has(a.sponsor) ? pos.get(a.sponsor) : { x: 0, z: 0 };
      pos.set(a.id, place(anchor.x, anchor.z));
    }
    return pos;
  }

  function build(agents, treasuryId) {
    if (built) { world.remove(built.group); built.group.traverse((o) => { o.geometry?.dispose?.(); }); }
    const group = new THREE.Group();
    const pos = layout(agents, treasuryId);
    let maxR = 6;
    for (const p of pos.values()) maxR = Math.max(maxR, Math.hypot(p.x, p.z) + 2.5);
    maxR = Math.ceil(maxR);

    // ground from occupied cells + margin
    const cells = new Map();
    for (let x = -maxR; x <= maxR; x++) for (let z = -maxR; z <= maxR; z++) if (Math.hypot(x, z) <= maxR - ((x * 7 + z * 13) % 5 === 0 ? 1 : 0)) cells.set(x + "," + z, 0);
    const list = [...cells.keys()].map((k) => k.split(",").map(Number));
    const g1 = box(0.985, 0.985, 0.985, 0.05, 1);
    const top = new THREE.InstancedMesh(g1, mat(0xffffff, { roughness: 0.86 }), list.length);
    const o = new THREE.Object3D();
    const unders = [];
    list.forEach(([x, z], i) => {
      o.position.set(x, 0, z); o.updateMatrix(); top.setMatrixAt(i, o.matrix);
      const n = (x * 31 + z * 17) & 7;
      top.setColorAt(i, P.top.clone().offsetHSL(0, 0, (n - 3.5) * 0.008));
      const edge = maxR - Math.hypot(x, z);
      const depth = Math.max(1, Math.round(1 + edge * 0.55 + (n % 3)));
      for (let k = 1; k <= depth; k++) unders.push([x, -k, z, k / depth, n]);
    });
    top.receiveShadow = true; group.add(top);
    const und = new THREE.InstancedMesh(g1, mat(0xffffff, { roughness: 0.94 }), unders.length);
    unders.forEach(([x, y, z, t, n], i) => { o.position.set(x, y, z); o.updateMatrix(); und.setMatrixAt(i, o.matrix); und.setColorAt(i, (y === -1 ? P.stone : P.stone2).clone().lerp(P.skyLow, t * 0.3).offsetHSL(0, 0, (n - 3.5) * 0.006)); });
    group.add(und);

    // towers
    const owner = [], blocks = [], slabs = [], lamps = [], rubble = [], bases = [];
    agents.forEach((a, ai) => {
      if (a.id === treasuryId) return;
      const p = pos.get(a.id); if (!p) return;
      const hall = a.isSponsor;
      const w = hall ? 0.92 : 0.74;
      slabs.push({ x: p.x, z: p.z, ai, hall });
      if (a.defaulted) { for (let k = 0; k < 5; k++) rubble.push({ x: p.x + ((k * 37) % 7 - 3) * 0.1, z: p.z + ((k * 53) % 7 - 3) * 0.1, k, ai }); return; }
      const n = hall ? Math.min(12, 2 + Math.round(Math.log2(1 + (a.staked || 0)) / 1.6)) : Math.min(MAXB, a.repaidN || 0);
      const col = hall ? tierColor.backer : tierColor[a.tier] || tierColor.started;
      const y0 = hall ? 0.58 : 0.58 + BASE; // an agent's ground floor first, so a tower shows before its first repayment
      if (!hall) bases.push({ x: p.x, z: p.z, w, ai });
      for (let i = 0; i < n; i++) blocks.push({ x: p.x, y: y0 + H / 2 + i * H, z: p.z, w: w * (1 - i * 0.003), col, ai });
      if (a.out > 0) lamps.push({ x: p.x, y: y0 + n * H + 0.2, z: p.z, ai });
    });
    const baseM = new THREE.InstancedMesh(box(1, BASE * 0.98, 1, 0.05, 1), mat(0xffffff, { roughness: 0.8 }), Math.max(1, bases.length));
    const baseCol = P.stone.clone().lerp(P.mira, 0.42);
    bases.forEach((b, i) => { o.position.set(b.x, 0.58 + BASE / 2, b.z); o.scale.set(b.w, 1, b.w); o.updateMatrix(); baseM.setMatrixAt(i, o.matrix); baseM.setColorAt(i, baseCol.clone().offsetHSL(0, 0, ((i * 5) % 5 - 2) * 0.01)); });
    baseM.count = bases.length; baseM.castShadow = true; baseM.receiveShadow = true; group.add(baseM);
    const slabM = new THREE.InstancedMesh(box(0.96, 0.08, 0.96, 0.02, 1), mat(0xffffff), Math.max(1, slabs.length));
    slabs.forEach((s, i) => { o.position.set(s.x, 0.54, s.z); o.updateMatrix(); slabM.setMatrixAt(i, o.matrix); slabM.setColorAt(i, s.hall ? P.accent.clone().lerp(P.stone2, 0.6) : P.stone2.clone().lerp(P.mira, 0.22)); });
    slabM.count = slabs.length; slabM.receiveShadow = true; group.add(slabM);
    const blockM = new THREE.InstancedMesh(box(1, H * 0.96, 1, 0.05, 1), mat(0xffffff, { roughness: 0.62 }), Math.max(1, blocks.length));
    blocks.forEach((b, i) => { o.position.set(b.x, b.y, b.z); o.scale.set(b.w, 1, b.w); o.updateMatrix(); blockM.setMatrixAt(i, o.matrix); blockM.setColorAt(i, b.col.clone().offsetHSL(0, 0, ((i * 7) % 5 - 2) * 0.01)); owner[i] = b.ai; });
    blockM.count = blocks.length; blockM.castShadow = true; blockM.receiveShadow = true; group.add(blockM);
    o.scale.set(1, 1, 1);
    const winM = new THREE.InstancedMesh(box(0.14, 0.16, 0.02, 0, 1), new THREE.MeshStandardMaterial({ color: BRASS, emissive: BRASS, emissiveIntensity: 1.1 }), Math.max(1, blocks.length * 2 + bases.length * 2));
    let wi = 0;
    blocks.forEach((b, i) => {
      if (!(i % 2)) return;
      o.position.set(b.x, b.y, b.z + b.w / 2 + 0.006); o.rotation.set(0, 0, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix);
      o.position.set(b.x + b.w / 2 + 0.006, b.y, b.z); o.rotation.set(0, Math.PI / 2, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix);
    });
    bases.forEach((b) => { // a lit door on the ground floor, front and side
      const y = 0.58 + BASE * 0.42;
      o.position.set(b.x, y, b.z + b.w / 2 + 0.006); o.rotation.set(0, 0, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix);
      o.position.set(b.x + b.w / 2 + 0.006, y, b.z); o.rotation.set(0, Math.PI / 2, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix);
    });
    o.rotation.set(0, 0, 0);
    winM.count = wi; group.add(winM);
    const lampM = new THREE.InstancedMesh(box(0.26, 0.26, 0.26, 0.04, 1), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 2.2 }), Math.max(1, lamps.length));
    lamps.forEach((l, i) => { o.position.set(l.x, l.y, l.z); o.updateMatrix(); lampM.setMatrixAt(i, o.matrix); });
    lampM.count = lamps.length; group.add(lampM);
    const rubM = new THREE.InstancedMesh(box(0.24, 0.2, 0.24, 0.03, 1), mat(tierColor.defaulted), Math.max(1, rubble.length));
    rubble.forEach((b, i) => { o.position.set(b.x, 0.66 + (b.k === 0 ? 0.18 : 0), b.z); o.rotation.set(b.k * 0.7, b.k * 1.3, b.k * 0.4); o.updateMatrix(); rubM.setMatrixAt(i, o.matrix); });
    o.rotation.set(0, 0, 0);
    rubM.count = rubble.length; rubM.castShadow = true; group.add(rubM);

    // backer → agent paths (thin lines on the ground)
    const pts = [];
    for (const a of agents) if (a.sponsor >= 0 && pos.has(a.id) && (pos.has(a.sponsor) || a.sponsor === treasuryId)) {
      const s = a.sponsor === treasuryId ? { x: 0, z: 0 } : pos.get(a.sponsor), t = pos.get(a.id);
      pts.push(new THREE.Vector3(s.x, 0.56, s.z), new THREE.Vector3(t.x, 0.56, t.z));
    }
    if (pts.length) group.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: P.accent, transparent: true, opacity: 0.28 })));
    const cast = castle(P, { scale: 1 }); group.add(cast);
    group.userData.cast = cast;
    world.add(group);
    mira.group.position.set(2.5, 0.5, 4);
    mira.group.rotation.y = -0.35; // faces the camera's side of the city
    const first = !built, prevR = built?.maxR;
    built = { group, agents, owner, slabs, bases, blockM, slabM, baseM, pos, maxR };
    if (first || prevR !== maxR) frame(maxR, first); // a live refresh keeps the visitor's view unless the city grew
    Object.assign(L.key.shadow.camera, { left: -maxR - 4, right: maxR + 4, top: maxR + 4, bottom: -maxR - 4, far: 140 });
    L.key.position.set(maxR, maxR * 2 + 10, maxR * 0.8); L.key.shadow.camera.updateProjectionMatrix();
  }

  // framing: fit the whole island in a tall panel (city) or sit close to the castle (vault)
  const aim = { d: 30, ty: 1.4, from: 1 };
  function frame(R = built?.maxR || 6, intro = false) {
    const a = visAspect || cam.aspect || 1, tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    if (view === "vault") { aim.d = 27 / Math.min(1, a / 0.85); aim.ty = 1.4; }
    else { const need = (R * 1.7) / (tanV * Math.min(1, a)); aim.d = Math.max(26, need); aim.ty = -1.6; }
    controls.target.set(0, aim.ty, 0);
    controls.maxDistance = Math.max(60, aim.d * 2.2);
    const start = intro && !reduce ? (view === "vault" ? 1.9 : 1.3) : 1;
    // from the front-left: the castle gate, MIRA and the nearest towers all face the camera
    const dir = (view === "vault" ? new THREE.Vector3(-0.3, 0.36, 1) : new THREE.Vector3(-0.55, 0.62, 0.85)).normalize();
    cam.position.copy(dir.multiplyScalar(aim.d * start)).add(controls.target);
    aim.from = start; aim.t0 = performance.now();
    controls.update();
  }

  // picking
  const ray = new THREE.Raycaster();
  const m2 = new THREE.Vector2();
  const hl = new THREE.Mesh(box(1.1, 1, 1.1, 0.04, 1), new THREE.MeshBasicMaterial({ color: BRASS, wireframe: true, transparent: true, opacity: 0.6 }));
  hl.visible = false; world.add(hl);
  let hoverIdx = -1;
  function pick(e) {
    if (!built) return -1;
    const rc = canvas.getBoundingClientRect();
    m2.set(((e.clientX - rc.left) / rc.width) * 2 - 1, -((e.clientY - rc.top) / rc.height) * 2 + 1);
    ray.setFromCamera(m2, cam);
    const hits = ray.intersectObjects([built.blockM, built.baseM, built.slabM], false);
    for (const h of hits) {
      if (h.object === built.blockM && h.instanceId != null) return built.owner[h.instanceId];
      if (h.object === built.baseM && h.instanceId != null) return built.bases[h.instanceId]?.ai ?? -1;
      if (h.object === built.slabM && h.instanceId != null) return built.slabs[h.instanceId]?.ai ?? -1;
    }
    return -1;
  }
  function highlight(ai, e) {
    hoverIdx = ai;
    if (ai < 0) { hl.visible = false; onHover?.(null); canvas.style.cursor = ""; return; }
    const a = built.agents[ai], p = built.pos.get(a.id);
    const ht = a.defaulted ? H : a.isSponsor ? 6 * H : BASE + Math.min(MAXB, a.repaidN || 0) * H;
    hl.scale.set(1, ht + 0.3, 1); hl.position.set(p.x, 0.5 + (ht + 0.3) / 2, p.z); hl.visible = true;
    canvas.style.cursor = "pointer";
    onHover?.(a, e);
  }
  if (!touch) {
    canvas.addEventListener("pointermove", (e) => { const ai = pick(e); if (ai !== hoverIdx) highlight(ai, e); else if (ai >= 0) onHover?.(built.agents[ai], e); }, { passive: true });
    canvas.addEventListener("pointerleave", () => highlight(-1));
    let down = null;
    canvas.addEventListener("pointerdown", (e) => (down = [e.clientX, e.clientY]));
    // a click opens the tower under the pointer (or the one highlighted a moment ago: thin slabs move as the camera eases)
    canvas.addEventListener("pointerup", (e) => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { const ai = pick(e), t = ai >= 0 ? ai : hoverIdx; if (t >= 0) onPick?.(built.agents[t]); } down = null; });
  }

  // the canvas fills the window behind the glass column: shift the view so the city is centred in the area right of it
  let visAspect = 0;
  function size() {
    const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return;
    const vx0 = Math.max(0, Math.min(w - 200, inset()));
    r.setSize(w, h, false); cam.aspect = w / h; visAspect = (w - vx0) / h;
    if (vx0) cam.setViewOffset(w, h, -vx0 / 2, 0, w, h); else cam.clearViewOffset();
    cam.updateProjectionMatrix();
  }
  let lastAspect = 0;
  const ro = new ResizeObserver(() => {
    size();
    if (built && aim.from === 1 && Math.abs(visAspect - lastAspect) > 0.04) frame(built.maxR); // keep the fit when the window changes shape
    lastAspect = visAspect;
  });
  ro.observe(canvas);
  let run = true, dead = false, last = performance.now(), t = 0, first = true;
  visibility(canvas, (v) => { if (dead) return; const was = run; run = v; if (v && !was) { last = performance.now(); loop(); } });
  size();
  const ease = (k) => 1 - Math.pow(1 - k, 3);
  function loop() {
    if (!run || dead) return;
    const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000); last = now; t += dt;
    if (aim.from !== 1 && aim.t0) { // settle: a short dolly in after the first frame
      const k = Math.min(1, (now - aim.t0) / (view === "vault" ? 2400 : 1700));
      const want = aim.d * (aim.from + (1 - aim.from) * ease(k));
      const v = cam.position.clone().sub(controls.target).setLength(want);
      cam.position.copy(controls.target).add(v);
      if (k >= 1) aim.from = 1;
    }
    controls.update();
    clouds.forEach((c) => { c.position.x += c.userData.v * dt; if (c.position.x > 40) c.position.x = -40; });
    if (built?.group.userData.cast) built.group.userData.cast.userData.core.rotation.y = t * 0.6;
    mira.look(Math.sin(t * 0.3) * 0.6, 0.1);
    mira.update(t, dt);
    r.render(scene, cam);
    if (first && built) { first = false; aim.t0 = performance.now(); onReady?.(); }
    if (reduce && !first) return; // reduced motion: one still frame, redrawn only when someone turns the city
    requestAnimationFrame(loop);
  }
  loop();
  return {
    build,
    frame: () => { if (!built) return; controls.autoRotate = !reduce; frame(built.maxR); },
    focus(id) { if (!built) return; const ai = built.agents.findIndex((a) => a.id === id); if (ai < 0) return; const p = built.pos.get(id); controls.autoRotate = false; controls.target.set(p.x, 1.2, p.z); highlight(ai); },
    destroy() { dead = true; run = false; ro.disconnect(); r.dispose(); },
  };
}
