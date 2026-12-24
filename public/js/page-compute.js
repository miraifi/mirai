// Compute (/compute): the GPU price board from /api/compute/prices (two open datasets, see the note under the
// table), the lock-or-pay-as-you-go calculator, and what is live right now from /api/compute. Nothing is typed in:
// a model without a reading shows a dash, and the stage line says plainly what works today.
import { M, fmt, api } from "/js/site.js";
const { $, esc } = M;

const usd = (n) => (n == null ? "—" : n < 10 ? "$" + n.toFixed(n < 1 ? 3 : 2) : fmt.usd(n, 2));
const pct = (x) => (x == null ? "—" : `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}%`);
const ago = (ms) => (ms ? fmt.ago(ms / 1000) : "—");
let P = null, SER = [], T = { markupBps: 500, swapFeeBps: 500, terms: [{ days: 30, premiumBps: 200 }, { days: 90, premiumBps: 600 }, { days: 180, premiumBps: 1200 }] };
const locked = (price, days) => { const t = T.terms.find((x) => x.days === days) || T.terms[0]; return price * (10000 + T.markupBps + t.premiumBps) / 10000; };
// a series ends on a fixed date (its expiry), not a number of days after the buy: the board says which date
const until = (t) => new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const openSeries = (key) => SER.filter((s) => s.gpu === key && s.open).sort((a, b) => a.expiry - b.expiry);

function spark(hist) {
  if (!hist || hist.length < 2) return "";
  const v = hist.map((h) => h.price), lo = Math.min(...v), hi = Math.max(...v), W = 120, H = 30, pad = 3;
  const y = (p) => (hi === lo ? H / 2 : pad + (H - pad * 2) * (1 - (p - lo) / (hi - lo)));
  const d = v.map((p, i) => `${i ? "L" : "M"}${((i / (v.length - 1)) * W).toFixed(1)} ${y(p).toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily median over ${hist.length} days, from ${usd(lo)} to ${usd(hi)}"><path d="${d}"/></svg>`;
}

function table() {
  const mid = T.terms[Math.min(1, T.terms.length - 1)].days;
  $("#lockH").textContent = `Locked, ${mid}-day series`;
  $("#gpuTbl tbody").innerHTML = P.rows.map((r) => { const s = openSeries(r.key).find((x) => x.days === mid); return `<tr>
    <td><span class="g"><b>${esc(r.name)}</b>${r.lock ? "" : '<span class="tag">tracked</span>'}</span></td>
    <td class="r num">${usd(r.price)}${r.price != null && r.readings < 2 ? '<span class="src1" title="Only one of the two datasets has a reading right now">1 source</span>' : ""}</td>
    <td class="r num ${r.change30d > 0 ? "up" : r.change30d < 0 ? "dn" : ""}">${pct(r.change30d)}</td>
    <td class="range">${r.low30d != null ? `${usd(r.low30d)} – ${usd(r.high30d)}` : "—"}</td>
    <td class="sp">${spark(r.history)}</td>
    <td class="r num">${r.providers || "—"}</td>
    <td class="r num">${r.lock && (r.desk ?? r.price) != null ? usd(locked(r.desk ?? r.price, mid)) + (s ? `<div class="hint">until ${until(s.expiry)}</div>` : "") : "—"}</td>
    <td class="r">${r.lock ? `<a class="btn ghost" href="/app#compute/${esc(r.key)}">Lock</a>` : r.next ? '<span class="later soon">soon</span>' : '<span class="later">later</span>'}</td></tr>`; }).join("");
  const priced = P.rows.filter((r) => r.price != null).length, lockable = P.rows.filter((r) => r.lock).length;
  $("#sideH").textContent = `${priced} models priced, ${lockable} to lock`;
  $("#priceNote").textContent = `The middle of two open price datasets, read every hour. Last reading ${ago(P.updatedAt)}. No number on this board is typed in by hand.`;
}

// ── calculator ──
function calc() {
  const g = P?.rows.find((r) => r.key === $("#cGpu").value);
  const hours = +$("#cHours").value, months = +$("#cMonths").value, move = +$("#cMove").value / 100;
  $("#cHoursV").textContent = fmt.num(hours); $("#cMonthsV").textContent = months; $("#cMoveV").textContent = `${move > 0 ? "+" : ""}${Math.round(move * 100)}%`;
  if (!g || g.price == null) { ["#oPayg", "#oLock", "#oDiff"].forEach((k) => ($(k).textContent = "—")); return; }
  const total = hours * months;
  const payg = total * g.price * (1 + move / 2);            // the price moves evenly: the average is half the move
  // the shortest open series whose fixed end date is after the period, else the longest one there is
  const open = openSeries(g.key), s = open.find((x) => x.expiry >= Date.now() / 1000 + months * 30 * 86400) || null;
  const term = (s && T.terms.find((t) => t.days === s.days)) || T.terms.find((t) => t.days >= months * 30) || T.terms[T.terms.length - 1];
  const lock = total * locked(g.desk ?? g.price, term.days);
  const diff = lock - payg;
  $("#oPayg").textContent = fmt.usd(payg, 0); $("#oLock").textContent = fmt.usd(lock, 0);
  $("#oDiffK").textContent = diff > 0 ? "Locking costs more by" : "Locking saves";
  $("#oDiff").textContent = fmt.usd(Math.abs(diff), 0);
  $("#oDiffBox").classList.toggle("save", diff < 0);
  $("#oNote").textContent = `Pay as you go assumes the price moves evenly across the period. Locked uses ${usd(g.desk ?? g.price)} an hour (${g.deskFrom === "machine cost" ? "what a machine costs to rent, plus 10%" : "the market median"}), the ${T.markupBps / 100}% markup and the ${term.premiumBps / 100}% premium of the ${term.days}-day series${s ? `, whose hours last until ${until(s.expiry)}` : open.length ? `. No open series lasts the whole period: the longest ends ${until(open[open.length - 1].expiry)}` : ""}. An illustration, not a promise.`;
}
["#cGpu", "#cHours", "#cMonths", "#cMove"].forEach((k) => $(k).addEventListener("input", calc));

// ── what is live ──
function live(d) {
  const L = d.live, ex = M.S?.explorer || "";
  const set = (id, on, text, p) => { const b = $(id); b.textContent = text; b.classList.toggle("on", Boolean(on)); $(id + "P").innerHTML = p; };
  set("#lvPrices", L.prices && L.pricesFresh, L.prices ? (L.pricesFresh ? "Live" : "Stale") : "No reading yet", L.prices ? `Read ${ago(d.updatedAt)} from two open datasets.` : "Waiting for the first reading of the datasets.");
  set("#lvDesk", L.desk, L.desk ? "Live" : "Not deployed yet", L.desk ? `ComputeDesk ${ex ? `<a href="${esc(ex)}/address/${esc(d.desk)}" target="_blank" rel="noopener">${esc(fmt.short(d.desk))}</a>` : esc(fmt.short(d.desk))} on ${esc(M.S?.chainName || "Robinhood Chain")}.` : "The contract is written and tested. Until it is deployed no hours are sold and every quote is indicative.");
  set("#lvSess", L.sessions, L.sessions ? "Live" : "Not connected yet", L.sessions ? "Hours can be spent on a rented machine you reach over SSH, counted by the second, 10 minutes at least." : "No GPU provider is connected yet, so hours cannot be spent on a GPU today.");
  const t = d.totals;
  set("#lvRes", L.desk && t, L.desk && t ? fmt.usd(t.reserve, 2) : "—", L.desk && t ? `USDG held for ${fmt.num(Math.round(t.outstanding * 100) / 100)} hours outstanding.` : "The reserve shows here, per series, once hours are sold.");
  const stage = L.desk ? (L.sessions ? "Hour tokens and GPU sessions are live." : "Hour tokens are live. GPU sessions are not connected yet.") : "The price board is live. Hour tokens open when the contract is deployed.";
  $("#stage").innerHTML = `<i class="${L.prices ? "on" : ""}"></i><b>${stage}</b>`;
  if (d.series?.length) {
    $("#seriesWrap").hidden = false;
    $("#seriesTbl tbody").innerHTML = d.series.map((s) => `<tr><td><b>${esc(s.symbol)}</b></td><td class="num">${fmt.date(s.expiry)}</td><td class="r num">${fmt.num(Math.round(s.sold * 100) / 100)} h</td><td class="r num">${fmt.num(Math.round(s.outstanding * 100) / 100)} h</td><td class="r num">${fmt.usd(s.reserve, 2)}</td><td class="r num">${s.coverageBps == null ? "—" : (s.coverageBps / 100).toFixed(0) + "%"}</td></tr>`).join("");
  }
}

function words() {
  const t = T.terms;
  $("#sideTerms").textContent = t.map((x) => x.days).join(" · ") + " days";
  $("#sideMarkup").textContent = T.markupBps / 100 + "%";
  $("#faqPrice").textContent = `What a machine with that GPU costs us to rent right now, plus 10% for the minutes a session does not count (the machine starting and its GPU test), plus a ${T.markupBps / 100}% markup, plus a premium for the expiry: ${t.map((x) => `${x.premiumBps / 100}% for ${x.days} days`).join(", ")}. The board's Today column is the market median, for comparison. The contract shows the exact figure before you sign.`;
  $("#faqSwap").textContent = `After the expiry date any unused hour can be swapped back to USDG at that day's posted price less ${T.swapFeeBps / 100}%, never more than the series' average price paid before markup. The swap stays open for ${T.swapWindowDays || 180} days after expiry; after that the series' reserve can be released and its hours pay nothing. Before expiry you can send the tokens to anyone.`;
}

async function load(first) {
  try {
    const [p, d] = await Promise.all([api("/api/compute/prices"), api("/api/compute")]);
    P = p; T = d.terms || T; SER = d.series || [];
    table(); words(); live(d);
    if (first) {
      const sel = $("#cGpu");
      sel.innerHTML = P.rows.filter((r) => r.lock).map((r) => `<option value="${esc(r.key)}">${esc(r.name)}</option>`).join("");
      const want = new URLSearchParams(location.search).get("gpu");
      sel.value = [...sel.options].some((o) => o.value === want) ? want : "h100";
    }
    calc();
  } catch {
    if (first) $("#gpuTbl tbody").innerHTML = `<tr><td colspan="8"><div class="empty"><b>Couldn't read the prices</b>Trying again shortly.</div></td></tr>`;
  }
}
document.querySelectorAll("[data-origin]").forEach((el) => (el.textContent = location.origin));
load(true);
setInterval(() => load(false), 120000);
