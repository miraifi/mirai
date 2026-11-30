import { M, fmt, api } from "/js/site.js";
import { stockLogo } from "/js/ui.js";
const { $, esc } = M;
async function load() {
  try {
    const d = await api("/api/stocks");
    const open = d.rows.filter((r) => r.status === "open").length;
    $("#openN").textContent = `${open} of ${d.rows.length} tokens open`;
    if (!d.live) $("#tokNote").innerHTML = `Prices below are live from Chainlink on Robinhood Chain. Stock lines open when the stock vault contract goes live.`;
    $("#tokTbl tbody").innerHTML = d.rows.map((r) => `<tr><td><span class="tk">${stockLogo(r.symbol, 32)}<b class="pixel" style="letter-spacing:.04em">${esc(r.symbol)}</b></span></td><td class="muted">${esc(r.name)}</td><td class="r num">${r.price != null ? fmt.usd(r.price, 2) : "—"}</td><td class="r num">${r.ltv}% of value</td><td>${r.status === "open" ? `<span class="pill up"><i></i>${d.live ? "open" : "price ok"}</span>` : `<span class="pill down"><i></i>on hold</span> <span class="hint">${esc(r.reason)}</span>`}</td></tr>`).join("");
  } catch { $("#tokTbl tbody").innerHTML = `<tr><td colspan="5"><div class="empty"><b>Couldn't read the feeds</b>Trying again shortly.</div></td></tr>`; }
}
load(); setInterval(load, 60000);
