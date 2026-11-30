// The live city on /agents: one tower per agent, the treasury castle in the middle, one block per repaid loan,
// a lit lamp while a loan is open, rubble after a default, backers as wide halls with their agents around them.
// Data comes from /api/agents — nothing is drawn that the chain doesn't say.
import { THREE, palette, renderer, lights, castle, cloud, stars, box, mat, visibility } from "./blocks.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createMira } from "./mira.js";

const MAXB = 30, H = 0.5;

export function mountCity(canvas, { onHover, onPick } = {}) {
  const P = palette();
  const small = innerWidth < 760;
  const r = renderer(canvas, { shadows: !small });
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(32, 1, 0.1, 400);
  const L = lights(scene, P, { size: 26 });
  if (!P.light) scene.fog = new THREE.Fog(P.skyMid, 60, 150);
  scene.add(stars(P, 600, 90));
  const clouds = [];
  for (let i = 0; i < 7; i++) { const c = cloud(P, i + 9); c.position.set(-30 + i * 10, -6 - (i % 3) * 2, -14 + (i * 7) % 26); c.userData.v = 0.2 + (i % 3) * 0.08; scene.add(c); clouds.push(c); }

  const controls = new OrbitControls(cam, canvas);
  controls.enableDamping = true; controls.dampingFactor = 0.08;
  controls.minPolarAngle = 0.35; controls.maxPolarAngle = 1.25;
  controls.minDistance = 12; controls.maxDistance = 120;
  controls.autoRotate = true; controls.autoRotateSpeed = 0.35;
  controls.enablePan = false;
  canvas.addEventListener("pointerdown", () => (controls.autoRotate = false));

  const world = new THREE.Group(); scene.add(world);
  let built = null;
  const mira = createMira(P, { scale: 1.1 });
  mira.wave();
  world.add(mira.group);

  const tierColor = {
    unproven: P.mira.clone().lerp(P.stone, 0.35), started: P.mira.clone(), proven: P.mira.clone().lerp(P.accent3, 0.4),
    earned: P.mira.clone().lerp(P.accent, 0.45), backer: P.accent.clone().lerp(P.mira, 0.35), defaulted: P.stone2.clone().lerp(new THREE.Color(0x111111), 0.4),
  };

  function layout(agents, treasuryId) {
    const occ = new Set();
    const key = (x, z) => x + "," + z;
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) occ.add(key(x, z)); // castle
    occ.add(key(2, 4)); occ.add(key(3, 4)); // MIRA's spot
    const place = (ax, az) => {
      for (let rad = 0; rad < 60; rad++) {
        const cand = [];
        for (let x = ax - rad; x <= ax + rad; x++) for (let z = az - rad; z <= az + rad; z++) if (Math.max(Math.abs(x - ax), Math.abs(z - az)) === rad && !occ.has(key(x, z))) cand.push([x, z]);
        if (cand.length) { cand.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1])); const [x, z] = cand[0]; occ.add(key(x, z)); return { x, z }; }
      }
      return { x: 0, z: 0 };
    };
    const halls = agents.filter((a) => a.isSponsor && a.id !== treasuryId);
    const pos = new Map();
    halls.forEach((h, i) => {
      const ang = (i / Math.max(1, halls.length)) * Math.PI * 2 + 0.4;
      const rad = 9 + Math.floor(i / 10) * 7;
      const p = place(Math.round(Math.cos(ang) * rad), Math.round(Math.sin(ang) * rad));
      pos.set(h.id, p);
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
    const addCell = (x, z, k) => { const kk = x + "," + z; if (!cells.has(kk) || cells.get(kk) > k) cells.set(kk, k); };
    for (let x = -maxR; x <= maxR; x++) for (let z = -maxR; z <= maxR; z++) if (Math.hypot(x, z) <= maxR - ((x * 7 + z * 13) % 5 === 0 ? 1 : 0)) addCell(x, z, 0);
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
    const owner = []; // instanceId → agent index
    const blocks = [];
    const slabs = [];
    const lamps = [];
    const rubble = [];
    agents.forEach((a, ai) => {
      if (a.id === treasuryId) return;
      const p = pos.get(a.id); if (!p) return;
      const hall = a.isSponsor;
      const w = hall ? 0.92 : 0.74;
      slabs.push({ x: p.x, z: p.z, ai, hall });
      if (a.defaulted) { for (let k = 0; k < 5; k++) rubble.push({ x: p.x + ((k * 37) % 7 - 3) * 0.1, z: p.z + ((k * 53) % 7 - 3) * 0.1, k, ai }); return; }
      const n = hall ? Math.min(12, 2 + Math.round(Math.log2(1 + (a.staked || 0)) / 1.6)) : Math.min(MAXB, a.repaidN || 0);
      const col = hall ? tierColor.backer : tierColor[a.tier] || tierColor.started;
      for (let i = 0; i < n; i++) { blocks.push({ x: p.x, y: 0.58 + H / 2 + i * H, z: p.z, w: w * (1 - i * 0.003), col, ai }); }
      if (a.out > 0) lamps.push({ x: p.x, y: 0.58 + n * H + 0.2, z: p.z, ai });
    });
    const slabM = new THREE.InstancedMesh(box(0.96, 0.08, 0.96, 0.02, 1), mat(0xffffff), Math.max(1, slabs.length));
    slabs.forEach((s, i) => { o.position.set(s.x, 0.54, s.z); o.scale.set(1, 1, 1); o.updateMatrix(); slabM.setMatrixAt(i, o.matrix); slabM.setColorAt(i, s.hall ? P.accent.clone().lerp(P.stone2, 0.55) : P.stone2.clone().lerp(P.top, 0.45)); });
    slabM.count = slabs.length; slabM.receiveShadow = true; group.add(slabM);
    const blockM = new THREE.InstancedMesh(box(1, H * 0.96, 1, 0.05, 1), mat(0xffffff, { roughness: 0.66 }), Math.max(1, blocks.length));
    blocks.forEach((b, i) => { o.position.set(b.x, b.y, b.z); o.scale.set(b.w, 1, b.w); o.updateMatrix(); blockM.setMatrixAt(i, o.matrix); blockM.setColorAt(i, b.col.clone().offsetHSL(0, 0, ((i * 7) % 5 - 2) * 0.01)); owner[i] = b.ai; });
    blockM.count = blocks.length; blockM.castShadow = true; blockM.receiveShadow = true; group.add(blockM);
    o.scale.set(1, 1, 1);
    const winM = new THREE.InstancedMesh(box(0.14, 0.16, 0.02, 0, 1), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 1.3 }), Math.max(1, blocks.length * 2));
    let wi = 0;
    blocks.forEach((b, i) => { if (i % 2) { o.position.set(b.x, b.y, b.z + b.w / 2 + 0.006); o.rotation.set(0, 0, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix); o.position.set(b.x + b.w / 2 + 0.006, b.y, b.z); o.rotation.set(0, Math.PI / 2, 0); o.updateMatrix(); winM.setMatrixAt(wi++, o.matrix); } });
    o.rotation.set(0, 0, 0);
    winM.count = wi; group.add(winM);
    const lampM = new THREE.InstancedMesh(box(0.26, 0.26, 0.26, 0.04, 1), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 2.6 }), Math.max(1, lamps.length));
    lamps.forEach((l, i) => { o.position.set(l.x, l.y, l.z); o.updateMatrix(); lampM.setMatrixAt(i, o.matrix); });
    lampM.count = lamps.length; group.add(lampM);
    const rubM = new THREE.InstancedMesh(box(0.24, 0.2, 0.24, 0.03, 1), mat(tierColor.defaulted), Math.max(1, rubble.length));
    rubble.forEach((b, i) => { o.position.set(b.x, 0.66 + (b.k === 0 ? 0.18 : 0), b.z); o.rotation.set(b.k * 0.7, b.k * 1.3, b.k * 0.4); o.updateMatrix(); rubM.setMatrixAt(i, o.matrix); });
    o.rotation.set(0, 0, 0);
    rubM.count = rubble.length; rubM.castShadow = true; group.add(rubM);

    // backer → agent paths (thin glowing lines on the ground)
    const pts = [];
    for (const a of agents) if (a.sponsor >= 0 && pos.has(a.id) && (pos.has(a.sponsor) || a.sponsor === treasuryId)) {
      const s = a.sponsor === treasuryId ? { x: 0, z: 0 } : pos.get(a.sponsor), t = pos.get(a.id);
      pts.push(new THREE.Vector3(s.x, 0.56, s.z), new THREE.Vector3(t.x, 0.56, t.z));
    }
    if (pts.length) {
      const lg = new THREE.BufferGeometry().setFromPoints(pts);
      group.add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: P.accent, transparent: true, opacity: 0.22 })));
    }
    const cast = castle(P, { scale: 1 }); group.add(cast);
    group.userData.cast = cast;
    world.add(group);
    mira.group.position.set(2.5, 0.5, 4);
    mira.group.rotation.y = 0.6;
    built = { group, agents, owner, slabs, blockM, slabM, pos, maxR };
    frame(maxR);
    L.key.shadow.camera.left = -maxR - 4; L.key.shadow.camera.right = maxR + 4; L.key.shadow.camera.top = maxR + 4; L.key.shadow.camera.bottom = -maxR - 4; L.key.shadow.camera.far = 140; L.key.position.set(maxR, maxR * 2 + 10, maxR * 0.8); L.key.shadow.camera.updateProjectionMatrix();
  }

  function frame(R) {
    const d = Math.max(26, R * 3.1);
    cam.position.set(d * 0.72, d * 0.62, d * 0.72);
    controls.target.set(0, 1.4, 0);
    controls.maxDistance = Math.max(60, d * 2);
    controls.update();
  }

  // picking
  const ray = new THREE.Raycaster();
  const m2 = new THREE.Vector2();
  const hl = new THREE.Mesh(box(1.1, 1, 1.1, 0.04, 1), new THREE.MeshBasicMaterial({ color: P.accent, wireframe: true, transparent: true, opacity: 0.7 }));
  hl.visible = false; world.add(hl);
  let hoverIdx = -1;
  function pick(e) {
    if (!built) return -1;
    const rc = canvas.getBoundingClientRect();
    m2.set(((e.clientX - rc.left) / rc.width) * 2 - 1, -((e.clientY - rc.top) / rc.height) * 2 + 1);
    ray.setFromCamera(m2, cam);
    const hits = ray.intersectObjects([built.blockM, built.slabM], false);
    for (const h of hits) {
      if (h.object === built.blockM && h.instanceId != null) return built.owner[h.instanceId];
      if (h.object === built.slabM && h.instanceId != null) return built.slabs[h.instanceId]?.ai ?? -1;
    }
    return -1;
  }
  function highlight(ai, e) {
    hoverIdx = ai;
    if (ai < 0) { hl.visible = false; onHover?.(null); canvas.style.cursor = ""; return; }
    const a = built.agents[ai], p = built.pos.get(a.id);
    const n = a.defaulted ? 1 : a.isSponsor ? 6 : Math.max(1, Math.min(MAXB, a.repaidN || 0));
    hl.scale.set(1, n * H + 0.3, 1); hl.position.set(p.x, 0.5 + (n * H + 0.3) / 2, p.z); hl.visible = true;
    canvas.style.cursor = "pointer";
    onHover?.(a, e);
  }
  canvas.addEventListener("pointermove", (e) => { const ai = pick(e); if (ai !== hoverIdx) highlight(ai, e); else if (ai >= 0) onHover?.(built.agents[ai], e); }, { passive: true });
  canvas.addEventListener("pointerleave", () => highlight(-1));
  let down = null;
  canvas.addEventListener("pointerdown", (e) => (down = [e.clientX, e.clientY]));
  canvas.addEventListener("pointerup", (e) => { if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) { const ai = pick(e); if (ai >= 0) onPick?.(built.agents[ai]); } down = null; });

  function size() { const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return; r.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); }
  addEventListener("resize", size);
  let run = true, dead = false, last = performance.now(), t = 0;
  visibility(canvas, (v) => { if (dead) return; run = v; if (v) { last = performance.now(); loop(); } });
  size();
  function loop() {
    if (!run || dead) return;
    const now = performance.now(), dt = Math.min(0.05, (now - last) / 1000); last = now; t += dt;
    controls.update();
    clouds.forEach((c) => { c.position.x += c.userData.v * dt; if (c.position.x > 40) c.position.x = -40; });
    if (built?.group.userData.cast) built.group.userData.cast.userData.core.rotation.y = t;
    const v = new THREE.Vector3(); cam.getWorldPosition(v);
    mira.look(Math.sin(t * 0.3) * 0.6, 0.1);
    mira.update(t, dt);
    r.render(scene, cam);
    requestAnimationFrame(loop);
  }
  loop();
  return { destroy() { dead = true; run = false; removeEventListener("resize", size); r.dispose(); }, draw: () => { controls.update(); r.render(scene, cam); }, build, frame: () => built && frame(built.maxR), focus(id) { if (!built) return; const ai = built.agents.findIndex((a) => a.id === id); if (ai >= 0) { const p = built.pos.get(id); controls.autoRotate = false; controls.target.set(p.x, 1.5, p.z); highlight(ai); } } };
}
