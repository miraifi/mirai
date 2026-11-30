// MIRAI — site + API. `npm run serve` → http://127.0.0.1:9320
// PUBLIC=1 hides every work page (/_ref, /_fonts, /_concepts, /_dev …) behind a 404.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { initApi, handleApi } from "./server/api.mjs";
import { publicConfig } from "./server/config.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "public");
const REF = join(HERE, "_ref");
const PORT = +(process.env.PORT || 9320);
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC = process.env.PUBLIC === "1";

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
  ".mp4": "video/mp4", ".glb": "model/gltf-binary", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
};

const ROUTES = {
  "/": "/index.html",
  "/board": "/board.html",
  "/agents": "/agents.html",
  "/agent": "/agent.html",
  "/seats": "/seats.html",
  "/participate": "/participate.html",
  "/stocks": "/stocks.html",
  "/protocol": "/protocol.html",
  "/use": "/use.html",
  "/devlog": "/devlog.html",
  "/start": "/start.html",
  "/go": "/go.html",
};

function csp(path, data) {
  if (!path.endsWith(".html")) return "frame-ancestors 'self'";
  const hashes = [...data.toString("utf8").matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  return [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(" ")}`.trim(), "worker-src 'self' blob:",
    "connect-src 'self' blob:", "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline'", "font-src 'self'",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", PUBLIC ? "frame-ancestors 'none'" : "frame-ancestors 'self'",
  ].join("; ");
}

const headers = (type, path, data) => ({
  "content-type": type,
  "cache-control": /\.(html|js|mjs|css|json)$/.test(path) ? "no-cache" : "public, max-age=3600",
  "x-content-type-options": "nosniff",
  ...(PUBLIC ? { "x-frame-options": "DENY" } : {}),
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": csp(path, data),
});

await initApi({ dataDir: process.env.DATA_DIR || join(HERE, "data"), root: HERE });

async function notFound(req, res) {
  const page = await readFile(join(ROOT, "404.html")).catch(() => null);
  if (page) { res.writeHead(404, headers(TYPES[".html"], "/404.html", page)); res.end(req.method === "HEAD" ? undefined : page); }
  else res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
}

async function sendFile(req, res, file, path) {
  try {
    if (!(await stat(file)).isFile()) throw 0;
    const data = await readFile(file);
    res.writeHead(200, headers(TYPES[extname(file)] || "application/octet-stream", path, data));
    res.end(req.method === "HEAD" ? undefined : data);
  } catch { await notFound(req, res); }
}

async function serve(req, res) {
  const url = new URL(req.url, "http://x");
  if (await handleApi(req, res, url)) return;
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Bad request"); return; }

  if (path === "/config.js") {
    const body = `window.SITE=${JSON.stringify(publicConfig(!PUBLIC))};`;
    res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  if (/^\/abi\/[A-Za-z]+\.json$/.test(path)) return sendFile(req, res, join(HERE, "contracts", path), path);
  if (/^\/agent\/\d{1,9}$/.test(path)) path = "/agent";
  const isWork = path.split("/").some((seg) => seg.startsWith("_"));
  if (PUBLIC && isWork) return notFound(req, res);

  // reference teardown (local only): /_ref/ → project _ref folder
  if (path === "/_ref" || path.startsWith("/_ref/")) {
    let rel = path.slice(5) || "/";
    if (rel === "/" || rel === "") return sendFile(req, res, join(ROOT, "_ref-index.html"), "/_ref/index.html");
    const file = normalize(join(REF, rel));
    if (!file.startsWith(REF + sep)) { res.writeHead(403).end(); return; }
    return sendFile(req, res, file, rel);
  }

  if (path.length > 1 && path.endsWith("/") && ROUTES[path.slice(0, -1)]) path = path.slice(0, -1);
  path = ROUTES[path] || path;
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
  return sendFile(req, res, file, path);
}

createServer((req, res) => {
  serve(req, res).catch((e) => {
    console.error("[serve]", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal" }));
  });
}).listen(PORT, HOST, () => {
  console.log(`MIRAI → http://${HOST}:${PORT}${PUBLIC ? " (public)" : ""}`);
  // Telegram bot (@MiraiFi_bot): only with TELEGRAM_BOT_TOKEN in the env and TELEGRAM_POLL not "0"
  if (process.env.TELEGRAM_BOT_TOKEN) import("./server/tgbot.mjs").then((b) => b.startBot({ dataDir: process.env.DATA_DIR || join(HERE, "data"), port: PORT })).catch((e) => console.warn("[telegram]", e.message));
});
