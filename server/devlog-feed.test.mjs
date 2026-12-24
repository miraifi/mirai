import { test } from "node:test"; import assert from "node:assert/strict"; import { existsSync, readFileSync } from "node:fs";
import { devlogFeed, entryId } from "./devlog-feed.mjs";
test("escapes text, skips broken entries, one item each", () => {
  const f = devlogFeed([{ date: "2026-12-21", title: 'A <b> & "c"', body: "x < y & z", details: ["<script>1</script>"], tags: ["a&b"] }, { date: "soon", title: "no day" }, { date: "2026-12-20" }, null]);
  assert.equal(f.match(/<item>/g).length, 1); assert.ok(!f.includes("<script>") && !f.includes("<b>")); assert.match(f, /<pubDate>Mon, 21 Dec 2026 00:00:00 GMT<\/pubDate>/); assert.match(f, /#2026-12-21-a-b-c</);
  assert.match(devlogFeed("junk"), /<\/rss>/);
});
const LOG = new URL("../data/devlog.json", import.meta.url);   // not in the public copy
test("the page builds the same entry ids, and every entry has its own", { skip: !existsSync(LOG) }, () => {
  const src = readFileSync(new URL("../public/js/page-devlog.js", import.meta.url), "utf8").match(/const entryId = (.*);\n/)[1], page = new Function(`return ${src}`)();
  const log = JSON.parse(readFileSync(LOG, "utf8")); const ids = log.map(entryId);
  assert.deepEqual(log.map(page), ids); assert.equal(new Set(ids).size, ids.length); assert.equal(devlogFeed(log).match(/<item>/g).length, Math.min(log.length, 50)); // the feed keeps the newest 50
});
