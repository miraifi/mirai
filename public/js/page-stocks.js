import { M, fmt, api } from "/js/site.js";
import { stockLogo } from "/js/ui.js";
const { $, esc } = M;
const S = { d: null, room: null };

// "If the price falls": what a line, a default and a 20% drop mean for the tokens you would lock, at today's price.
// The same rules as StockVault3: line = value x loan-to-value, in $5 steps, at most the line limit; new loans are
// capped by value x loan-to-value at the new price; a default keeps tokens worth what was owed plus 20%.
const num = (v) => { const x = parseFloat(String(v || "").replace(",", ".")); return Number.isFinite(x) && x > 0 ? x : 0; };
const usd = (x) => fmt.usd(x, 2);
function fillCalc() {
  const d = S.d, sel = $("#cTok"); if (!d || !sel) return;
  const rows = d.rows.filter((r) => r.status === "open" && r.price != null);
  const have = [...sel.options].map((o) => o.value).join();
  if (have !== rows.map((r) => r.symbol).join()) {
    const keep = sel.value;
    sel.innerHTML = rows.map((r) => `<option value="${esc(r.symbol)}">${esc(r.symbol)} · ${esc(r.name)}</option>`).join("");
    if (rows.some((r) => r.symbol === keep)) sel.value = keep;
  }
  calc();
}
function calc() {
  const d = S.d, r = d && d.rows.find((x) => x.symbol === $("#cTok").value), out = $("#cOut");
  if (!r || r.price == null) return;
  const n = num($("#cAmt").value), ltv = r.ltv / 100, value = n * r.price, sym = esc(r.symbol);
  const own = Math.min(Math.floor((value * ltv) / 5) * 5, d.maxLine || 500);
  // the vault opens a line only as far as it has USDG free for it (StockVault3: min(value x LTV, line limit, free, week left))
  const room = S.room == null ? Infinity : Math.floor(S.room / 5) * 5, line = Math.min(own, room);
  const rows = [["Value today", usd(value)]];
  if (own >= 5 && room < own) rows.push(["Your tokens support", fmt.usd(own, 0)], ["Free in the vault now", usd(S.room)]);
  if (own < 5) { rows.push(["Line it opens", `$0 (the smallest line is $5)`, "warn"]); }
  else if (line < 5) { rows.push(["Line it opens", `$0 (the vault has no room for a new line now)`, "warn"]); }
  else {
    const want = num($("#cBor").value), b = want ? Math.min(want, line) : line;
    const owed = b * (1 + (d.feeBps30d || 100) / 1e4), keep = Math.min((owed * 1.2) / r.price, n), all = (owed * 1.2) / n;
    const tok = (x) => `${x.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${sym}`;
    const drop = Math.min(n * r.price * 0.8 * ltv, line);
    rows.push(["Line it opens", fmt.usd(line, 0)], ["You borrow", usd(b), want > line ? "warn" : ""], ["To repay after 30 days", usd(owed)],
      ["Next loan if the price drops 20%", usd(drop)],
      ["If not repaid, the vault keeps", tok(keep)], ["and returns", tok(n - keep)],
      ["A default takes every token under", `${usd(all)} (−${Math.round((1 - all / r.price) * 100)}%)`]);
  }
  out.innerHTML = rows.map(([k, v, c]) => `<dt>${k}</dt><dd${c ? ` class="${c}"` : ""}>${v}</dd>`).join("");
}
for (const id of ["#cTok", "#cAmt", "#cBor"]) $(id)?.addEventListener("input", calc);
async function load() {
  try {
    const [d, v] = await Promise.all([api("/api/stocks"), api("/api/stock3").catch(() => null)]);
    S.room = v && v.free != null && !v.breaker ? Number(v.free) / 1e6 : v?.breaker ? 0 : null;
    S.d = d; fillCalc();
    const open = d.rows.filter((r) => r.status === "open").length;
    $("#openN").textContent = `${open} of ${d.rows.length} tokens open`;
    if (!d.live) $("#tokNote").innerHTML = `Prices below are live from Chainlink on Robinhood Chain. Stock lines open when the stock vault contract goes live.`;
    $("#tokTbl tbody").innerHTML = d.rows.map((r) => `<tr><td><span class="tk">${stockLogo(r.symbol, 32)}<b class="pixel" style="letter-spacing:.04em">${esc(r.symbol)}</b></span></td><td class="muted">${esc(r.name)}</td><td class="r num">${r.price != null ? fmt.usd(r.price, 2) : "—"}</td><td class="r num">${r.ltv}% of value</td><td>${r.status === "open" ? `<span class="pill up"><i></i>${d.live ? "open" : "price ok"}</span>` : `<span class="pill down"><i></i>on hold</span> <span class="hint">${esc(r.reason)}</span>`}</td></tr>`).join("");
  } catch { $("#tokTbl tbody").innerHTML = `<tr><td colspan="5"><div class="empty"><b>Couldn't read the feeds</b>Trying again shortly.</div></td></tr>`; }
}
load(); setInterval(load, 60000);
