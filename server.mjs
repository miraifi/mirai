// MIRAI — site + API. `npm run serve` → http://127.0.0.1:9320
// PUBLIC=1 hides every work page (/_ref, /_fonts, /_concepts, /_dev …) behind a 404.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { initApi, handleApi } from "./server/api.mjs";
import { isMcpRequest, handleMcpHttp } from "./server/mcp-http.mjs";
import { publicConfig } from "./server/config.mjs";
import { initLab, handleLab } from "./server/lab/index.mjs";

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
  ".mp4": "video/mp4", ".webm": "video/webm", ".glb": "model/gltf-binary", ".ico": "image/x-icon", ".md": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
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
  "/roadmap": "/roadmap.html",
  "/fees": "/fees.html",
  "/links": "/links.html",
  "/check": "/check.html",
  "/start": "/start.html",
  "/go": "/go.html",
  "/app": "/app.html",
  "/work": "/work.html",
  "/compute": "/compute.html",
  "/guide": "/guide.html",
  "/x402": "/x402.html",
  "/x402/merchants": "/x402-merchants.html",
  "/x402-merchants": "/x402-merchants.html",
  "/x402/agents": "/x402-agents.html",
  "/x402-agents": "/x402-agents.html",
  "/lab": "/lab.html",
  "/privacy": "/privacy.html",
  "/terms": "/terms.html",
};

function csp(path, data) {
  if (!path.endsWith(".html")) return "frame-ancestors 'self'";
  const hashes = [...data.toString("utf8").matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);
  // phone wallets through WalletConnect (public/js/wc.js): its relay, wallet list and images, and the chain RPC that the
  // WalletConnect provider reads through; the app may also open inside Telegram Web (web.telegram.org frames Mini Apps)
  const wc = { connect: "https://*.walletconnect.org https://*.walletconnect.com wss://*.walletconnect.org wss://*.walletconnect.com https://*.web3modal.org https://*.web3modal.com https://*.reown.com https://robinhood-rpc.publicnode.com",
    img: "https://*.walletconnect.org https://*.walletconnect.com https://*.web3modal.org https://*.web3modal.com https://*.reown.com",
    frame: "https://verify.walletconnect.org https://verify.walletconnect.com" };
  const ancestors = !PUBLIC ? "frame-ancestors 'self'" : MINI_APP.has(path) ? "frame-ancestors 'self' https://web.telegram.org" : "frame-ancestors 'none'";
  return [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(" ")}`.trim(), "worker-src 'self' blob:",
    `connect-src 'self' blob: ${wc.connect}`, `img-src 'self' data: blob: ${wc.img}`, "style-src 'self' 'unsafe-inline'", "font-src 'self' https://fonts.reown.com",
    `frame-src ${wc.frame}`, "object-src 'none'", "base-uri 'none'", "form-action 'self'", ancestors,
  ].join("; ");
}
// pages that open as the Telegram Mini App: Telegram Web shows them in a frame, so they may be framed by web.telegram.org only
const MINI_APP = new Set(["/app.html"]);

const headers = (type, path, data) => ({
  "content-type": type,
  "cache-control": /\.(html|js|mjs|css|json)$/.test(path) ? "no-cache" : "public, max-age=3600",
  "x-content-type-options": "nosniff",
  ...(PUBLIC && !MINI_APP.has(path) ? { "x-frame-options": "DENY" } : {}),
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": csp(path, data),
});

await initApi({ dataDir: process.env.DATA_DIR || join(HERE, "data"), root: HERE });
await initLab(process.env.DATA_DIR || join(HERE, "data"));   // MIRAI Lab (testnet): /lab/api/*, /lab/openapi.json, /lab/mcp

async function notFound(req, res) {
  const page = await readFile(join(ROOT, "404.html")).catch(() => null);
  if (page) { res.writeHead(404, headers(TYPES[".html"], "/404.html", page)); res.end(req.method === "HEAD" ? undefined : page); }
  else res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
}

async function sendFile(req, res, file, path) {
  try {
    if (!(await stat(file)).isFile()) throw 0;
    const data = await readFile(file);
    const type = TYPES[extname(file)] || "application/octet-stream";
    // byte ranges: Safari needs them to play (and every browser to seek) video
    const range = /^video\//.test(type) && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (range) {
      const size = data.length;
      let start = range[1] === "" ? size - Number(range[2] || 0) : Number(range[1]);
      let end = range[1] === "" || range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
      if (!(start >= 0) || start > end || start >= size) { res.writeHead(416, { "content-range": `bytes */${size}` }); res.end(); return; }
      const part = data.subarray(start, end + 1);
      res.writeHead(206, { ...headers(type, path, part), "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": part.length });
      res.end(req.method === "HEAD" ? undefined : part);
      return;
    }
    res.writeHead(200, { ...headers(type, path, data), ...(/^video\//.test(type) ? { "accept-ranges": "bytes" } : {}) });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch { await notFound(req, res); }
}

async function serve(req, res) {
  const url = new URL(req.url, "http://x");
  if (isMcpRequest(req, url)) return handleMcpHttp(req, res, { port: PORT });
  if (await handleLab(req, res, url)) return;
  if (await handleApi(req, res, url)) return;
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Bad request"); return; }

  if (path === "/config.js") {
    const body = `window.SITE=${JSON.stringify(publicConfig(!PUBLIC))};`;
    res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  if (/^\/abi\/[A-Za-z]+\d?\.json$/.test(path)) return sendFile(req, res, join(HERE, "contracts", path), path);
  if (/^\/agent\/\d{1,9}$/.test(path)) path = "/agent";
  if (/^\/lab[/-]84(5[89]|6[0-7])$/.test(path)) path = `/lab-${path.slice(5)}.html`;   // /lab/8460 and /lab-8460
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

  // /go and /start now live inside the app; the app maps their old #tabs to its sections
  if (/^\/(go|start)(\/|\.html)?$/.test(path)) { res.writeHead(302, { location: `/app?from=${path.replace(/\.html$/, "").replace(/\W/g, "")}`, "cache-control": "no-store" }); res.end(); return; }
  // /verify and /roadmap are named in posts: the contracts and their checks live on /protocol, the roadmap on the guide
  if (/^\/(verify|proof)\/?$/.test(path)) { res.writeHead(302, { location: "/protocol#addresses", "cache-control": "no-store" }); res.end(); return; }
  if (path.length > 1 && path.endsWith("/") && ROUTES[path.slice(0, -1)]) path = path.slice(0, -1);
  path = ROUTES[path] || path;
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
  return sendFile(req, res, file, path);
}

// A background read that fails (an RPC refusing the connection) with nobody waiting for it is logged, not fatal: without
// this, node stops the whole site. Errors thrown outside a promise still stop it, and systemd starts it again.
process.on("unhandledRejection", (e) => {
  const why = e?.shortMessage || e?.message || e?.errors?.[0]?.message || e?.code || String(e);
  console.warn("[unhandled]", why, "\n" + String(e?.stack || "").split("\n").slice(1, 6).join("\n"));
});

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
