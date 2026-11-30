// Download OFL fonts from Google Fonts once and self-host them (latin woff2) — the live site never calls Google.
import { writeFileSync } from "node:fs";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const OUT = new URL("../public/fonts/", import.meta.url).pathname;
const FAM = process.argv.slice(2).length ? process.argv.slice(2).map((s) => s.split("|")) : [
  ["Pixelify Sans", "wght@400..700", "pixelify-sans"],
  ["Silkscreen", "wght@400;700", "silkscreen"],
  ["Jersey 10", "", "jersey-10"],
  ["Tiny5", "", "tiny5"],
  ["Doto", "wght@400..900", "doto"],
  ["Handjet", "wght@300..800", "handjet"],
  ["Sixtyfour", "", "sixtyfour"],
  ["Dela Gothic One", "", "dela-gothic-one"],
  ["Zen Dots", "", "zen-dots"],
  ["Bungee", "", "bungee"],
  ["Space Grotesk", "wght@400..700", "space-grotesk"],
  ["Chakra Petch", "wght@500;700", "chakra-petch"],
];
for (const [fam, axes, slug] of FAM) {
  const q = `${encodeURIComponent(fam).replace(/%20/g, "+")}${axes ? ":" + axes : ""}`;
  const css = await (await fetch(`https://fonts.googleapis.com/css2?family=${q}&display=swap`, { headers: { "user-agent": UA } })).text();
  const blocks = [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*@font-face\s*{([^}]+)}/g)];
  let n = 0;
  for (const [, subset, body] of blocks) {
    if (subset !== "latin") continue;
    const url = body.match(/url\(([^)]+)\)/)[1];
    const w = body.match(/font-weight:\s*([^;]+);/)[1].trim().replace(/\s+/g, "-");
    const name = `${slug}-${w}.woff2`;
    writeFileSync(OUT + name, Buffer.from(await (await fetch(url)).arrayBuffer()));
    console.log(name); n++;
  }
  if (!n) console.log("MISSING", fam);
}
