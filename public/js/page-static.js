// Small pages: token symbol, cost table, FAQ — nothing that needs the chain.
import { M } from "/js/site.js";
const { $, $$, S } = M;
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));
const ct = $("#costTbl tbody");
if (ct) {
  const rows = [[50, 7], [100, 14], [250, 14], [500, 7], [500, 30]];
  ct.innerHTML = rows.map(([p, d]) => { const fee = (p * 0.01 * d) / 30; return `<tr><td class="num">$${p}</td><td>${d} days</td><td class="r num">$${fee.toFixed(2)}</td><td class="r num">$${(p + fee).toFixed(2)}</td></tr>`; }).join("");
}
