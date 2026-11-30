// A small server for testing the lab alone: the lab API and MCP (handleLab) plus the static pages in public/.
// Not used in production (server.mjs mounts handleLab there). Run: LAB_LOCAL=1 PORT=9350 node server/lab/test-server.mjs
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { join, normalize, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { initLab, handleLab } from "./index.mjs";
import { publicConfig } from "../config.mjs";

const ROOT = fileURLToPath(new URL("../../public/", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

export async function startTestServer({ port = Number(process.env.PORT || 9350), dataDir } = {}) {
  await initLab(dataDir || fileURLToPath(new URL("../../data-local/", import.meta.url)));
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (await handleLab(req, res, url)) return;
      if (url.pathname === "/config.js") { res.writeHead(200, { "content-type": TYPES[".js"] }); res.end(`window.SITE=${JSON.stringify(publicConfig(true))};`); return; }
      let path = url.pathname === "/lab" ? "/lab.html" : /^\/lab\/(\d{4})$/.test(url.pathname) ? `/lab-${url.pathname.slice(5)}.html` : url.pathname;
      if (path.endsWith("/")) path += "index.html";
      const file = normalize(join(ROOT, decodeURIComponent(path)));
      if (!file.startsWith(ROOT) || !(await stat(file).catch(() => null))?.isFile()) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
      res.end(await readFile(file));
    } catch (e) { res.writeHead(500).end(String(e?.message || e)); }
  });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  return srv;
}

if (import.meta.url === `file://${process.argv[1]}`) startTestServer().then(() => console.log(`lab test server on http://127.0.0.1:${process.env.PORT || 9350}`));
