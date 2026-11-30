// Block-city kit shared by the hero, the Agents city and MIRA: palette from CSS tokens, renderer + lights,
// floating island, towers (one block per repaid loan), the treasury castle, bridges, lanterns and clouds.
import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

export { THREE };
export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
export function palette() {
  const c = (n, f) => new THREE.Color(css(n) || f);
  return {
    bg: c("--bg", "#0a0c19"), ink: c("--ink", "#f4efe4"), accent: c("--accent", "#ffb54a"), accent2: c("--accent-2", "#ff7fa8"), accent3: c("--accent-3", "#8fa2ff"),
    stone: c("--stone", "#3b4166"), stone2: c("--stone-2", "#2b3052"), top: c("--stone-top", "#59608a"), sand: c("--sand", "#c9a671"), glass: c("--glass", "#0a0b14"),
    skyTop: c("--sky-top", "#070816"), skyMid: c("--sky-mid", "#141a3f"), skyLow: c("--sky-low", "#3a2550"),
    mira: c("--mira", "#ece7dc"), joint: c("--mira-joint", "#ff8a5c"), eye: c("--mira-eye", "#ffc066"),
    light: c("--bg", "#0a0c19").getHSL({}).l > 0.5, // paper / snow palettes
  };
}

const geoCache = new Map();
export function box(w, h, d, r = 0.06, seg = 2) {
  const k = [w, h, d, r, seg].join("|");
  if (!geoCache.has(k)) geoCache.set(k, r > 0 ? new RoundedBoxGeometry(w, h, d, seg, Math.min(r, w / 2, h / 2, d / 2)) : new THREE.BoxGeometry(w, h, d));
  return geoCache.get(k);
}
export const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.02, ...o });

export function renderer(canvas, { alpha = true, shadows = true } = {}) {
  const r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha, powerPreference: "high-performance" });
  r.setPixelRatio(Math.min(devicePixelRatio || 1, innerWidth < 760 ? 1.5 : 2));
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.toneMapping = THREE.ACESFilmicToneMapping;
  r.toneMappingExposure = 1.05;
  if (shadows) { r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap; }
  return r;
}

export function lights(scene, P, { size = 18 } = {}) {
  const hemi = new THREE.HemisphereLight(P.light ? 0xffffff : P.skyMid.clone().lerp(new THREE.Color(0xffffff), 0.55), P.light ? 0xc9cfdd : P.skyLow, P.light ? 1.25 : 0.9);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(P.light ? 0xfff4e6 : 0xd9dcff, P.light ? 2.2 : 1.55);
  key.position.set(10, 18, 8);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -size, right: size, top: size, bottom: -size, near: 1, far: 70 });
  key.shadow.bias = -0.0006; key.shadow.normalBias = 0.03;
  scene.add(key);
  const rim = new THREE.DirectionalLight(P.accent2, P.light ? 0.35 : 0.8);
  rim.position.set(-12, 6, -10);
  scene.add(rim);
  const warm = new THREE.PointLight(P.accent, P.light ? 6 : 22, 22, 1.6);
  warm.position.set(0, 4.5, 0);
  scene.add(warm);
  return { hemi, key, rim, warm };
}

// deterministic random
export function rng(seed = 1) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// Floating island built from instanced blocks. Returns { group, cells:[{x,z,y}] } (y = top surface height).
export function island(P, { radius = 7, seed = 7, unit = 1, colors = null, depth: depthK = 0.9, jitter = 1.6 } = {}) {
  const R = rng(seed);
  const group = new THREE.Group();
  const cells = [];
  const tops = [], sides = [], unders = [];
  for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
    const d = Math.hypot(x, z) + (R() - 0.5) * 1.1;
    if (d > radius) continue;
    const edge = radius - d;
    const lift = edge > 2.5 ? 0 : 0;
    cells.push({ x, z, y: lift, edge });
    tops.push([x, lift, z, R()]);
    const depth = Math.max(1, Math.round(1 + edge * depthK + R() * jitter));
    for (let k = 1; k <= depth; k++) (k <= 1 ? sides : unders).push([x, lift - k, z, R(), k / depth]);
  }
  const g = box(unit * 0.985, unit * 0.985, unit * 0.985, 0.05, 1);
  const mk = (arr, colorFn, m) => {
    const im = new THREE.InstancedMesh(g, m, arr.length);
    const o = new THREE.Object3D();
    arr.forEach((a, i) => { o.position.set(a[0] * unit, a[1] * unit, a[2] * unit); o.updateMatrix(); im.setMatrixAt(i, o.matrix); im.setColorAt(i, colorFn(a)); });
    im.castShadow = true; im.receiveShadow = true;
    group.add(im);
    return im;
  };
  if (colors) { // custom ground (e.g. grass + soil): colors.top/side/under(a) → THREE.Color
    mk(tops, colors.top, mat(0xffffff, { roughness: 0.9 }));
    mk(sides, colors.side, mat(0xffffff, { roughness: 0.92 }));
    mk(unders, colors.under, mat(0xffffff, { roughness: 0.95 }));
    return { group, cells };
  }
  const top = P.top.clone(), stone = P.stone.clone(), deep = P.stone2.clone();
  mk(tops, (a) => top.clone().offsetHSL(0, 0, (a[3] - 0.5) * 0.06), mat(0xffffff, { roughness: 0.86 }));
  mk(sides, (a) => stone.clone().offsetHSL(0, 0, (a[3] - 0.5) * 0.05), mat(0xffffff, { roughness: 0.9 }));
  mk(unders, (a) => deep.clone().lerp(P.skyLow, a[4] * 0.35).offsetHSL(0, 0, (a[3] - 0.5) * 0.05), mat(0xffffff, { roughness: 0.95 }));
  return { group, cells };
}

// Tower: one block per repaid loan (capped), glowing windows, lantern on top when a loan is open, rubble if defaulted.
export function tower(P, { blocks = 1, color, lit = false, ruined = false, width = 0.78, seed = 1, max = 30, slab: slabColor = null } = {}) {
  const R = rng(seed);
  const g = new THREE.Group();
  const n = ruined ? Math.max(1, Math.min(2, blocks)) : Math.max(0, Math.min(max, blocks));
  const base = color ? new THREE.Color(color) : P.mira.clone();
  const body = mat(ruined ? P.stone2.clone().lerp(new THREE.Color(0x222222), 0.4) : base, { roughness: 0.7 });
  const winMat = new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: ruined ? 0 : 1.4, roughness: 0.4 });
  const h = 0.5;
  // plot slab
  const slab = new THREE.Mesh(box(0.96, 0.08, 0.96, 0.02, 1), mat(slabColor || P.stone2.clone().lerp(P.top, 0.4)));
  slab.position.y = 0.54; slab.receiveShadow = true; g.add(slab);
  for (let i = 0; i < n; i++) {
    const w = width * (1 - i * 0.004);
    const b = new THREE.Mesh(box(w, h * 0.96, w, 0.05, 1), body);
    b.position.set(ruined ? (R() - 0.5) * 0.25 : 0, 0.58 + h / 2 + i * h, ruined ? (R() - 0.5) * 0.25 : 0);
    if (ruined) b.rotation.set((R() - 0.5) * 0.5, R() * 0.6, (R() - 0.5) * 0.5);
    b.castShadow = true; b.receiveShadow = true;
    g.add(b);
    if (!ruined && i % 2 === 1) {
      const win = new THREE.Mesh(box(0.14, 0.16, 0.02, 0, 1), winMat);
      win.position.set(0, b.position.y, w / 2 + 0.006);
      g.add(win);
      const win2 = win.clone(); win2.rotation.y = Math.PI / 2; win2.position.set(w / 2 + 0.006, b.position.y, 0); g.add(win2);
    }
  }
  if (ruined) {
    for (let k = 0; k < 4; k++) {
      const c = new THREE.Mesh(box(0.22, 0.22, 0.22, 0.03, 1), body);
      c.position.set((R() - 0.5) * 0.8, 0.68, (R() - 0.5) * 0.8);
      c.rotation.set(R(), R(), R());
      c.castShadow = true; g.add(c);
    }
  }
  const topY = 0.58 + n * h;
  if (lit && !ruined) {
    const lamp = new THREE.Mesh(box(0.26, 0.26, 0.26, 0.04, 1), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 2.4 }));
    lamp.position.y = topY + 0.2; g.add(lamp);
    g.userData.lamp = lamp;
  } else if (!ruined && n > 0) {
    const cap = new THREE.Mesh(box(width * 0.7, 0.12, width * 0.7, 0.03, 1), mat(P.accent2.clone().lerp(base, 0.4)));
    cap.position.y = topY + 0.06; cap.castShadow = true; g.add(cap);
  }
  g.userData.topY = topY;
  return g;
}

// The treasury castle at the heart of every city.
export function castle(P, { scale = 1, base = null } = {}) {
  const g = new THREE.Group();
  const wall = mat(P.mira.clone().lerp(P.top, 0.25), { roughness: 0.72 });
  const trim = mat(P.accent.clone().lerp(P.mira, 0.25), { roughness: 0.5, metalness: 0.2 });
  const add = (geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; g.add(o); return o; };
  add(box(3.2, 0.3, 3.2, 0.05), mat(base || P.stone2.clone().lerp(P.top, 0.5)), 0, 0.65, 0);
  add(box(2.6, 1.2, 2.6, 0.06), wall, 0, 1.4, 0);
  for (let i = -1; i <= 1; i += 2) for (let j = -1; j <= 1; j += 2) {
    add(box(0.7, 2.2, 0.7, 0.06), wall, i * 1.25, 1.9, j * 1.25);
    for (let a = 0; a < 4; a++) add(box(0.18, 0.2, 0.18, 0.03), wall, i * 1.25 + (a % 2 ? 0.2 : -0.2), 3.1, j * 1.25 + (a < 2 ? 0.2 : -0.2));
  }
  for (let k = -2; k <= 2; k++) { add(box(0.2, 0.22, 0.2, 0.03), wall, k * 0.45, 2.12, 1.3); add(box(0.2, 0.22, 0.2, 0.03), wall, k * 0.45, 2.12, -1.3); add(box(0.2, 0.22, 0.2, 0.03), wall, 1.3, 2.12, k * 0.45); add(box(0.2, 0.22, 0.2, 0.03), wall, -1.3, 2.12, k * 0.45); }
  add(box(1.3, 2.4, 1.3, 0.06), wall, 0, 3.0, 0);
  add(box(1.5, 0.16, 1.5, 0.04), trim, 0, 4.25, 0);
  add(box(0.9, 0.7, 0.9, 0.06), wall, 0, 4.7, 0);
  const core = add(box(0.42, 0.42, 0.42, 0.06), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 2.6 }), 0, 5.35, 0);
  core.castShadow = false;
  const gate = new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 1.6 });
  add(box(0.6, 0.8, 0.04, 0.02), gate, 0, 1.2, 1.31);
  for (const [x, y, z, ry] of [[0, 3.2, 0.66, 0], [0.66, 3.2, 0, Math.PI / 2], [-0.66, 3.2, 0, Math.PI / 2], [0, 3.2, -0.66, 0]]) { const w = add(box(0.2, 0.34, 0.03, 0.01), gate, x, y, z); w.rotation.y = ry; }
  // banner
  add(box(0.05, 1.1, 0.05, 0.01), trim, 0.35, 5.6, 0.35);
  const flag = add(box(0.5, 0.32, 0.03, 0.01), mat(P.accent2, { emissive: P.accent2, emissiveIntensity: 0.3 }), 0.62, 5.95, 0.35);
  g.userData = { core, flag };
  g.scale.setScalar(scale);
  return g;
}

export function bridge(P, a, b, y = 0.62) {
  const g = new THREE.Group();
  const d = new THREE.Vector3(b.x - a.x, 0, b.z - a.z);
  const len = d.length();
  const n = Math.max(1, Math.round(len / 0.36));
  const plank = mat(P.sand, { roughness: 0.85 });
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = new THREE.Mesh(box(0.3, 0.07, 0.5, 0.02, 1), plank);
    p.position.set(a.x + d.x * t, y + Math.sin(t * Math.PI) * 0.18, a.z + d.z * t);
    p.rotation.y = Math.atan2(d.x, d.z) + Math.PI / 2;
    p.castShadow = true; p.receiveShadow = true;
    g.add(p);
  }
  return g;
}

export function lantern(P, intensity = 2.2) {
  const g = new THREE.Group();
  const post = new THREE.Mesh(box(0.08, 0.5, 0.08, 0.01, 1), mat(P.stone2));
  post.position.y = 0.8; g.add(post);
  const l = new THREE.Mesh(box(0.2, 0.22, 0.2, 0.03, 1), new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: intensity }));
  l.position.y = 1.14; g.add(l);
  g.userData.l = l;
  return g;
}

export function cloud(P, seed = 3) {
  const R = rng(seed);
  const g = new THREE.Group();
  const m = new THREE.MeshStandardMaterial({ color: P.light ? 0xffffff : P.skyMid.clone().lerp(new THREE.Color(0xffffff), 0.35), roughness: 1, transparent: true, opacity: P.light ? 0.95 : 0.55 });
  const n = 5 + Math.floor(R() * 5);
  for (let i = 0; i < n; i++) {
    const s = 0.6 + R() * 0.9;
    const c = new THREE.Mesh(box(s * 1.4, s * 0.7, s, 0.1, 1), m);
    c.position.set((R() - 0.5) * 3.4, (R() - 0.5) * 0.5, (R() - 0.5) * 1.4);
    g.add(c);
  }
  return g;
}

export function stars(P, n = 500, r = 60) {
  const R = rng(11);
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { const th = R() * Math.PI * 2, ph = R() * Math.PI * 0.5; pos.set([Math.cos(th) * Math.cos(ph) * r, Math.sin(ph) * r * 0.8 + 4, Math.sin(th) * Math.cos(ph) * r], i * 3); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({ color: P.ink, size: 0.16, sizeAttenuation: true, transparent: true, opacity: P.light ? 0 : 0.7 });
  return new THREE.Points(geo, m);
}

// pause rendering when the canvas is off screen or the tab is hidden
export function visibility(el, onChange) {
  let seen = true;
  const io = new IntersectionObserver(([e]) => { seen = e.isIntersecting; onChange(seen && !document.hidden); }, { threshold: 0.01 });
  io.observe(el);
  document.addEventListener("visibilitychange", () => onChange(seen && !document.hidden));
}
