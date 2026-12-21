// The dev log as an RSS 2.0 feed: GET /devlog.xml, made from the same data/devlog.json as the page and /api/devlog, so a new
// entry is in the feed as soon as it is on the site. Entries carry a day and no time: the feed gives midnight UTC of that day.
const SITE = "https://miraifi.family";
const x = (s) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// the same as entryId() in public/js/page-devlog.js: the link opens the page at that entry
export const entryId = (e) => `${e.date}-${String(e.title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "")}`;
const day = (d) => (/^\d{4}-\d\d-\d\d$/.test(d || "") && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) ? new Date(`${d}T00:00:00Z`) : null);

export function devlogFeed(entries, max = 50) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e?.title && day(e.date)).slice(0, max);
  const items = list.map((e) => {
    const url = `${SITE}/devlog#${entryId(e)}`;
    const html = `<p>${x(e.body)}</p>${(e.details || []).length ? `<ul>${e.details.map((d) => `<li>${x(d)}</li>`).join("")}</ul>` : ""}`;
    return `<item><title>${x(e.title)}</title><link>${x(url)}</link><guid isPermaLink="true">${x(url)}</guid><pubDate>${day(e.date).toUTCString()}</pubDate>${(e.tags || []).map((t) => `<category>${x(t)}</category>`).join("")}<description>${x(html)}</description></item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>MIRAI dev log</title><link>${SITE}/devlog</link><description>What shipped on MIRAI, newest first: the app, the contracts, the API and security.</description><language>en</language><atom:link href="${SITE}/devlog.xml" rel="self" type="application/rss+xml"/>${list.length ? `<lastBuildDate>${day(list[0].date).toUTCString()}</lastBuildDate>` : ""}
${items.join("\n")}
</channel></rss>
`;
}
export const feedHeaders = { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", "access-control-allow-origin": "*" };
