// MIRA — MIRAI's robot cat, built from real cubes so she lives naturally in the block city.
// Ceramic block body, stepped pixel ears, a glass face screen with pixel eyes + whiskers, a cube tail and a glowing
// core block in her chest. createMira(P) → { group, update(t, dt), look(x, y), mood(name), hold(bool) }.
import { THREE, box, mat } from "./blocks.js";

function faceTexture(P) {
  const W = 96, H = 60;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d");
  const tex = new THREE.CanvasTexture(cv);
  tex.magFilter = THREE.NearestFilter; tex.minFilter = THREE.NearestFilter; tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = false;
  const eye = "#" + P.eye.getHexString();
  const dim = "#" + P.eye.clone().multiplyScalar(0.35).getHexString();
  const px = (x, y, w = 1, h = 1, c = eye) => { ctx.fillStyle = c; ctx.fillRect(x * 3, y * 3, w * 3, h * 3); };
  function draw(mood, open, gx = 0, gy = 0) {
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    // faint scanlines
    ctx.fillStyle = "rgba(255,255,255,0.025)";
    for (let y = 0; y < H; y += 3) ctx.fillRect(0, y, W, 1);
    const ox = Math.round(gx), oy = Math.round(gy);
    const eyes = [[7, 6], [21, 6]];
    for (const [ex0, ey0] of eyes) {
      const ex = ex0 + ox, ey = ey0 + oy;
      if (mood === "happy") { px(ex, ey + 3, 1, 1); px(ex + 1, ey + 2, 1, 1); px(ex + 2, ey + 1, 2, 1); px(ex + 4, ey + 2, 1, 1); px(ex + 5, ey + 3, 1, 1); }
      else if (open < 0.25) { px(ex, ey + 3, 6, 1); }
      else {
        const h = Math.max(1, Math.round(7 * open)), y0 = ey + ((7 - h) / 2 + 0.5 | 0);
        px(ex + 1, y0, 4, h); px(ex, y0 + (h > 2 ? 1 : 0), 6, Math.max(1, h - (h > 2 ? 2 : 0)));
        if (h > 3) px(ex + 1, y0 + 1, 2, 2, "#fff");
      }
    }
    // ω mouth
    const mx = 14 + ox, my = 14 + oy;
    px(mx, my, 1, 1); px(mx + 1, my + 1, 1, 1); px(mx + 2, my, 1, 1); px(mx + 3, my + 1, 1, 1); px(mx + 4, my, 1, 1);
    // whiskers
    for (const s of [-1, 1]) {
      const bx = s < 0 ? 1 : 26;
      px(bx, 12, 4, 1, dim); px(bx, 15, 4, 1, dim);
    }
    // cheeks
    px(4 + ox, 13 + oy, 2, 1, "#" + P.joint.getHexString()); px(26 + ox, 13 + oy, 2, 1, "#" + P.joint.getHexString());
    tex.needsUpdate = true;
  }
  return { tex, draw };
}

export function createMira(P, { scale = 1, glow: glowK = 1 } = {}) {
  const root = new THREE.Group();
  const rig = new THREE.Group(); root.add(rig);
  const shell = new THREE.MeshPhysicalMaterial({ color: P.mira, roughness: 0.32, metalness: 0.04, clearcoat: 0.7, clearcoatRoughness: 0.25 });
  const shell2 = new THREE.MeshPhysicalMaterial({ color: P.mira.clone().multiplyScalar(0.86), roughness: 0.42, clearcoat: 0.4 });
  const joint = mat(P.joint, { roughness: 0.45, metalness: 0.1 });
  const dark = mat(new THREE.Color(0x14151c), { roughness: 0.6, metalness: 0.2 });
  const glass = new THREE.MeshPhysicalMaterial({ color: 0x050608, roughness: 0.08, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0.05 });
  const glow = new THREE.MeshStandardMaterial({ color: P.accent, emissive: P.accent, emissiveIntensity: 2.2 * glowK, roughness: 0.3 });
  const add = (parent, geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; parent.add(o); return o; };

  // legs + paws
  const legs = [];
  for (const s of [-1, 1]) {
    const leg = new THREE.Group(); leg.position.set(s * 0.17, 0.34, 0); rig.add(leg);
    add(leg, box(0.2, 0.26, 0.22, 0.05), shell2, 0, -0.13, 0);
    add(leg, box(0.215, 0.05, 0.235, 0.02), joint, 0, -0.03, 0);
    add(leg, box(0.25, 0.12, 0.31, 0.05), shell, 0, -0.28, 0.035);
    add(leg, box(0.17, 0.02, 0.06, 0.01), dark, 0, -0.33, 0.19);
    legs.push(leg);
  }
  // body
  const body = new THREE.Group(); body.position.y = 0.34; rig.add(body);
  add(body, box(0.62, 0.58, 0.46, 0.08), shell, 0, 0.3, 0);
  add(body, box(0.64, 0.06, 0.48, 0.02), joint, 0, 0.06, 0); // belt
  add(body, box(0.3, 0.3, 0.04, 0.03), dark, 0, 0.32, 0.225); // core socket
  const core = add(body, box(0.18, 0.18, 0.06, 0.03), glow, 0, 0.32, 0.245);
  for (const s of [-1, 1]) add(body, box(0.04, 0.2, 0.02, 0.01), joint, s * 0.21, 0.32, 0.232); // seam lights
  add(body, box(0.4, 0.16, 0.02, 0.02), shell2, 0, 0.5, -0.232); // back plate
  for (let i = 0; i < 3; i++) add(body, box(0.26, 0.018, 0.012, 0.004), dark, 0, 0.46 + i * 0.04, -0.243);

  // arms (shoulder pivots)
  const arms = [];
  for (const s of [-1, 1]) {
    const sh = new THREE.Group(); sh.position.set(s * 0.37, 0.53, 0); body.add(sh);
    add(sh, box(0.14, 0.14, 0.14, 0.04), joint, 0, 0, 0);
    const up = new THREE.Group(); sh.add(up);
    add(up, box(0.15, 0.24, 0.16, 0.04), shell, 0, -0.17, 0);
    const fore = new THREE.Group(); fore.position.y = -0.3; up.add(fore);
    add(fore, box(0.155, 0.05, 0.165, 0.015), joint, 0, 0.0, 0);
    add(fore, box(0.19, 0.17, 0.2, 0.05), shell, 0, -0.1, 0.01);
    add(fore, box(0.12, 0.03, 0.02, 0.01), dark, 0, -0.16, 0.115);
    arms.push({ sh, up, fore });
  }
  // the block she holds (a repaid loan)
  const held = new THREE.Group(); held.position.set(0, 0.24, 0.36); body.add(held);
  const heldCube = add(held, box(0.24, 0.24, 0.24, 0.04), glow, 0, 0, 0);
  heldCube.castShadow = false;
  held.visible = false;

  // neck + collar with a square tag
  add(body, box(0.24, 0.08, 0.24, 0.03), dark, 0, 0.62, 0);
  add(body, box(0.46, 0.05, 0.34, 0.02), joint, 0, 0.6, 0);
  add(body, box(0.09, 0.09, 0.03, 0.015), glow, 0, 0.55, 0.18);

  // head
  const head = new THREE.Group(); head.position.set(0, 0.66, 0); body.add(head);
  add(head, box(1.0, 0.76, 0.82, 0.12, 3), shell, 0, 0.4, 0);
  add(head, box(0.86, 0.56, 0.05, 0.06), dark, 0, 0.38, 0.4); // bezel
  const { tex, draw } = faceTexture(P);
  const screenMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: tex, emissiveIntensity: 1.25, roughness: 0.2, toneMapped: false });
  const screen = add(head, new THREE.PlaneGeometry(0.78, 0.49), screenMat, 0, 0.38, 0.428);
  screen.castShadow = false;
  const visor = add(head, new THREE.PlaneGeometry(0.8, 0.5), glass, 0, 0.38, 0.431);
  visor.material = glass.clone(); visor.material.transparent = true; visor.material.opacity = 0.18; visor.castShadow = false;
  // side ear-pods + brow ridge
  for (const s of [-1, 1]) {
    add(head, box(0.06, 0.26, 0.26, 0.03), joint, s * 0.51, 0.38, 0.02);
    add(head, box(0.02, 0.1, 0.1, 0.01), glow, s * 0.545, 0.38, 0.02);
  }
  add(head, box(0.5, 0.05, 0.06, 0.02), shell2, 0, 0.74, 0.39);
  // stepped pixel ears: wide base, tip leaning out, warm inner panels
  const ears = [];
  for (const s of [-1, 1]) {
    const ear = new THREE.Group(); ear.position.set(s * 0.33, 0.755, -0.03); head.add(ear);
    add(ear, box(0.34, 0.13, 0.25, 0.04), shell, 0, 0.05, 0);
    add(ear, box(0.25, 0.12, 0.21, 0.035), shell, s * 0.045, 0.16, 0);
    add(ear, box(0.15, 0.11, 0.17, 0.03), shell, s * 0.085, 0.265, 0);
    add(ear, box(0.07, 0.07, 0.12, 0.02), shell, s * 0.11, 0.35, 0);
    add(ear, box(0.2, 0.1, 0.02, 0.015), joint, s * 0.025, 0.1, 0.126);
    add(ear, box(0.12, 0.09, 0.02, 0.012), joint, s * 0.06, 0.205, 0.106);
    ear.rotation.z = s * -0.1;
    ears.push(ear);
  }

  // tail: a chain of cubes
  const tail = [];
  let parent = body;
  const tailBase = new THREE.Group(); tailBase.position.set(0, 0.12, -0.22); body.add(tailBase); parent = tailBase;
  for (let i = 0; i < 8; i++) {
    const s = 0.13 - i * 0.008;
    const seg = new THREE.Group(); seg.position.set(0, i === 0 ? 0 : 0.105, i === 0 ? -0.04 : -0.02); parent.add(seg);
    add(seg, box(s, s, s, 0.025), i === 7 ? glow : i % 2 ? shell2 : shell, 0, 0.05, 0);
    tail.push(seg); parent = seg;
  }

  root.scale.setScalar(scale);
  const st = { mood: "idle", blinkAt: 2, blink: 1, earAt: 3, look: new THREE.Vector2(), lookS: new THREE.Vector2(), holding: false, happyUntil: 0, wave: 0,
    spin: true, walk: 0, walkK: 0, phase: 0, toss: 0, hop: 0, bend: 0, bendK: 0 };
  draw("idle", 1);

  return {
    group: root, head, core, held, heldCube,
    look(x, y) { st.look.set(THREE.MathUtils.clamp(x, -1, 1), THREE.MathUtils.clamp(y, -1, 1)); },
    mood(name, secs = 1.6) { st.mood = name; if (name === "happy") st.happyUntil = performance.now() / 1000 + secs; },
    hold(on, spin = true) { st.holding = on; held.visible = on; st.spin = spin; },
    walk(v) { st.walk = v; },   // 0 = stand, 1 = walking
    toss() { st.toss = 1; },    // both arms flick up (throwing the block)
    hop() { st.hop = 1; },      // small happy jump
    bend(v) { st.bend = v; },   // lean forward to pick something up
    wave() { st.wave = 1; },
    update(t, dt) {
      st.lookS.lerp(st.look, 1 - Math.pow(0.0015, dt));
      head.rotation.y = st.lookS.x * 0.55;
      head.rotation.x = -st.lookS.y * 0.22 + Math.sin(t * 1.3) * 0.015;
      head.rotation.z = Math.sin(t * 0.7) * 0.025 - st.lookS.x * 0.05;
      st.walkK += (st.walk - st.walkK) * Math.min(1, dt * 8);
      st.phase += dt * 10 * st.walkK;
      st.bendK += (st.bend - st.bendK) * Math.min(1, dt * 9);
      legs.forEach((l, i) => { l.rotation.x = Math.sin(st.phase + i * Math.PI) * 0.6 * st.walkK; });
      body.position.y = 0.34 + Math.sin(t * 2.2) * 0.008 + Math.abs(Math.sin(st.phase)) * 0.04 * st.walkK;
      body.rotation.x = st.bendK * 0.38;
      if (st.hop > 0) { st.hop = Math.max(0, st.hop - dt * 2.4); rig.position.y = Math.sin((1 - st.hop) * Math.PI) * 0.32; } else rig.position.y = 0;
      body.rotation.y = st.lookS.x * 0.12;
      // blink
      if (t > st.blinkAt) { st.blink = 0; st.blinkAt = t + 2.4 + Math.random() * 3.2; }
      st.blink = Math.min(1, st.blink + dt * 7);
      const open = st.blink < 0.5 ? 1 - st.blink * 2 : (st.blink - 0.5) * 2;
      const happy = st.happyUntil > performance.now() / 1000;
      draw(happy ? "happy" : "idle", open, st.lookS.x * 2.2, -st.lookS.y * 1.4);
      // ears twitch now and then
      if (t > st.earAt) { st.earAt = t + 1.8 + Math.random() * 4; st.earT = t; st.earSide = Math.random() < 0.5 ? 0 : 1; }
      ears.forEach((e, i) => { const k = st.earT && i === st.earSide ? Math.max(0, 1 - (t - st.earT) * 5) : 0; e.rotation.x = -Math.sin(k * Math.PI) * 0.35; });
      // tail wave
      tail.forEach((s, i) => { s.rotation.x = -0.32 + Math.sin(t * 2.4 - i * 0.55) * 0.08; s.rotation.z = Math.sin(t * 1.9 - i * 0.6) * (0.1 + i * 0.012); });
      // arms
      const [L, Rr] = arms;
      if (st.holding) {
        for (const a of arms) { a.up.rotation.x = -0.95 + Math.sin(t * 2.2) * 0.02; a.fore.rotation.x = -0.55; }
        L.sh.rotation.z = -0.18; Rr.sh.rotation.z = 0.18;
        if (st.spin) { held.rotation.y = t * 0.8; held.rotation.x = t * 0.5; held.position.y = 0.26 + Math.sin(t * 2.2) * 0.01; }
        else held.rotation.set(0, 0, 0);
      } else if (st.toss > 0) {
        st.toss = Math.max(0, st.toss - dt * 2.2);
        const k = Math.sin(Math.min(1, (1 - st.toss) * 1.6) * Math.PI * 0.5) * (st.toss > 0.25 ? 1 : st.toss * 4);
        for (const a of arms) { a.up.rotation.x = -1.85 * k; a.fore.rotation.x = -0.6 * k; }
        L.sh.rotation.z = -0.1; Rr.sh.rotation.z = 0.1;
      } else {
        const sw = Math.sin(st.phase) * 0.55 * st.walkK;
        L.up.rotation.x = Math.sin(t * 1.4) * 0.05 - sw; L.fore.rotation.x = -0.12 - 0.2 * st.walkK; L.sh.rotation.z = -0.06;
        if (st.wave > 0) {
          st.wave = Math.max(0, st.wave - dt * 0.55);
          Rr.sh.rotation.z = THREE.MathUtils.lerp(0.06, 2.5, Math.min(1, st.wave * 3));
          Rr.fore.rotation.z = Math.sin(t * 12) * 0.35 * Math.min(1, st.wave * 3);
        } else { Rr.sh.rotation.z = 0.06; Rr.fore.rotation.z = 0; }
        Rr.up.rotation.x = -Math.sin(t * 1.4) * 0.05 + sw; Rr.fore.rotation.x = -0.12 - 0.2 * st.walkK;
      }
      core.material.emissiveIntensity = (1.8 + Math.sin(t * 3) * 0.5) * glowK;
    },
  };
}
