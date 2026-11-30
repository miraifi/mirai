// Home hero: a floating island of grass and soil with a small block city. The treasury castle sits in the middle,
// towers stand around it, and a crew of MIRA robot cats builds them: each one walks to the block pile, picks up a
// block, walks to a tower and stacks it on top. One repaid loan, one block. This scene is an illustration; the live
// city is on /agents.
import { THREE, palette, renderer, lights, island, tower, castle, bridge, stars, rng, visibility, box, mat } from "./blocks.js";
import { createMira } from "./mira.js";

const C = (h) => new THREE.Color(h);
const EARTH = {
  grass: C("#67a84a"), grass2: C("#86c158"), grassDark: C("#4f8f3c"),
  soil: C("#8a5a36"), soil2: C("#7a4d2d"), deep: C("#5c3d27"), rock: C("#4b433d"),
  trunk: C("#6e4a2c"), leaf: C("#4c9a43"), leaf2: C("#66b452"),
  stone: C("#9b9187"), path: C("#b79a6c"), pallet: C("#a87b4f"),
};

export function mountHero(canvas, { mode = "full", t0 = 0, film = null } = {}) {
  // film (local video renders only): { dist, target:[x,y,z], camY, ang, spin } — camera placed relative to target
  const P = palette();
  const small = innerWidth < 760;
  const r = renderer(canvas, { shadows: !small });
  r.toneMappingExposure = 1.0;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(small ? 34 : 26, 1, 0.1, 200);

  // neutral daylight on the island so grass reads green and soil brown, even under the night sky
  const L = lights(scene, P, { size: 16 });
  L.hemi.color.set(P.light ? 0xffffff : 0xe4e9ff); L.hemi.groundColor.set(0x5b4636); L.hemi.intensity = P.light ? 1.25 : 1.05;
  L.key.color.set(0xfff1de); L.key.intensity = P.light ? 2.4 : 2.25;
  L.rim.intensity = P.light ? 0.15 : 0.3;
  L.warm.intensity = 0;
  if (!P.light) scene.fog = new THREE.Fog(P.skyMid, 60, 120);
  r.setClearColor(0x000000, 0); // transparent: the CSS sky behind the canvas shows through
  // block lights read as amber paint, not as glowing bulbs
  const calm = (o) => o.traverse((m) => { const ms = m.material; if (!ms) return; (Array.isArray(ms) ? ms : [ms]).forEach((x) => { if (x.emissiveIntensity > 0.25 && x.toneMapped !== false) x.emissiveIntensity = 0.25; }); });

  const world = new THREE.Group(); scene.add(world);
  const R = rng(5);
  // ground: grass on top, soil below, darker soil and rock towards the tip
  const isle = island(P, {
    radius: 7, seed: 9, depth: 0.5, jitter: 1.2, colors: {
      top: (a) => (a[3] < 0.18 ? EARTH.grassDark : EARTH.grass).clone().lerp(EARTH.grass2, a[3] * 0.55),
      side: (a) => EARTH.soil.clone().lerp(EARTH.soil2, a[3]),
      under: (a) => EARTH.soil2.clone().lerp(EARTH.deep, Math.min(1, a[4] * 1.4)).lerp(EARTH.rock, Math.max(0, a[4] - 0.55)).offsetHSL(0, 0, (a[3] - 0.5) * 0.04),
    },
  });
  world.add(isle.group);
  const TOP = 0.5; // walking surface
  const key = (x, z) => x + "," + z;
  const land = new Map(isle.cells.map((c) => [key(c.x, c.z), c]));
  const blocked = new Set();

  const cast = castle(P, { scale: 0.9, base: EARTH.stone }); world.add(cast);
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) blocked.add(key(x, z));

  // tower plots around the castle
  const plots = [];
  const ring = [[3.8, 0.4], [4.4, 1.25], [3.6, 2.2], [4.6, 3.0], [3.7, 3.9], [4.5, 4.75], [3.9, 5.6], [5.4, 0.85], [5.6, 2.6], [5.3, 4.3], [5.6, 5.9]];
  const colors = [P.mira, P.mira.clone().lerp(P.accent2, 0.35), P.mira.clone().lerp(P.accent3, 0.35), P.mira.clone().lerp(P.accent, 0.3)];
  ring.forEach(([rad, ang], i) => {
    const x = Math.round(Math.cos(ang) * rad), z = Math.round(Math.sin(ang) * rad);
    if (plots.some((p) => p.x === x && p.z === z) || Math.hypot(x, z) > 6.2) return;
    if (x > 2 && z > 3) return; // the front corner is the crew's yard
    const p = { x, z, h: 2 + Math.floor(R() * 4), max: 6 + Math.floor(R() * 4), color: colors[i % colors.length], seed: i + 1, bounce: 0, sink: 0 };
    build(p);
    plots.push(p);
    blocked.add(key(x, z));
  });
  function build(p) {
    if (p.g) { world.remove(p.g); p.g.traverse((o) => o.material?.dispose?.()); }
    p.g = tower(P, { blocks: p.h, color: p.color, seed: p.seed, slab: EARTH.stone });
    p.g.position.set(p.x, 0, p.z);
    calm(p.g);
    world.add(p.g);
  }
  // two wooden bridges from the castle
  plots.slice(0, 2).forEach((p) => {
    world.add(bridge(P, { x: p.x * 0.42, z: p.z * 0.42 }, { x: p.x * 0.82, z: p.z * 0.82 }));
    for (let t = 0.42; t <= 0.82; t += 0.05) blocked.add(key(Math.round(p.x * t), Math.round(p.z * t)));
  });

  // block piles: pallets stacked with blocks in the tower colours. Two of them on different sides of the island,
  // each with two pick-up spots on opposite sides, so the crew spreads out instead of crowding one pallet.
  const okCell = (x, z) => { const c = land.get(key(x, z)); return !!c && c.edge >= 0.9 && !blocked.has(key(x, z)); };
  const slotPair = (c) => [[[1, 0], [-1, 0]], [[0, 1], [0, -1]]].map((pr) => pr.map(([dx, dz]) => ({ x: c.x + dx, z: c.z + dz }))).find((pr) => pr.every((s) => okCell(s.x, s.z)));
  const piles = [];
  function makePile(c) {
    const g = new THREE.Group(); g.position.set(c.x, TOP, c.z); world.add(g);
    const pal = new THREE.Mesh(box(0.92, 0.08, 0.92, 0.02, 1), mat(EARTH.pallet, { roughness: 0.85 })); pal.position.y = 0.04; pal.castShadow = pal.receiveShadow = true; g.add(pal);
    const spots = [[-0.22, 0, -0.22], [0.22, 0, -0.22], [-0.22, 0, 0.22], [0.22, 0, 0.22], [-0.1, 1, 0.0], [0.24, 1, 0.12]];
    spots.forEach(([x, y, z], i) => { const b = new THREE.Mesh(box(0.4, 0.26, 0.4, 0.04, 1), mat(colors[(i + piles.length) % colors.length], { roughness: 0.7 })); b.position.set(x, 0.21 + y * 0.27, z); b.rotation.y = (i % 3) * 0.12; b.castShadow = b.receiveShadow = true; g.add(b); });
    const slots = slotPair(c) || DIRS4.map(([dx, dz]) => ({ x: c.x + dx, z: c.z + dz })).filter((s) => okCell(s.x, s.z)).slice(0, 2);
    blocked.add(key(c.x, c.z));
    piles.push({ x: c.x, z: c.z, slots });
  }
  const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const near = (x, z) => (a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z);
  const pileOk = (c) => c.edge > 1.6 && !blocked.has(key(c.x, c.z)) && !!slotPair(c);
  makePile([...land.values()].filter(pileOk).sort(near(3.4, 4.2))[0] || [...land.values()].filter((c) => c.edge > 1.6 && !blocked.has(key(c.x, c.z))).sort(near(3.4, 4.2))[0]);
  const second = [...land.values()].filter((c) => pileOk(c) && Math.hypot(c.x - piles[0].x, c.z - piles[0].z) >= 5).sort(near(-2.6, 4.2))[0];
  if (second) makePile(second);

  // a few blocky trees and rocks on free ground near the rim, away from the yard
  const free = (c) => !blocked.has(key(c.x, c.z));
  const far = (c, d) => plots.every((p) => Math.hypot(p.x - c.x, p.z - c.z) > d) && Math.hypot(c.x, c.z) > 2.6 && piles.every((q) => Math.hypot(c.x - q.x, c.z - q.z) > 3);
  const rimCells = [...land.values()].filter((c) => c.edge > 0.5 && c.edge < 2.2 && free(c) && far(c, 1.5)).sort((a, b) => Math.atan2(a.z, a.x) - Math.atan2(b.z, b.x));
  const treeAt = new Set();
  for (let i = 0; i < rimCells.length && treeAt.size < (small ? 5 : 7); i += Math.max(1, Math.floor(rimCells.length / 8))) {
    const c = rimCells[i];
    const t = new THREE.Group(); t.position.set(c.x, TOP, c.z);
    const s = 0.8 + ((c.x * 7 + c.z * 13) & 3) * 0.1;
    const trunk = new THREE.Mesh(box(0.2, 0.7, 0.2, 0.03, 1), mat(EARTH.trunk)); trunk.position.y = 0.35; t.add(trunk);
    const c1 = new THREE.Mesh(box(0.86, 0.5, 0.86, 0.06, 1), mat(EARTH.leaf)); c1.position.y = 0.92; t.add(c1);
    const c2 = new THREE.Mesh(box(0.56, 0.36, 0.56, 0.05, 1), mat(EARTH.leaf2)); c2.position.y = 1.32; t.add(c2);
    t.scale.setScalar(s); t.rotation.y = (c.x + c.z) * 0.4;
    t.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    world.add(t); blocked.add(key(c.x, c.z)); treeAt.add(key(c.x, c.z));
  }
  {
    const rocks = rimCells.filter((c) => !treeAt.has(key(c.x, c.z))).filter((_, i) => i % 9 === 4).slice(0, 4);
    rocks.forEach((c, i) => { const m = new THREE.Mesh(box(0.42, 0.26, 0.36, 0.06, 1), mat(EARTH.stone.clone().multiplyScalar(0.85))); m.position.set(c.x + 0.15, TOP + 0.13, c.z - 0.1); m.rotation.y = i; m.castShadow = m.receiveShadow = true; world.add(m); blocked.add(key(c.x, c.z)); });
  }
  // flowers and grass tufts (decoration only, they don't block)
  {
    const fl = [], tufts = [];
    for (const c of land.values()) {
      if (blocked.has(key(c.x, c.z)) || Math.hypot(c.x, c.z) < 2) continue;
      const h = (c.x * 92821 + c.z * 68917) >>> 0;
      if (h % 5 === 0) fl.push([c.x + ((h >> 3) % 7 - 3) * 0.1, c.z + ((h >> 6) % 7 - 3) * 0.1, h % 3]);
      if (h % 3 === 0) tufts.push([c.x + ((h >> 4) % 7 - 3) * 0.11, c.z + ((h >> 7) % 7 - 3) * 0.11]);
    }
    const o = new THREE.Object3D();
    const fcol = [C("#ff8fb1"), C("#ffd35c"), C("#f3efe6")];
    const fm = new THREE.InstancedMesh(box(0.1, 0.1, 0.1, 0.02, 1), mat(0xffffff, { roughness: 0.6 }), fl.length);
    fl.forEach(([x, z, k], i) => { o.position.set(x, TOP + 0.09, z); o.rotation.set(0, 0, 0); o.updateMatrix(); fm.setMatrixAt(i, o.matrix); fm.setColorAt(i, fcol[k]); });
    const sm = new THREE.InstancedMesh(box(0.035, 0.09, 0.035, 0, 1), mat(EARTH.leaf), fl.length);
    fl.forEach(([x, z], i) => { o.position.set(x, TOP + 0.03, z); o.updateMatrix(); sm.setMatrixAt(i, o.matrix); });
    const tm = new THREE.InstancedMesh(box(0.05, 0.13, 0.05, 0, 1), mat(EARTH.grass2), tufts.length * 3);
    tufts.forEach(([x, z], i) => { for (let k = 0; k < 3; k++) { o.position.set(x + (k - 1) * 0.07, TOP + 0.05 + (k === 1 ? 0.02 : 0), z + (k % 2) * 0.05); o.rotation.set(0, k, (k - 1) * 0.25); o.updateMatrix(); tm.setMatrixAt(i * 3 + k, o.matrix); } });
    world.add(fm, sm, tm);
  }
  // roots hanging under the rim
  {
    const rootMat = mat(EARTH.trunk.clone().multiplyScalar(0.8));
    const rim = [...land.values()].filter((c) => c.edge < 1.1);
    for (let i = 0; i < rim.length; i += 5) {
      const c = rim[i], len = 0.4 + ((c.x * 3 + c.z * 5) & 7) * 0.12;
      const m = new THREE.Mesh(box(0.06, len, 0.06, 0, 1), rootMat);
      const d = Math.hypot(c.x, c.z) || 1;
      m.position.set(c.x + (c.x / d) * 0.3, -1.5 - len / 2, c.z + (c.z / d) * 0.3);
      world.add(m);
    }
  }

  // walking grid: land cells away from the rim and off every obstacle
  const walkable = (x, z) => { const c = land.get(key(x, z)); return !!c && c.edge >= 0.9 && !blocked.has(key(x, z)); };
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  // one cat per cell: a cat holds the cell it stands on, and before every step it must also take the next one
  // (plus both corners on a diagonal), so two cats can never overlap or walk through each other
  const occ = new Map();
  const takenBy = (b, x, z) => { const o = occ.get(key(x, z)); return !!o && o !== b; };
  const canStep = (b, c, dx, dz) => !takenBy(b, c.x + dx, c.z + dz) && (!(dx && dz) || (!takenBy(b, c.x + dx, c.z) && !takenBy(b, c.x, c.z + dz)));
  // cheapest route (Dijkstra on the small grid). Cells next to a teammate cost extra, so cats keep their distance:
  // they pass each other with room to spare and pick the pallet / tower spot with the most space around it
  function path(b, goals) {
    const from = b.cell;
    const gset = new Set(goals.map((g) => key(g.x, g.z)));
    if (!gset.size) return null;
    const mates = crew.filter((o) => o !== b).map((o) => o.cell);
    const crowd = (x, z) => { let s = 0; for (const o of mates) { const d = Math.max(Math.abs(o.x - x), Math.abs(o.z - z)); if (d === 1) s += 2.5; else if (d === 2) s += 0.7; } return s; };
    const start = key(from.x, from.z), prev = new Map([[start, null]]), cost = new Map([[start, 0]]), open = [from], done = new Set();
    while (open.length) {
      let bi = 0; for (let i = 1; i < open.length; i++) if (cost.get(key(open[i].x, open[i].z)) < cost.get(key(open[bi].x, open[bi].z))) bi = i;
      const c = open.splice(bi, 1)[0], k = key(c.x, c.z);
      if (done.has(k)) continue; done.add(k);
      if (gset.has(k)) { const out = []; let cur = c; while (cur) { out.unshift(cur); cur = prev.get(key(cur.x, cur.z)); } return out; }
      for (const [dx, dz] of DIRS) {
        const n = { x: c.x + dx, z: c.z + dz }, nk = key(n.x, n.z);
        if (done.has(nk) || !walkable(n.x, n.z) || !canStep(b, c, dx, dz)) continue;
        if (dx && dz && (!walkable(c.x + dx, c.z) || !walkable(c.x, c.z + dz))) continue;
        const nc = cost.get(k) + (dx && dz ? 1.41 : 1) + crowd(n.x, n.z);
        if (nc < (cost.get(nk) ?? Infinity)) { cost.set(nk, nc); prev.set(nk, c); open.push(n); }
      }
    }
    return null;
  }
  const slotSet = new Set(piles.flatMap((p) => p.slots.map((s) => key(s.x, s.z))));
  const around = (x, z) => DIRS.map(([dx, dz]) => ({ x: x + dx, z: z + dz })).filter((n) => walkable(n.x, n.z) && !slotSet.has(key(n.x, n.z)));
  const reserved = new Set();

  // the crew
  const crewColors = [P.joint, P.accent2, P.accent3, P.accent, P.joint.clone().lerp(P.accent2, 0.5)];
  const blockMat = new Map();
  const matFor = (c) => { const k = c.getHex(); if (!blockMat.has(k)) blockMat.set(k, mat(c, { roughness: 0.7 })); return blockMat.get(k); };
  const crew = [];
  const N = small ? 4 : 5;
  // start spread over the whole island (farthest-point picks), never next to each other
  const roomy = [...land.values()].filter((c) => walkable(c.x, c.z) && c.edge >= 1.2 && !slotSet.has(key(c.x, c.z)));
  const startCells = [roomy.sort(near(2.5, 2.5))[0]];
  while (startCells.length < N) {
    let best = null, bd = -1;
    for (const c of roomy) { const d = Math.min(...startCells.map((s) => Math.hypot(s.x - c.x, s.z - c.z))); if (d > bd) { bd = d; best = c; } }
    startCells.push(best);
  }
  for (let i = 0; i < N; i++) {
    const m = createMira({ ...P, joint: crewColors[i % crewColors.length] }, { scale: small ? 0.62 : 0.6, glow: 0.12 });
    m.held.position.set(0, 0.2, 0.5);
    m.heldCube.scale.set(2, 1.25, 2);
    m.heldCube.castShadow = true;
    const sc = startCells[i];
    m.group.position.set(sc.x, TOP, sc.z);
    m.group.rotation.y = Math.atan2(-sc.x, -sc.z);
    world.add(m.group);
    const b = { m, state: "wait", timer: 0.4 + i * 1.1, route: null, step: 0, spot: null, target: null, yaw: m.group.rotation.y, cell: { x: sc.x, z: sc.z }, moving: false, stuck: 0 };
    occ.set(key(sc.x, sc.z), b);
    crew.push(b);
  }
  function release(b) { if (b.spot) reserved.delete(key(b.spot.x, b.spot.z)); b.spot = null; }
  // walk to the nearest free goal; no free goal (or no way through) → stay put and try again later
  function go(b, goals, next) {
    release(b);
    const open = goals.filter((g) => !reserved.has(key(g.x, g.z)) && !takenBy(b, g.x, g.z));
    const route = open.length ? path(b, open) : null;
    if (!route) return false;
    b.spot = route[route.length - 1]; reserved.add(key(b.spot.x, b.spot.z));
    b.goals = open; b.route = route; b.step = 1; b.state = "walk"; b.next = next; b.stuck = 0;
    return true;
  }
  // a tower with a free spot, as far as possible from where the rest of the crew is working
  function pickTarget(b) {
    const open = plots.filter((p) => !p.busy && !p.sink && p.h < p.max && around(p.x, p.z).some((c) => !reserved.has(key(c.x, c.z)) && !takenBy(b, c.x, c.z)));
    if (!open.length) return null;
    const others = crew.filter((o) => o !== b).map((o) => (o.target ? { x: o.target.x, z: o.target.z } : o.cell));
    const room = (p) => (others.length ? Math.min(...others.map((o) => Math.hypot(o.x - p.x, o.z - p.z))) : 9);
    const ranked = open.map((p) => ({ p, s: room(p) + Math.random() * 0.8 })).sort((a, c) => c.s - a.s);
    return ranked[0].p;
  }
  // a cat that cannot get through gives the job back (and puts its block down) instead of shoving
  function giveUp(b) {
    release(b);
    if (b.next === "throw" && b.target) { b.target.busy = false; b.target = null; b.m.hold(false); }
    b.route = null; b.state = "wait"; b.timer = 0.4 + Math.random() * 0.8;
  }
  // keep a few towers unfinished forever: when the crew runs short of work, one finished tower is rebuilt from the base
  function renew() {
    const open = plots.filter((p) => !p.busy && !p.sink && p.h < p.max).length;
    if (open >= N) return;
    const done = plots.filter((p) => !p.busy && !p.sink && p.h >= p.max);
    if (done.length) { const p = done[Math.floor(Math.random() * done.length)]; p.sink = 1; }
  }
  const flying = [];
  const tmp = new THREE.Vector3();
  function throwBlock(b) {
    const p = b.target;
    b.m.heldCube.getWorldPosition(tmp); world.worldToLocal(tmp);
    const mesh = new THREE.Mesh(box(0.75, 0.46, 0.75, 0.05, 1), matFor(p.color));
    mesh.castShadow = true;
    mesh.position.copy(tmp);
    mesh.scale.setScalar(0.36);
    mesh.rotation.y = b.m.group.rotation.y;
    world.add(mesh);
    const to = new THREE.Vector3(p.x, p.g.userData.topY + 0.24, p.z);
    flying.push({ mesh, from: tmp.clone(), to, t: 0, d: 0.55 + p.h * 0.05, p, b, ry: mesh.rotation.y });
    b.m.hold(false); b.m.toss();
  }

  // stars
  const st = stars(P); scene.add(st);
  calm(world);

  const target = film?.target ? new THREE.Vector3(...film.target) : small ? new THREE.Vector3(0.6, 1.2, 0.8) : new THREE.Vector3(0.6, 1.0, 0.6);
  const ptr = new THREE.Vector2();
  let dist = small ? 21.5 : 32;
  function size() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    r.setSize(w, h, false);
    cam.aspect = w / h;
    // frame the island on the right on wide screens, high enough that its tip clears the hero's bottom edge
    const wide = w / h > 1.25 && mode === "full" && getComputedStyle(canvas).position === "absolute"; // stacked on phones: centre it
    cam.setViewOffset(w, h, wide ? -w * 0.23 : 0, wide ? h * 0.07 : -h * 0.04, w, h);
    cam.updateProjectionMatrix();
    // the island turns, so its widest angle must fit: between the end of the hero text and the right edge, with room
    // to spare. Its half-width on screen is about FIT * height / distance (measured over a full turn), so solve for distance.
    if (wide) {
      const cr = canvas.getBoundingClientRect(), copy = document.querySelector(".hero-copy");
      const textR = copy ? copy.getBoundingClientRect().right - cr.left : w * 0.45;
      const half = Math.min(w * 0.22, w * 0.73 - textR - w * 0.025);
      dist = Math.min(52, Math.max(30.5, (16.4 * h) / Math.max(140, half)));
    } else dist = small ? 21.5 : 32;
    if (film?.dist) dist = film.dist;
    if (film?.shift) { cam.setViewOffset(w, h, -w * film.shift, 0, w, h); cam.updateProjectionMatrix(); }
  }
  const onMove = (e) => { ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1); };
  addEventListener("resize", size);
  addEventListener("pointermove", onMove, { passive: true });

  const SPEED = 1.35;
  const SPIN = (Math.PI * 2) / 75;
  // entrance: on first load the island grows from small with a soft overshoot, rising and turning into place.
  // Not replayed when the scene is rebuilt for a theme switch (t0 > 0), skipped for reduced motion.
  const INTRO = t0 === 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches ? 1.7 : 0;
  const outBack = (x) => { const c1 = 1.15, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };
  const outCubic = (x) => 1 - Math.pow(1 - x, 3);
  const slots = piles.flatMap((p) => p.slots.map((s) => ({ x: s.x, z: s.z, pile: p })));
  const pileOf = (spot) => slots.find((s) => s.x === spot.x && s.z === spot.z)?.pile || piles[0];
  function tickCrew(b, dt, t) {
    const m = b.m, g = m.group;
    if (b.state === "wait") {
      m.walk(0);
      // both pick-up spots of both piles taken → stay where you are, no queueing at the pallet
      if ((b.timer -= dt) <= 0) { if (go(b, slots, "pick")) b.pile = pileOf(b.spot); else b.timer = 0.6 + Math.random() * 0.6; }
    } else if (b.state === "walk") {
      const n = b.route[b.step];
      if (!n) { b.state = b.next; b.timer = b.next === "pick" ? 0.5 : 0.25; m.walk(0); }
      else {
        if (!b.moving) {
          if (canStep(b, b.cell, n.x - b.cell.x, n.z - b.cell.z)) { occ.set(key(n.x, n.z), b); b.moving = true; b.stuck = 0; }
          else {
            // a teammate is in the way: stop, then look for a way around; give the job back if there is none
            m.walk(0); b.stuck += dt;
            if (b.stuck > 0.45 && Math.random() < dt * 5) {
              const mine = (q) => b.spot && q.x === b.spot.x && q.z === b.spot.z;
              const goals = (b.goals || []).filter((q) => !takenBy(b, q.x, q.z) && (mine(q) || !reserved.has(key(q.x, q.z))));
              const route = goals.length ? path(b, goals) : null;
              if (route) { release(b); b.spot = route[route.length - 1]; reserved.add(key(b.spot.x, b.spot.z)); b.route = route; b.step = 1; if (b.next === "pick") b.pile = pileOf(b.spot); }
            }
            if (b.stuck > 3) giveUp(b);
          }
        }
        if (b.moving) {
          const dx = n.x - g.position.x, dz = n.z - g.position.z, d = Math.hypot(dx, dz);
          if (d < 0.04) {
            g.position.x = n.x; g.position.z = n.z;
            if (occ.get(key(b.cell.x, b.cell.z)) === b) occ.delete(key(b.cell.x, b.cell.z));
            b.cell = { x: n.x, z: n.z }; b.moving = false; b.step++;
          } else {
            const s = Math.min(d, SPEED * dt);
            g.position.x += (dx / d) * s; g.position.z += (dz / d) * s;
            b.yaw = turn(b.yaw, Math.atan2(dx, dz), dt * 10);
            m.walk(1);
          }
        }
      }
    } else if (b.state === "pick") {
      m.walk(0);
      b.yaw = turn(b.yaw, Math.atan2(b.pile.x - g.position.x, b.pile.z - g.position.z), dt * 10);
      m.bend(1);
      if ((b.timer -= dt) <= 0) {
        m.bend(0);
        const p = pickTarget(b);
        if (!p) { renew(); b.timer = 0.6; return; }
        p.busy = true; b.target = p;
        m.heldCube.material = matFor(p.color);
        m.hold(true, false);
        if (!go(b, around(p.x, p.z), "throw")) { p.busy = false; b.target = null; m.hold(false); b.state = "wait"; b.timer = 0.5; }
      }
    } else if (b.state === "throw") {
      m.walk(0);
      const p = b.target;
      const want = Math.atan2(p.x - g.position.x, p.z - g.position.z);
      b.yaw = turn(b.yaw, want, dt * 10);
      if ((b.timer -= dt) <= 0 && Math.abs(angDiff(b.yaw, want)) < 0.15) { throwBlock(b); b.state = "watch"; b.timer = 9; }
    } else if (b.state === "watch") {
      m.walk(0);
      if ((b.timer -= dt) <= 0) { b.state = "wait"; b.timer = 0.2; }
    } else if (b.state === "cheer") {
      m.walk(0);
      if ((b.timer -= dt) <= 0) { b.state = "wait"; b.timer = 0.1 + Math.random() * 0.4; renew(); }
    }
    g.rotation.y = b.yaw;
    m.look(0, b.state === "watch" ? 0.6 : 0);
    m.update(t, dt);
  }
  const angDiff = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
  const turn = (a, b, k) => a + angDiff(a, b) * Math.min(1, k);

  let run = true, dead = false, last = performance.now(), t = t0;
  visibility(canvas, (v) => { if (dead) return; run = v; if (v) { last = performance.now(); loop(); } });
  size();
  function loop() {
    if (!run || dead) return;
    const now = performance.now();
    const dt = Math.min(0.05, (now - last) / 1000); last = now; t += dt;
    const ang = (film?.ang ?? 0.78) + ptr.x * 0.05; // the camera holds still; the island turns under it (below)
    // dist: set in size() so the island fits at every angle of its turn
    if (film) cam.position.set(target.x + Math.sin(ang) * dist, target.y + (film.camY ?? 13.5), target.z + Math.cos(ang) * dist);
    else cam.position.set(Math.sin(ang) * dist, 13.5 + ptr.y * 0.8, Math.cos(ang) * dist);
    cam.lookAt(target);
    const k = INTRO ? Math.min(1, t / INTRO) : 1, grow = k < 1 ? outBack(k) : 1, ease = k < 1 ? outCubic(k) : 1;
    world.scale.setScalar(0.06 + 0.94 * grow);
    world.position.y = Math.sin(t * 0.6) * 0.12 - (1 - ease) * 2.2;
    world.rotation.y = t * SPIN * (film?.spin ?? 1) - (1 - ease) * 1.1; // one slow turn every ~75 s, crew and all
    cast.userData.core.rotation.y = t * 0.9;
    cast.userData.flag.rotation.y = Math.sin(t * 2) * 0.15;
    st.rotation.y = t * 0.004;
    crew.forEach((b) => tickCrew(b, dt, t));
    // blocks in the air: a short arc from the cat's paws onto the top of the tower
    for (let i = flying.length - 1; i >= 0; i--) {
      const f = flying[i];
      f.t += dt / f.d;
      const s = Math.min(1, f.t), up = 1 - Math.pow(1 - s, 2);
      f.mesh.position.set(THREE.MathUtils.lerp(f.from.x, f.to.x, s), THREE.MathUtils.lerp(f.from.y, f.to.y, up) + Math.sin(s * Math.PI) * 0.7, THREE.MathUtils.lerp(f.from.z, f.to.z, s));
      f.mesh.scale.setScalar(THREE.MathUtils.lerp(0.36, 1, Math.min(1, s * 1.3)));
      f.mesh.rotation.y = f.ry + angDiff(f.ry, 0) * s;
      if (s >= 1) {
        world.remove(f.mesh); flying.splice(i, 1);
        f.p.h++; f.p.busy = false; build(f.p); f.p.bounce = 1;
        const b = f.b; b.m.mood("happy", 1.3); b.m.hop(); b.state = "cheer"; b.timer = 0.75;
      }
    }
    plots.forEach((p) => {
      if (p.bounce > 0) { p.bounce = Math.max(0, p.bounce - dt * 4); p.g.scale.set(1 + p.bounce * 0.04, 1 - p.bounce * 0.05, 1 + p.bounce * 0.04); }
      if (p.sink > 0) {
        p.sink += dt;
        const k = p.sink - 1; // 0..0.8 shrink, then rebuild from one block and grow back
        if (k < 0.8) p.g.scale.y = Math.max(0.05, 1 - k / 0.8);
        else if (!p.reset) { p.reset = true; p.h = 1; p.max = 6 + Math.floor(Math.random() * 4); build(p); p.g.scale.y = 0.05; }
        else { p.g.scale.y = Math.min(1, p.g.scale.y + dt * 3); if (p.g.scale.y >= 1) { p.sink = 0; p.reset = false; } }
      }
    });
    r.render(scene, cam);
    requestAnimationFrame(loop);
  }
  loop();
  function destroy() { dead = true; run = false; removeEventListener("resize", size); removeEventListener("pointermove", onMove); r.dispose(); }
  return { scene, crew, destroy, time: () => t };
}
