// Tiny page builder: public/src/<name>.html holds only <main>…</main> + front-matter; this wraps the shared <head>.
// node tools/page.mjs  → writes public/<name>.html for every source page.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
const SRC = new URL("../public/src/", import.meta.url).pathname, OUT = new URL("../public/", import.meta.url).pathname;
for (const f of readdirSync(SRC).filter((f) => f.endsWith(".html"))) {
  const raw = readFileSync(SRC + f, "utf8");
  const m = raw.match(/^<!--\s*([\s\S]*?)-->\n?/);
  const meta = Object.fromEntries((m ? m[1] : "").split("\n").map((l) => l.match(/^\s*(\w+):\s*(.*)$/)).filter(Boolean).map((x) => [x[1], x[2].trim()]));
  const body = m ? raw.slice(m[0].length) : raw;
  const css = (meta.css || "").split(",").map((s) => s.trim()).filter(Boolean).map((c) => `<link rel="stylesheet" href="/css/${c}.css">`).join("\n  ");
  const js = (meta.js || "").split(",").map((s) => s.trim()).filter(Boolean).map((j) => `<script type="module" src="/js/${j}.js"></script>`).join("\n  ");
  const title = meta.title || "MIRAI";
  const desc = meta.desc || "MIRAI lends USDG to ERC-8004 AI agents on Robinhood Chain. Every line stands on a backer's own money, and every repayment is a public block.";
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${desc}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="MIRAI">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${desc}">
  <meta property="og:url" content="https://miraifi.family${f === "index.html" ? "/" : "/" + f.replace(/\.html$/, "")}">
  <meta property="og:image" content="https://miraifi.family/img/og.jpg?v=2">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="@MiraiFi">
  <meta name="twitter:image" content="https://miraifi.family/img/og.jpg?v=2">
  <meta name="theme-color" content="#15140f">
  <script>var m;try{m=localStorage.getItem("mirai.mode")}catch(e){}if(m!=="light")document.documentElement.dataset.theme="dark"</script>
  <link rel="icon" href="/img/mark.svg" type="image/svg+xml">
  <link rel="alternate icon" href="/img/favicon-64.png" type="image/png">
  <link rel="apple-touch-icon" href="/img/apple-touch-icon.png">
  <link rel="preload" href="/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/pixelify-sans-400-700.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/chakra-petch-700.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/css/site.css">
  ${css}
  <script src="/config.js"></script>
  <script type="importmap">{"imports":{"three":"/vendor/three.module.js","three/addons/":"/vendor/jsm/"}}</script>
  <script type="module" src="/js/site.js"></script>
  ${js}
</head>
<body class="${meta.body || ""}">
${body.trim()}
</body>
</html>
`;
  writeFileSync(OUT + f, html);
  console.log("built", f);
}
