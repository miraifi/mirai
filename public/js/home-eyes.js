// Expressive LED eyes on the robot cat's visor, drawn over the looping hero video and synced to its clock.
// The visor glass stays the real footage: each frame, only the teal streaks baked into the film are painted out
// (from the surrounding glass), then the LED eyes are added on top with their glow. The camera is locked and the
// robot's head does not move, so the visor sits at a fixed place in the 1080x1440 frame.
const vid = document.getElementById("heroVid");
const art = document.getElementById("art");
if (vid && art) {
  const cv = document.createElement("canvas");
  cv.className = "eyes";
  cv.setAttribute("aria-hidden", "true");
  art.appendChild(cv);
  const g = cv.getContext("2d");

  const VW = 1080, VH = 1440, POS = { x: 0.5, y: 0.35 };                       // matches the video's object-position
  const V = { x: 897, y: 513, rx: 55, ry: 50, tilt: 0.5, lift: 0.09 };        // visor (min-area rect), head tilted ~29°
  const R = { x: 826, y: 452, w: 142, h: 132 };                               // patch of the frame around the visor

  // offscreen patch where the streaks are removed
  const pc = document.createElement("canvas"); pc.width = R.w; pc.height = R.h;
  const pg = pc.getContext("2d", { willReadFrequently: true });
  const cos = Math.cos(V.tilt), sin = Math.sin(V.tilt);
  // which patch pixels belong to the glass (a rounded shape following the head)
  const inGlass = new Uint8Array(R.w * R.h);
  for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
    const dx = R.x + x - V.x, dy = R.y + y - V.y, u = dx * cos + dy * sin, v = -dx * sin + dy * cos;
    if ((Math.abs(u) / (V.rx * 0.97)) ** 4 + (Math.abs(v) / (V.ry * 0.92)) ** 4 < 1) inGlass[y * R.w + x] = 1;
  }
  const mask = new Uint8Array(R.w * R.h), grown = new Uint8Array(R.w * R.h);

  function cleanPatch() {
    pg.drawImage(vid, R.x, R.y, R.w, R.h, 0, 0, R.w, R.h);
    const img = pg.getImageData(0, 0, R.w, R.h), d = img.data;
    // 1. find teal streak pixels on the glass
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
      const r = d[p], gg = d[p + 1], b = d[p + 2];
      mask[i] = inGlass[i] && gg > 70 && b > 70 && gg > r * 1.35 && b > r * 1.25 ? 1 : 0;
    }
    // 2. grow the mask by 2 px to take the soft edge of each streak too
    grown.fill(0);
    for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) if (mask[y * R.w + x]) {
      for (let oy = -2; oy <= 2; oy++) for (let ox = -2; ox <= 2; ox++) {
        const yy = y + oy, xx = x + ox;
        if (yy >= 0 && yy < R.h && xx >= 0 && xx < R.w && inGlass[yy * R.w + xx]) grown[yy * R.w + xx] = 1;
      }
    }
    // 3. fill each masked pixel from the clean glass around it (wider search when needed)
    for (let y = 0; y < R.h; y++) for (let x = 0; x < R.w; x++) {
      const i = y * R.w + x; if (!grown[i]) continue;
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let rad = 3; rad <= 12 && n < 6; rad += 3) {
        sr = sg = sb = n = 0;
        for (let oy = -rad; oy <= rad; oy += 1) for (let ox = -rad; ox <= rad; ox += rad) {
          const yy = y + oy, xx = x + ox; if (yy < 0 || yy >= R.h || xx < 0 || xx >= R.w) continue;
          const j = yy * R.w + xx; if (grown[j] || !inGlass[j]) continue;
          sr += d[j * 4]; sg += d[j * 4 + 1]; sb += d[j * 4 + 2]; n++;
        }
      }
      if (n) { d[i * 4] = sr / n; d[i * 4 + 1] = sg / n; d[i * 4 + 2] = sb / n; } else { d[i * 4] = 8; d[i * 4 + 1] = 11; d[i * 4 + 2] = 13; }
    }
    // outside the glass the patch is fully transparent, so only the cleaned glass is drawn over the film
    for (let i = 0; i < inGlass.length; i++) if (!inGlass[i]) d[i * 4 + 3] = 0;
    pg.putImageData(img, 0, 0);
  }

  // 7x7 pixel glyphs per eye ("#" = lit)
  const G = {
    open: ["..###..", ".#####.", "#######", "#######", "#######", ".#####.", "..###.."],
    blink: [".......", ".......", ".......", "#######", ".......", ".......", "......."],
    flinchL: ["##.....", ".##....", "..##...", "...##..", "..##...", ".##....", "##....."],
    flinchR: [".....##", "....##.", "...##..", "..##...", "...##..", "....##.", ".....##"],
    happy: [".......", "..###..", ".##.##.", "##...##", "#.....#", ".......", "......."],
  };
  const DOT = ["##", "##"];

  // timeline (video seconds, loop ~7.54 s); sparks at about 1.25, 2.67, 3.83, 4.8 and 5.83
  function expression(t) {
    if (t > 0.5 && t < 0.62) return { kind: "blink" };
    if (t >= 1.12 && t < 1.55) return { kind: "flinch" };
    if (t >= 1.6 && t < 2.45) return { kind: "look", dx: -0.32, dy: -0.28 };
    if (t >= 2.52 && t < 2.95) return { kind: "flinch" };
    if (t >= 3.0 && t < 4.6) return { kind: "load", t: t - 3.0, spark: (t > 3.72 && t < 3.95) || (t > 4.7 && t < 4.9) };
    if (t > 5.08 && t < 5.2) return { kind: "blink" };
    if (t >= 5.72 && t < 6.1) return { kind: "flinch" };
    if (t >= 6.18 && t < 6.95) return { kind: "happy" };
    return { kind: "open" };
  }

  let S = { w: 0, h: 0, dpr: 1 };
  const size = () => { const r = art.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1); cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); S = { w: r.width, h: r.height, dpr }; };
  size(); new ResizeObserver(size).observe(art);

  function glyph(rows, cx, cy, cell, alpha) {
    const n = rows.length, m = rows[0].length;
    g.globalAlpha = alpha;
    for (let r = 0; r < n; r++) for (let c = 0; c < m; c++) if (rows[r][c] === "#") {
      g.fillRect(cx + (c - (m - 1) / 2) * cell - cell * 0.37, cy + (r - (n - 1) / 2) * cell - cell * 0.37, cell * 0.74, cell * 0.74);
    }
    g.globalAlpha = 1;
  }

  function draw() {
    const { w, h, dpr } = S;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height);
    if (!vid.classList.contains("on") || vid.readyState < 2) return;
    const scale = Math.max(w / VW, h / VH), ox = (w - VW * scale) * POS.x, oy = (h - VH * scale) * POS.y;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    // the real glass, streaks painted out
    try { cleanPatch(); g.imageSmoothingEnabled = true; g.drawImage(pc, ox + R.x * scale, oy + R.y * scale, R.w * scale, R.h * scale); } catch {}
    const t = vid.currentTime % (vid.duration || 7.54);
    const cx = ox + V.x * scale, cy = oy + V.y * scale, rx = V.rx * scale, ry = V.ry * scale;
    g.save();
    g.translate(cx, cy); g.rotate(V.tilt);
    g.beginPath(); g.ellipse(0, 0, rx * 0.9, ry * 0.84, 0, 0, Math.PI * 2); g.clip();
    g.globalCompositeOperation = "lighter";
    const e = expression(t), cell = Math.max(1.2, rx * 0.082), gap = rx * 0.4, lift = -V.lift * ry;
    const flick = 0.9 + Math.sin(performance.now() / 70) * 0.04;
    // the eyes light the glass a little
    const glow = g.createRadialGradient(0, lift, 0, 0, lift, rx * 0.95);
    glow.addColorStop(0, `rgba(80,220,200,${0.1 * flick})`); glow.addColorStop(1, "rgba(80,220,200,0)");
    g.fillStyle = glow; g.fillRect(-rx, -ry, rx * 2, ry * 2);
    g.fillStyle = "#6ff3e0"; g.shadowColor = "rgba(90,240,220,0.85)"; g.shadowBlur = cell * 3;
    const ex = (e.dx || 0) * rx * 0.35, ey = (e.dy || 0) * ry * 0.35 + lift;
    const pair = (L, Rr, dx, dy) => {
      g.save(); g.translate(-gap + dx, dy); glyph(L, 0, 0, cell, flick); g.restore();
      g.save(); g.translate(gap * 0.95 + dx, dy); g.scale(0.93, 1); glyph(Rr, 0, 0, cell, flick); g.restore();
    };
    if (e.kind === "load") {
      for (let i = 0; i < 3; i++) glyph(DOT, (i - 1) * cell * 4.2, lift, cell * 1.25, (Math.floor(e.t * 5) % 3 === i || e.spark ? 1 : 0.4) * flick);
    } else if (e.kind === "flinch") pair(G.flinchL, G.flinchR, 0, lift);
    else { const rows = G[e.kind === "look" ? "open" : e.kind] || G.open; pair(rows, rows, ex, ey); }
    g.shadowBlur = 0; g.globalCompositeOperation = "source-over";
    // faint display lines, only over the lit area
    g.globalAlpha = 0.12; g.fillStyle = "#000";
    for (let y = -ry; y < ry; y += Math.max(1.5, cell * 0.5)) g.fillRect(-rx, y, rx * 2, Math.max(0.6, cell * 0.16));
    g.restore();
  }

  const loop = () => { draw(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}
