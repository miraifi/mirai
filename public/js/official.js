// Is this link, handle or address one of MIRAI's? A pure function, used by /links and by its test
// (public/js/official.test.mjs). It only knows the list below: anything else is "not one of ours".
// verdicts: "ok" (ours), "right" (run by others, but it opens the right token), "care" (cannot say yes), "no" (not ours).
const lc = (s) => String(s || "").toLowerCase();
const PAIR = "0x6f68996786d55b218b2816dddffcaec4af82cf7be4867637ce17f2f501d0f630"; // the $MIRAI pool on DEX Screener
const X = new Set(["miraifi"]), TG = new Set(["miraifi", "miraifi_bot"]);
const NPM = /^@miraifi\/[a-z0-9._-]+$/;
const VENUES = new Set(["dexscreener.com", "ponsfamily.com", "gmgn.ai", "fomo.family", "robinhoodchain.blockscout.com"]);
const r = (verdict, title, text, host = "") => ({ verdict, title, text, host }); // {host} in a text is the link's own host

export function checkOfficial(input, { ca = "" } = {}) {
  const raw = String(input || "").trim().replace(/^[<("'\s]+|[>)"'\s,;]+$/g, "");
  if (!raw) return null;
  const token = lc(ca);

  // an address on its own
  if (/^0x/i.test(raw) && !raw.includes("/")) {
    if (!/^0x[0-9a-f]{40}$/i.test(raw)) return r("no", "This is not a full address", "A contract or wallet address has 42 characters and starts with 0x. Copy the $MIRAI address from this page.");
    if (token && lc(raw) === token) return r("ok", "This is the $MIRAI token", "It matches the only $MIRAI address, character by character.");
    return r("care", "This is not the $MIRAI token", "MIRAI's other contracts are listed on the Protocol page. If this address is not there, it is not ours.");
  }
  // a handle or an npm package name
  if (raw.startsWith("@")) {
    const h = lc(raw);
    if (h === "@miraifi") return r("ok", "This is our name", "We use it on X and for the Telegram group. Open it from this page to be sure.");
    if (h === "@miraifi_bot") return r("ok", "This is our Telegram bot", "It is the only MIRAI bot.");
    if (NPM.test(h)) return r("ok", "This package name is ours", "Everything we publish on npm starts with @miraifi/.");
    return r("no", "This is not our account", "Our names are @MiraiFi on X and Telegram, and @MiraiFi_bot for the bot.");
  }
  // a link
  let u; const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/]*\.[^/]*:\d/.test(raw) ? raw : "https://" + raw.replace(/^\/\//, "");
  try { u = new URL(withScheme); } catch { return r("care", "We could not read that", "Paste a full link, a handle such as @MiraiFi, or an address that starts with 0x."); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) return r("care", "We could not read that", "Paste a full link, a handle such as @MiraiFi, or an address that starts with 0x.");
  const host = lc(u.hostname).replace(/\.$/, "").replace(/^www\./, "");
  if (u.username || u.password) return r("no", "This link hides where it goes", "It really opens {host}. Do not use it.", host);
  const parts = u.pathname.split("/").filter(Boolean).map(lc), first = parts[0] || "";
  const plain = !u.port;
  if (plain && host === "miraifi.family") return r("ok", "This is our site", "miraifi.family is the only MIRAI website.");
  if (plain && ["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"].includes(host)) return X.has(first) ? r("ok", "This is our X account", "@MiraiFi is the only MIRAI account on X.") : r("no", "This is not our X account", "Our only account on X is @MiraiFi.");
  if (plain && ["t.me", "telegram.me"].includes(host)) { const n = first === "s" ? parts[1] || "" : first; return TG.has(n) ? r("ok", n === "miraifi" ? "This is our Telegram group" : "This is our Telegram bot", "The group is t.me/miraiFi and the bot is @MiraiFi_bot. We have no others.") : r("no", "This is not our Telegram", "The group is t.me/miraiFi and the bot is @MiraiFi_bot. We have no others."); }
  if (plain && host === "github.com") return first === "miraifi" ? r("ok", "This is our GitHub", "All our public code is under github.com/miraifi.") : r("no", "This is not our GitHub", "All our public code is under github.com/miraifi.");
  if (plain && host === "npmjs.com") { const n = parts[0] === "package" ? parts.slice(1, 3).join("/") : ""; return NPM.test(n) || (parts[0] === "org" && parts[1] === "miraifi") || (parts[0] === "~miraifi" && parts.length === 1) ? r("ok", "This package is ours", "Everything we publish on npm starts with @miraifi/.") : r("no", "This is not our package", "Everything we publish on npm starts with @miraifi/."); }
  if (plain && VENUES.has(host)) {
    const hit = (token && parts.includes(token)) || (host === "dexscreener.com" && parts.includes(PAIR));
    return hit ? r("right", "It opens the right token", "{host} is run by others, not by MIRAI. The $MIRAI address in this link is correct.", host) : r("care", "It does not point to $MIRAI", "{host} is run by others, and the $MIRAI address is not in this link.", host);
  }
  if (/m[i1l]ra[i1l]/.test(host) || host.includes("xn--")) return r("no", "This is not our site", "{host} looks like our name, but our only site is miraifi.family. Do not connect a wallet there.", host);
  return r("no", "This is not one of ours", "It is not on our list. Treat it as unofficial, whoever sent it.");
}
