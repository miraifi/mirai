// Wallet profiles: a wallet picks a public display name and a picture with one free signature (personal_sign: no gas,
// no funds move). The picture is one of MIRAI's default cat avatars or the owner's own image; a wallet that picks
// nothing shows a default avatar chosen from its address. Names are unique (case does not matter), 3 to 20 letters,
// numbers, dot, dash or underscore, and names that could pass for the team or an address are refused.
//   GET  /api/names?address=0x…             { address, name, picture, pictureKind }  (picture is always a URL)
//   GET  /api/names?addresses=0x…,0x…       { names: { address: { name, picture } } } (up to 100)
//   GET  /api/names?name=foo                { name, taken, address, ok, reason }
//   GET  /api/names/message?address=…&name=…&picture=…&issuedAt=…   the exact text to sign
//   GET  /api/names/picture/<address>       an uploaded picture (image bytes)
//   POST /api/names  { address, name, picture, image?, issuedAt, signature }
//        picture: "default:<1-12>", "upload:<sha256 of the image bytes>" (with image: base64 of a PNG/JPEG/WebP,
//        up to 150 KB; the app sends 256×256) or "" for none; name "" for none; both empty removes the profile.
// Stored in DATA_DIR/wallet-names.json and DATA_DIR/avatars/ (server only).
import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { verifyMessage, isAddress } from "ethers";

const FRESH_S = 600, CHAIN = 4663, DEFAULTS = 12, MAX_IMAGE = 150_000;
const RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,18}[A-Za-z0-9]$/;
// anything that could pass for MIRAI, its team or its contracts, or for an address
const RESERVED = /mirai|admin|official|support|moderat|^mods?$|team|staff|founder|^devs?$|developer|treasury|robinhood|security|airdrop|claim|helpdesk|^help$|^owner$|^system$|^bot$|telegram|^null$|^undefined$|^0x[0-9a-f]/i;

let FILE = "", PICS = "", db = { byAddr: {}, byName: {}, agents: {} }, chain = Promise.resolve(), ownerOf = () => "";
/** ownerOf(agentId) -> the agent's owner address from the registry cache (for agent pictures). */
export async function initNames(dataDir, opts = {}) {
  FILE = join(dataDir, "wallet-names.json"); PICS = join(dataDir, "avatars");
  if (typeof opts.ownerOf === "function") ownerOf = opts.ownerOf;
  await mkdir(PICS, { recursive: true, mode: 0o700 }).catch(() => {});
  try { const j = JSON.parse(await readFile(FILE, "utf8")); if (j?.byAddr && j?.byName) db = { agents: {}, ...j }; } catch {}
}
const save = () => (chain = chain.then(async () => { if (!FILE) return; await writeFile(FILE + ".tmp", JSON.stringify(db), { mode: 0o600 }); await rename(FILE + ".tmp", FILE); }).catch((e) => console.warn("[names]", e.message)));

export function nameRule(name) {
  const n = String(name ?? "").trim();
  if (!RULE.test(n) || /[._-]{2}/.test(n)) return "3 to 20 letters, numbers, dot, dash or underscore, starting and ending with a letter or number";
  if (RESERVED.test(n)) return "that name is reserved";
  return "";
}
const pictureOk = (p) => p === "" || /^default:([1-9]|1[0-2])$/.test(p) || /^upload:[0-9a-f]{64}$/.test(p);
export function nameMessage({ address, name, picture = "", issuedAt }) {
  const pic = !picture ? "none" : picture.startsWith("default:") ? `MIRAI cat ${picture.slice(8)}` : `my own image, sha256 ${picture.slice(7)}`;
  return `MIRAI wallet profile\nAddress: ${String(address).toLowerCase()}\nName: ${name || "(none)"}\nPicture: ${pic}\nChain: ${CHAIN}\nIssued at: ${issuedAt}\nThis signature only sets a public name and picture on miraifi.family. It costs nothing and moves no funds.`;
}
export function agentPictureMessage({ agent, address, picture = "", issuedAt }) {
  const pic = !picture ? "MIRAI's default for this agent" : picture.startsWith("default:") ? `MIRAI cat ${picture.slice(8)}` : `my own image, sha256 ${picture.slice(7)}`;
  return `MIRAI agent picture\nAgent: #${agent}\nOwner: ${String(address).toLowerCase()}\nPicture: ${pic}\nChain: ${CHAIN}\nIssued at: ${issuedAt}\nThis signature only sets a public picture for this agent on miraifi.family. It costs nothing and moves no funds.`;
}
const agentDefault = (id) => (Number(id) % DEFAULTS) + 1;
export function agentPictureOf(id) {
  const p = db.agents?.[String(id)], pic = p?.picture || "";
  if (pic.startsWith("upload:")) return { picture: `/api/agent-picture/${id}?v=${pic.slice(7, 15)}`, pictureKind: "upload" };
  if (pic.startsWith("default:")) return { picture: defaultUrl(pic.slice(8)), pictureKind: "default" };
  return { picture: defaultUrl(agentDefault(id)), pictureKind: "auto" };
}
export const defaultFor = (address) => (parseInt(String(address).toLowerCase().slice(2, 10), 16) % DEFAULTS) + 1;
const defaultUrl = (n) => `/img/avatars/mira-${String(n).padStart(2, "0")}.png`;
export function profileOf(address) {
  const a = String(address || "").toLowerCase(), p = db.byAddr[a];
  const pic = p?.picture || "";
  if (pic.startsWith("upload:")) return { name: p.name || null, picture: `/api/names/picture/${a}?v=${pic.slice(7, 15)}`, pictureKind: "upload" };
  if (pic.startsWith("default:")) return { name: p?.name || null, picture: defaultUrl(pic.slice(8)), pictureKind: "default" };
  return { name: p?.name || null, picture: defaultUrl(defaultFor(a)), pictureKind: "auto" };
}
export const nameOf = (address) => profileOf(address).name;

// the uploaded bytes must be a real PNG, JPEG or WebP (never SVG or anything a browser could run)
function imageType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf.toString("ascii", 1, 4) === "PNG") return { ext: "png", type: "image/png" };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { ext: "webp", type: "image/webp" };
  return null;
}

const posts = new Map();
function tooMany(req) {
  const ip = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "?", now = Date.now();
  const w = (posts.get(ip) || []).filter((t) => now - t < 3_600_000); w.push(now); posts.set(ip, w);
  if (posts.size > 5000) posts.clear();
  return w.length > 20;
}
async function body(req, max = 260_000) {
  let s = "";
  for await (const ch of req) { s += ch; if (s.length > max) throw Object.assign(new Error("too big: the picture is over 150 KB"), { code: 413 }); }
  try { const j = JSON.parse(s || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch {}
  throw Object.assign(new Error("the body is not a JSON object"), { code: 400 });
}

export async function handleNames(req, res, url, send) {
  const p = url.pathname, q = url.searchParams;
  if (p.startsWith("/api/agent-picture")) return agentPicture(req, res, url, send);
  if (p !== "/api/names" && p !== "/api/names/message" && !p.startsWith("/api/names/picture/")) return false;
  if (p.startsWith("/api/names/picture/")) {
    const a = p.slice(19).toLowerCase(), pic = db.byAddr[a]?.picture || "";
    if (!isAddress(a) || !pic.startsWith("upload:")) { send(res, 404, { error: "no picture" }); return true; }
    const f = db.byAddr[a].file;
    const buf = await readFile(join(PICS, f)).catch(() => null), t = buf && imageType(buf);
    if (!t) { send(res, 404, { error: "no picture" }); return true; }
    res.writeHead(200, { "content-type": t.type, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "access-control-allow-origin": "*" });
    res.end(buf);
    return true;
  }
  if (p === "/api/names/message") {
    const address = q.get("address") || "", name = String(q.get("name") || "").trim(), picture = String(q.get("picture") || ""), issuedAt = Number(q.get("issuedAt"));
    if (!isAddress(address) || !Number.isSafeInteger(issuedAt) || !pictureOk(picture)) { send(res, 400, { error: "address, picture (default:1-12, upload:<sha256> or empty) and issuedAt (unix seconds) are needed" }); return true; }
    send(res, 200, { message: nameMessage({ address, name, picture, issuedAt }) });
    return true;
  }
  if (req.method === "GET") {
    if (q.get("address")) {
      const a = q.get("address");
      if (!isAddress(a)) { send(res, 400, { error: "address is a 0x address" }); return true; }
      send(res, 200, { address: a.toLowerCase(), ...profileOf(a) }, "public, max-age=15");
      return true;
    }
    if (q.get("addresses")) {
      const list = q.get("addresses").split(",").map((x) => x.trim().toLowerCase()).filter((x) => isAddress(x)).slice(0, 100);
      send(res, 200, { names: Object.fromEntries(list.map((a) => { const r = profileOf(a); return [a, { name: r.name, picture: r.picture }]; })) }, "public, max-age=15");
      return true;
    }
    if (q.get("name") != null) {
      const n = String(q.get("name")).trim(), reason = nameRule(n), owner = db.byName[n.toLowerCase()] || null;
      send(res, 200, { name: n, taken: !!owner, address: owner, ok: !reason && !owner, reason: reason || (owner ? "that name is taken" : "") });
      return true;
    }
    send(res, 200, { count: Object.keys(db.byAddr).length, defaults: Array.from({ length: DEFAULTS }, (_, i) => defaultUrl(i + 1)), rules: { name: "3 to 20 letters, numbers, dot, dash, underscore", reserved: "names that could pass for MIRAI, its team or an address", picture: "a MIRAI cat (1-12) or your own PNG, JPEG or WebP up to 150 KB" }, sign: "GET /api/names/message, then POST /api/names { address, name, picture, image?, issuedAt, signature }" });
    return true;
  }
  if (req.method !== "POST") { send(res, 405, { error: "GET or POST" }); return true; }
  if (tooMany(req)) { send(res, 429, { error: "too many profile changes from here, try again later" }); return true; }
  let b;
  try { b = await body(req); } catch (e) { send(res, e.code || 400, { error: e.message }); return true; }
  const address = String(b.address || ""), name = String(b.name ?? "").trim(), picture = String(b.picture ?? ""), issuedAt = Number(b.issuedAt), now = Math.floor(Date.now() / 1000);
  if (!isAddress(address)) { send(res, 400, { error: "address is a 0x address" }); return true; }
  if (!Number.isSafeInteger(issuedAt) || Math.abs(now - issuedAt) > FRESH_S) { send(res, 400, { error: "issuedAt (unix seconds) must be within 10 minutes of now" }); return true; }
  if (name) { const r = nameRule(name); if (r) { send(res, 400, { error: r }); return true; } }
  if (!pictureOk(picture)) { send(res, 400, { error: "picture is default:1 to default:12, upload:<sha256 of the image> or empty" }); return true; }
  let img = null;
  if (picture.startsWith("upload:")) {
    const buf = typeof b.image === "string" ? Buffer.from(b.image.replace(/^data:image\/[a-z]+;base64,/, ""), "base64") : null;
    if (!buf?.length) { send(res, 400, { error: "image (base64 PNG, JPEG or WebP) is needed with an uploaded picture" }); return true; }
    if (buf.length > MAX_IMAGE) { send(res, 413, { error: "the picture is over 150 KB" }); return true; }
    const t = imageType(buf);
    if (!t) { send(res, 400, { error: "the picture must be a PNG, JPEG or WebP image" }); return true; }
    if (createHash("sha256").update(buf).digest("hex") !== picture.slice(7)) { send(res, 400, { error: "the picture's sha256 does not match the signed one" }); return true; }
    img = { buf, ...t };
  }
  const a = address.toLowerCase();
  let who = "";
  try { who = typeof b.signature === "string" && /^0x[0-9a-fA-F]{130}$/.test(b.signature) ? verifyMessage(nameMessage({ address: a, name, picture, issuedAt }), b.signature).toLowerCase() : ""; } catch {}
  if (who !== a) { send(res, 401, { error: "the signature must be this wallet's personal_sign of the profile message", message: nameMessage({ address: a, name, picture, issuedAt }) }); return true; }
  const prev = db.byAddr[a];
  if (prev && prev.issuedAt >= issuedAt) { send(res, 409, { error: "a newer profile was already saved for this wallet" }); return true; }
  if (name) {
    const holder = db.byName[name.toLowerCase()];
    if (holder && holder !== a) { send(res, 409, { error: "that name is taken" }); return true; }
  }
  let file = "";
  if (img) { file = `${a}.${img.ext}`; await writeFile(join(PICS, file), img.buf, { mode: 0o600 }); }
  if (prev?.file && prev.file !== file) await unlink(join(PICS, prev.file)).catch(() => {});
  if (prev?.name) delete db.byName[prev.name.toLowerCase()];
  if (name || picture) {
    db.byAddr[a] = { name: name || "", picture, ...(file ? { file } : {}), issuedAt, at: new Date().toISOString() };
    if (name) db.byName[name.toLowerCase()] = a;
  } else delete db.byAddr[a];
  await save();
  send(res, 200, { address: a, ...profileOf(a) });
  return true;
}

// agent pictures: GET /api/agent-picture/<id> always answers with an image (the upload, or a redirect to the MIRAI cat);
// GET /api/agent-picture/<id>/info -> { agent, picture, pictureKind, owner }; GET /api/agent-picture/message?…;
// POST /api/agent-picture { agent, address, picture, image?, issuedAt, signature } (the agent's owner signs)
async function agentPicture(req, res, url, send) {
  const q = url.searchParams, rest = url.pathname.slice("/api/agent-picture".length);
  if (rest === "/message") {
    const agent = Number(q.get("agent")), address = q.get("address") || "", picture = String(q.get("picture") || ""), issuedAt = Number(q.get("issuedAt"));
    if (!Number.isSafeInteger(agent) || agent < 0 || !isAddress(address) || !Number.isSafeInteger(issuedAt) || !pictureOk(picture)) { send(res, 400, { error: "agent, address, picture and issuedAt are needed" }); return true; }
    send(res, 200, { message: agentPictureMessage({ agent, address, picture, issuedAt }) });
    return true;
  }
  const m = /^\/(\d{1,9})(\/info)?$/.exec(rest);
  if (req.method === "GET" && m) {
    const id = Number(m[1]);
    if (m[2]) { send(res, 200, { agent: id, ...agentPictureOf(id), owner: (ownerOf(id) || "").toLowerCase() || null }, "public, max-age=15"); return true; }
    const p = db.agents?.[String(id)];
    if (p?.picture?.startsWith("upload:") && p.file) {
      const buf = await readFile(join(PICS, p.file)).catch(() => null), t = buf && imageType(buf);
      if (t) { res.writeHead(200, { "content-type": t.type, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "access-control-allow-origin": "*" }); res.end(buf); return true; }
    }
    const big = q.get("size") === "512", u = agentPictureOf(id).picture;
    res.writeHead(302, { location: big ? u : u.replace(/\.png$/, "-128.png"), "cache-control": "public, max-age=300" }); res.end();
    return true;
  }
  if (req.method !== "POST" || rest !== "") { send(res, 405, { error: "GET /api/agent-picture/<id> or POST /api/agent-picture" }); return true; }
  if (tooMany(req)) { send(res, 429, { error: "too many picture changes from here, try again later" }); return true; }
  let b;
  try { b = await body(req); } catch (e) { send(res, e.code || 400, { error: e.message }); return true; }
  const agent = Number(b.agent), address = String(b.address || ""), picture = String(b.picture ?? ""), issuedAt = Number(b.issuedAt), now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(agent) || agent < 0) { send(res, 400, { error: "agent is the agent id" }); return true; }
  if (!isAddress(address)) { send(res, 400, { error: "address is a 0x address" }); return true; }
  if (!Number.isSafeInteger(issuedAt) || Math.abs(now - issuedAt) > FRESH_S) { send(res, 400, { error: "issuedAt (unix seconds) must be within 10 minutes of now" }); return true; }
  if (!pictureOk(picture)) { send(res, 400, { error: "picture is default:1 to default:12, upload:<sha256 of the image> or empty" }); return true; }
  const a = address.toLowerCase(), owner = String(ownerOf(agent) || "").toLowerCase();
  if (!owner) { send(res, 404, { error: "this agent isn't known yet; try again in a minute" }); return true; }
  if (owner !== a) { send(res, 403, { error: "only the agent's owner can change its picture" }); return true; }
  let img = null;
  if (picture.startsWith("upload:")) {
    const buf = typeof b.image === "string" ? Buffer.from(b.image.replace(/^data:image\/[a-z]+;base64,/, ""), "base64") : null;
    if (!buf?.length) { send(res, 400, { error: "image (base64 PNG, JPEG or WebP) is needed with an uploaded picture" }); return true; }
    if (buf.length > MAX_IMAGE) { send(res, 413, { error: "the picture is over 150 KB" }); return true; }
    const t = imageType(buf);
    if (!t) { send(res, 400, { error: "the picture must be a PNG, JPEG or WebP image" }); return true; }
    if (createHash("sha256").update(buf).digest("hex") !== picture.slice(7)) { send(res, 400, { error: "the picture's sha256 does not match the signed one" }); return true; }
    img = { buf, ...t };
  }
  let who = "";
  try { who = typeof b.signature === "string" && /^0x[0-9a-fA-F]{130}$/.test(b.signature) ? verifyMessage(agentPictureMessage({ agent, address: a, picture, issuedAt }), b.signature).toLowerCase() : ""; } catch {}
  if (who !== a) { send(res, 401, { error: "the signature must be the owner's personal_sign of the agent picture message", message: agentPictureMessage({ agent, address: a, picture, issuedAt }) }); return true; }
  db.agents ||= {};
  const prev = db.agents[String(agent)];
  if (prev && prev.issuedAt >= issuedAt) { send(res, 409, { error: "a newer picture was already saved for this agent" }); return true; }
  let file = "";
  if (img) { file = `agent-${agent}.${img.ext}`; await writeFile(join(PICS, file), img.buf, { mode: 0o600 }); }
  if (prev?.file && prev.file !== file) await unlink(join(PICS, prev.file)).catch(() => {});
  if (picture) db.agents[String(agent)] = { picture, ...(file ? { file } : {}), by: a, issuedAt, at: new Date().toISOString() };
  else delete db.agents[String(agent)];
  await save();
  send(res, 200, { agent, ...agentPictureOf(agent) });
  return true;
}

/** Owner moderation (tools/ops/names-remove.mjs): drop a wallet's uploaded picture or its whole profile. */
export async function removeProfile(address, { pictureOnly = false } = {}) {
  const a = String(address).toLowerCase(), p = db.byAddr[a];
  if (!p) return false;
  if (p.file) await unlink(join(PICS, p.file)).catch(() => {});
  if (pictureOnly) { p.picture = ""; delete p.file; if (!p.name) delete db.byAddr[a]; }
  else { if (p.name) delete db.byName[p.name.toLowerCase()]; delete db.byAddr[a]; }
  await save();
  return true;
}
