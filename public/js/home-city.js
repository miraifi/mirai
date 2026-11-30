// Block City: a small isometric city where the agent's tower grows one block per repayment.
// Blocks fall, land with a soft bounce and a brief glow; the labels beside it light up layer by layer.
import * as THREE from "/vendor/three.module.js";

const canvas = document.getElementById("city");
const wrap = canvas.parentElement;
const labels = [...document.querySelectorAll("#layers li")];
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x121214, 30, 48);

// isometric-ish orthographic camera, framed so nothing is ever cut
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
const FRAME = 5.3;
function resize() {
  const w = wrap.clientWidth, h = wrap.clientHeight;
  renderer.setSize(w, h, false);
  const a = w / h;
  cam.left = -FRAME * a; cam.right = FRAME * a; cam.top = FRAME * 1.02; cam.bottom = -FRAME * 0.98;
  cam.updateProjectionMatrix();
}
const target = new THREE.Vector3(0, 3.0, 0);
function placeCamera(t) {
  const sway = reduce ? 0 : Math.sin(t * 0.00012) * 0.18;
  const ang = Math.PI / 4 + sway, r = 18;
  cam.position.set(Math.cos(ang) * r, 12.5, Math.sin(ang) * r);
  cam.lookAt(target);
}

scene.add(new THREE.HemisphereLight(0xffffff, 0x4a4a50, 1.35));
const sun = new THREE.DirectionalLight(0xffffff, 1.9); sun.position.set(-6, 14, 8); scene.add(sun);
const rim = new THREE.DirectionalLight(0x9fd6a6, 0.35); rim.position.set(8, 4, -6); scene.add(rim);

// floor: a quiet grid of plots that fades out
const plots = new THREE.Group();
const plotGeo = new THREE.PlaneGeometry(0.94, 0.94);
for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
  const d = Math.hypot(x, z);
  const m = new THREE.Mesh(plotGeo, new THREE.MeshBasicMaterial({ color: 0x1b1b1e, transparent: true, opacity: Math.max(0, 0.95 - d * 0.16) }));
  m.rotation.x = -Math.PI / 2; m.position.set(x, 0, z); plots.add(m);
}
scene.add(plots);

// shared block look: dark faces, fine light edges
const boxGeo = new THREE.BoxGeometry(0.9, 0.9, 0.9);
const edgeGeo = new THREE.EdgesGeometry(boxGeo);
function block(edge = 0xa29e96, face = 0xf6f4ef) {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: face, roughness: 0.7, metalness: 0.0, emissive: 0x9fd6a6, emissiveIntensity: 0 });
  g.add(new THREE.Mesh(boxGeo, mat));
  g.add(new THREE.LineSegments(edgeGeo, new THREE.LineBasicMaterial({ color: edge, transparent: true, opacity: 0.9 })));
  g.userData.mat = mat;
  return g;
}

// faint lit windows on the neighbours, teal and brass, flickering slowly
const winGeo = new THREE.PlaneGeometry(0.16, 0.11), windows = [];
function addWindows(b) {
  for (const [axis, sign] of [["x", 1], ["z", 1]]) {
    if (rnd() > 0.42) continue;
    const m = new THREE.Mesh(winGeo, new THREE.MeshBasicMaterial({ color: rnd() < 0.6 ? 0x5fb7a0 : 0xd2a64a, transparent: true, opacity: 0.0 }));
    const off = (rnd() - 0.5) * 0.4, up = (rnd() - 0.3) * 0.3;
    if (axis === "x") { m.position.set(0.452 * sign, up, off); m.rotation.y = Math.PI / 2; } else { m.position.set(off, up, 0.452 * sign); }
    m.userData.base = 0.75 + rnd() * 0.25; m.userData.ph = rnd() * 6.28; b.add(m); windows.push(m);
  }
}
// the neighbourhood: other agents' towers, deterministic so the city looks the same on every visit
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const neighbours = [];
for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
  if (!x && !z) continue;
  const d = Math.hypot(x, z); if (d > 3.4 || rnd() < 0.28) continue;
  const h = Math.max(1, Math.round(rnd() * (4.2 - d)));
  const col = { x, z, blocks: [] };
  for (let i = 0; i < h; i++) { const b = block(0x99958e, 0xeceae4); b.position.set(x, 0.45 + i * 0.9, z); scene.add(b); col.blocks.push(b); addWindows(b); }
  neighbours.push(col);
}

// the agent's tower in the middle
const HERO_MAX = 9, tower = [];
const ghost = new THREE.LineSegments(edgeGeo, new THREE.LineDashedMaterial({ color: 0x9fd6a6, dashSize: 0.08, gapSize: 0.06, transparent: true, opacity: 0.8 }));
ghost.computeLineDistances(); scene.add(ghost);
const spark = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 12), new THREE.MeshBasicMaterial({ color: 0xd8c08a }));
scene.add(spark);

let falling = null, nextAt = 600, phase = "build", fadeStart = 0;
const easeOutBounce = (t) => { const n = 7.5625, d = 2.75; if (t < 1 / d) return n * t * t; if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75; if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375; return n * (t -= 2.625 / d) * t + 0.984375; };
function lightLabels(n) { labels.forEach((li) => li.classList.toggle("on", Number(li.dataset.l) <= Math.min(5, n))); }
function restYOf(i) { return 0.45 + i * 0.9; }

function drop(now) {
  const b = block(0xa8a49c, 0xffffff);
  const y0 = restYOf(tower.length) + 7;
  b.position.set(0, y0, 0); scene.add(b);
  falling = { b, y0, y1: restYOf(tower.length), t0: now, dur: 900 };
}
function growNeighbour() {
  const c = neighbours[Math.floor(rnd() * neighbours.length)];
  if (!c || c.blocks.length >= 5) return;
  const b = block(0x99958e, 0xeceae4); addWindows(b); b.position.set(c.x, restYOf(c.blocks.length), c.z); b.scale.setScalar(0.01); scene.add(b); c.blocks.push(b);
  b.userData.grow = performance.now();
}

function tick(now) {
  placeCamera(now);
  if (!reduce) {
    if (phase === "build") {
      if (!falling && now > nextAt) { if (tower.length < HERO_MAX) drop(now); else { phase = "hold"; nextAt = now + 2600; } }
      if (falling) {
        const k = Math.min(1, (now - falling.t0) / falling.dur);
        falling.b.position.y = falling.y0 + (falling.y1 - falling.y0) * easeOutBounce(k);
        if (k >= 1) {
          tower.push(falling.b); falling.b.userData.mat.emissiveIntensity = 0.35; falling.b.userData.landed = now;
          lightLabels(tower.length); falling = null; nextAt = now + 650;
          if (rnd() < 0.5) growNeighbour();
        }
      }
    } else if (phase === "hold" && now > nextAt) { phase = "fade"; fadeStart = now; }
    else if (phase === "fade") {
      const k = (now - fadeStart) / 1200;
      tower.forEach((b, i) => { const s = Math.max(0.001, 1 - Math.max(0, k - (tower.length - 1 - i) * 0.08)); b.scale.setScalar(s); });
      if (k > 1 + tower.length * 0.08) { tower.splice(0).forEach((b) => scene.remove(b)); lightLabels(0); phase = "build"; nextAt = now + 500; }
    }
  }
  // glow fades after landing; neighbours pop in gently
  for (const b of tower) if (b.userData.landed) b.userData.mat.emissiveIntensity = Math.max(0, 0.35 - (now - b.userData.landed) / 1400 * 0.35);
  for (const c of neighbours) for (const b of c.blocks) if (b.userData.grow) { const k = Math.min(1, (now - b.userData.grow) / 500); b.scale.setScalar(Math.max(0.01, 1 - Math.pow(1 - k, 3))); if (k >= 1) delete b.userData.grow; }
  for (const w of windows) w.material.opacity = w.userData.base * (0.75 + 0.25 * Math.sin(now * 0.0016 + w.userData.ph));
  // ghost of the next block and the brass spark above it
  const gy = restYOf(tower.length);
  ghost.visible = phase === "build" && tower.length < HERO_MAX;
  ghost.position.set(0, gy, 0); ghost.material.opacity = 0.45 + Math.sin(now * 0.005) * 0.3;
  spark.position.set(0, gy + 1.15 + Math.sin(now * 0.003) * 0.12, 0); spark.visible = ghost.visible;
  renderer.render(scene, cam);
}

// static final state for reduced motion
if (reduce) { for (let i = 0; i < 6; i++) { const b = block(0xa8a49c, 0xffffff); b.position.set(0, restYOf(i), 0); scene.add(b); tower.push(b); } lightLabels(5); }

let running = false, raf = 0;
const loop = (t) => { tick(t); raf = requestAnimationFrame(loop); };
new IntersectionObserver(([e]) => { if (e.isIntersecting && !running) { running = true; raf = requestAnimationFrame(loop); } else if (!e.isIntersecting && running) { running = false; cancelAnimationFrame(raf); } }).observe(wrap);
new ResizeObserver(resize).observe(wrap);
resize(); placeCamera(0); renderer.render(scene, cam);
