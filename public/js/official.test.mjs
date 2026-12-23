// node --test public/js/official.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { checkOfficial } from "./official.js";
const ca = "0xaFe7689888198383ede618603B4a828eE7283E89", v = (s) => checkOfficial(s, { ca })?.verdict ?? null;
const all = (want, list) => test(want, () => { for (const s of list) assert.equal(v(s), want, s); });
all("ok", ["miraifi.family", "https://miraifi.family/", "http://www.miraifi.family/app#start", "MIRAIFI.FAMILY/links", " <https://miraifi.family/devlog> ", "https://x.com/MiraiFi", "x.com/miraifi/status/2134945081182605448", "https://twitter.com/MiraiFi?s=21",
  "https://t.me/miraiFi", "t.me/miraiFi/101/1484", "https://t.me/s/miraiFi", "t.me/MiraiFi_bot?start=1", "github.com/miraifi", "https://github.com/miraifi/mirai/blob/main/README.md", "https://www.npmjs.com/package/@miraifi/sdk", "https://www.npmjs.com/org/miraifi", "https://www.npmjs.com/~miraifi", "@MiraiFi", "@miraifi_bot", "@miraifi/mcp", ca, ca.toLowerCase(), `"${ca}",`]);
all("right", [`https://dexscreener.com/robinhood/${ca}`, "dexscreener.com/robinhood/0x6f68996786d55b218b2816dddffcaec4af82cf7be4867637ce17f2f501d0f630", `https://ponsfamily.com/launchpad/${ca.toLowerCase()}`, `https://gmgn.ai/robinhood/token/${ca}`, `https://fomo.family/tokens/robinhood/${ca}`, `https://robinhoodchain.blockscout.com/token/${ca}?tab=holders`]);
all("care", ["0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1", "https://dexscreener.com/robinhood/0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1", "https://ponsfamily.com/", "hello there", "javascript:alert(1)", "mirai", `https://dexscreener.com/robinhood/x?ca=${ca}`]);
all("no", ["https://miraifi.family@evil.com/claim", "https://miraifi.family.evil.com", "https://miraifi.family:8443/", "https://app.miraifi.family", "miraifi.app", "https://miraifi-family.com", "mirai-airdrop.xyz", "https://m1raifi.family", "https://mіraifi.family", "https://x.com/MiraiFi_", "https://x.com/MiraiFi0", "https://x.com/", "https://t.me/miraifi_support", "https://t.me/+AbCdEf", "https://t.me/miraiFі", "https://t.me/MiraiFi_bott",
  "https://github.com/miraifi-labs/mirai", "https://www.npmjs.com/package/miraifi", "https://www.npmjs.com/~miraifi-team", "https://www.npmjs.com/~miraifi/extra", "https://www.npmjs.com/package/@mirai/sdk", "@MiraiFi_support", "@mirai/sdk", "0xaFe7689888198383ede618603B4a828eE7283E8", ca + "00", "https://linktr.ee/miraifi", "https://x.com.miraifi.family.co/", "https://bit.ly/abc"]);
test("empty input says nothing", () => { for (const s of ["", "   ", null, undefined]) assert.equal(checkOfficial(s, { ca }), null); });
test("one changed character in the address is never ok", () => { for (let i = 2; i < 42; i++) { const c = ca[i].toLowerCase() === "0" ? "1" : "0"; assert.notEqual(v(ca.slice(0, i) + c + ca.slice(i + 1)), "ok"); } });
test("without a token address set, no address is called the token", () => assert.equal(checkOfficial(ca, {}).verdict, "care"));
test("a link that hides its host names the real one", () => { const r = checkOfficial("https://miraifi.family@evil.com/x", { ca }); assert.equal(r.host, "evil.com"); assert.ok(r.text.includes("{host}")); });
