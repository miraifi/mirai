// Verify every stock token + Chainlink feed on Robinhood Chain; writes server/data/stock-feeds.json (verified only).
import { JsonRpcProvider, Contract } from "ethers";
import { readFileSync, writeFileSync } from "node:fs";
const p = new JsonRpcProvider("https://robinhood-rpc.publicnode.com", 4663, { staticNetwork: true });
const raw = JSON.parse(readFileSync("server/data/stock-feeds.raw.json", "utf8"));
const FEED = ["function description() view returns (string)", "function decimals() view returns (uint8)", "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"];
const TOK = ["function symbol() view returns (string)", "function decimals() view returns (uint8)"];
const ok = [];
for (const r of raw) {
  try {
    const f = new Contract(r.feed, FEED, p), t = new Contract(r.token, TOK, p);
    const [desc, fd, rd, sym, td] = await Promise.all([f.description(), f.decimals(), f.latestRoundData(), t.symbol(), t.decimals()]);
    const price = Number(rd[1]) / 10 ** Number(fd), age = Math.round(Date.now() / 1000 - Number(rd[3]));
    const match = Number(fd) === r.feedDecimals && Number(td) === r.decimals;
    console.log(r.symbol.padEnd(6), sym.padEnd(7), desc.padEnd(22), price.toFixed(2).padStart(9), `age ${Math.round(age / 3600)}h`, match ? "ok" : "MISMATCH");
    if (match) ok.push({ ...r, tokenSymbol: sym, feedDescription: desc });
  } catch (e) { console.log(r.symbol, "FAIL", e.shortMessage || e.message); }
}
writeFileSync("server/data/stock-feeds.json", JSON.stringify({ verifiedAt: new Date().toISOString(), chainId: 4663, stocks: ok }, null, 1));
console.log("verified", ok.length, "/", raw.length);
