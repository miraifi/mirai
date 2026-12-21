import { test } from "node:test"; import assert from "node:assert/strict";
import { cleanBadge, heyBadge } from "./hey-badge.mjs";
const OK = `<svg xmlns="http://www.w3.org/2000/svg" width="432"><image href="data:image/png;base64,AAAA"/><text>Shipping</text></svg>`;
const reply = (body, type = "image/svg+xml; charset=utf-8", ok = true) => async () => ({ ok, headers: new Map([["content-type", type]]), text: async () => body });
test("only a plain picture passes", () => {
  assert.ok(cleanBadge(OK));
  for (const bad of ["", "<html></html>", OK.replace("<text>", "<script>1</script><text>"), OK.replace("<text>", '<text onload="x()">'), OK.replace("data:image/png;base64,AAAA", "https://x.y/a.png"),
    OK.replace("<text>", "<foreignObject/><text>"), OK.replace("<text>", '<text fill="url(https://x.y/#a)">'), "<!DOCTYPE svg>" + OK, OK + " ".repeat(70000)]) assert.equal(cleanBadge(bad), false, bad.slice(0, 80));
});
test("plain label first, then the real one, kept while HEY is down, dropped after a day", async () => {
  let t = 1e12; assert.match(await heyBadge({ fetcher: async () => { throw new Error("down"); }, now: t }), /MIRAI on HEY Research Lab/);
  t += 400_000; assert.equal(await heyBadge({ fetcher: reply(OK), now: t }), OK);
  t += 7200_000; assert.equal(await heyBadge({ fetcher: reply("<html>", "text/html"), now: t }), OK);
  t += 25 * 3600_000; assert.match(await heyBadge({ fetcher: reply("", "text/plain", false), now: t }), /MIRAI on HEY/);
});
