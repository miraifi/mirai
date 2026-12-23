// The app's Compute section: lock GPU hours in USDG at today's price, see the hour tokens a wallet holds, start a GPU
// session with them, send them on, or swap them back after expiry. Everything is read from /api/compute (the open
// price board and the ComputeDesk contract) and from the contract itself for the exact quote. What is not live yet is
// said in place: without the contract the quote is indicative and nothing can be bought; without a GPU provider hours
// can be held, sent and swapped back, but not spent on a GPU.
// Compute on credit: the lock can be paid with USDG drawn from one of the wallet's agents' lines. It is the pool's own
// borrow, then the usual approval and buy, signed in one run of steps; the loan is an ordinary one on the agent's record.
import * as g from "/js/go-v2.js";
import { I, HELM, nfmt, segInd } from "/js/app-ui.js";
import { DESK_ABI, HOUR_ABI, DESK_WHY } from "/js/compute-abi.js";
const M = window.MIRAI;
const { $, $$, esc, S, wallet, api, toast } = M;
const { ethers } = g;
const WAD = 10n ** 18n;
const IFACE = new ethers.Interface(DESK_ABI);
const usd = (n) => (n == null ? "—" : "$" + (n < 10 ? n.toFixed(n < 1 ? 3 : 2) : nfmt(n, 2)));
const hrs = (n) => `${nfmt(n, n % 1 ? 2 : 0)} h`;
const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const desk = async (write) => new ethers.Contract(D.desk, DESK_ABI, write ? await g.connect() : g.reader());
let D = null, st = { gpu: "h100", days: 90, quote: null, seq: 0, timer: null, poll: null, pay: "wallet", term: 7 };
const V2 = g.V2;

// a refusal of the desk in plain words (the step runner shows the message of whatever is thrown)
async function plain(fn) {
  try { return await fn(); }
  catch (e) {
    for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.info?.error?.data?.data]) {
      if (typeof d !== "string") continue;
      try { const p = IFACE.parseError(d); if (p && DESK_WHY[p.name]) throw new Error(DESK_WHY[p.name]); } catch (x) { if (x.message && Object.values(DESK_WHY).includes(x.message)) throw x; }
    }
    if (e?.revert?.name && DESK_WHY[e.revert.name]) throw new Error(DESK_WHY[e.revert.name]);
    throw e;
  }
}
const toWad = (s) => { const t = String(s ?? "").trim(); if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error("Give the hours as a number, e.g. 10 or 2.5."); return ethers.parseUnits(t, 18); };

export async function render(main, ctx, parts) {
  main.innerHTML = `<div class="empty"><b>Reading the GPU prices…</b></div>`;
  try { D = await api("/api/compute"); }
  catch { main.innerHTML = `<div class="empty"><b>Compute can't be read right now</b>Try again in a moment.</div>`; return; }
  const want = parts.find((p) => D.gpus.some((x) => x.key === p && x.lock));
  if (want) st.gpu = want;
  if (!D.gpus.some((x) => x.key === st.gpu && x.lock)) st.gpu = D.gpus.find((x) => x.lock)?.key || "";
  if (!D.terms.terms.some((t) => t.days === st.days)) st.days = D.terms.terms[0]?.days;
  const L = D.live;
  const notice = L.desk
    ? (L.sessions ? "" : `<p class="go-ok notice">${I("info")}<span>Hour tokens are live. GPU sessions are not connected yet: hours you buy now can be held, sent and swapped back after expiry, and spent on a GPU once sessions open.</span></p>`)
    : `<div class="go-why notice">${I("warn")}<div><p>Compute's contract is not deployed yet, so no hours are sold. The prices below are live and the quote is indicative: it shows what a lock would cost at today's price.</p></div></div>`;
  main.innerHTML = `${notice}
    <div class="app-stats cp-top">${D.gpus.filter((x) => x.lock).map((x) => `<div><span class="k">${esc(x.name)} today</span><b>${usd(x.price)}<small class="cp-per">/hr</small></b><span class="cp-chg ${x.change30d > 0 ? "up" : x.change30d < 0 ? "dn" : ""}">${x.change30d == null ? "" : `${x.change30d > 0 ? "+" : ""}${(x.change30d * 100).toFixed(1)}% in 30 days`}</span></div>`).join("")}
      <div id="cpRes"><span class="k">Reserve held</span><b>${D.totals ? usd(D.totals.reserve) : "—"}</b><span class="cp-chg">${D.totals ? `${hrs(D.totals.outstanding)} outstanding` : "shows once hours are sold"}</span></div></div>
    <section class="card cp-rent" aria-label="Rent a GPU now" id="rentBox"></section>
    <div class="fgrid">
      <section class="card" aria-label="Lock hours" id="buyBox"></section>
      <div class="fcol">
        <section class="card" aria-label="Your hours" id="mineBox"></section>
        <section class="card" aria-label="How it works"><div class="card-h"><h2>How a lock works</h2><a class="link" href="/compute">The Compute page</a></div>
          <div class="cb cp-how"><p><b>1.</b> You pay today's price plus a ${D.terms.markupBps / 100}% markup and the premium of the expiry you pick.</p><p><b>2.</b> Hour tokens land in this wallet. One token is one hour on that GPU.</p><p><b>3.</b> A session counts only the seconds the machine ran, 10 minutes at least; the rest returns to the wallet.</p><p><b>4.</b> After expiry, unused hours swap back to USDG at that day's price less ${D.terms.swapFeeBps / 100}%, never above the series' average price paid before markup, for ${D.terms.swapWindowDays || 180} days after expiry.</p></div></section>
      </div>
    </div>`;
  rentBox(ctx);
  buyBox(ctx);
  mine(ctx); watchTops();
}

// ── rent now: one flow from paying to a running machine. It spends hours this wallet already holds for that GPU (the
// soonest expiry that covers the job), or buys what is missing in the shortest open series; then it puts the hours in
// escrow, and the holder signs in and gives the SSH key (askKey), as for any session. Time is counted by the second
// once the machine's GPU has passed its test; whatever is not used comes back to the wallet as hour tokens.
function rentBox(ctx) {
  const box = $("#rentBox"), gpus = D.gpus.filter((x) => x.lock);
  if (!box) return;
  if (!D.live.desk || !D.live.sessions || !gpus.length) { box.hidden = true; return; }
  const R = { gpu: gpus.some((x) => x.key === st.gpu) ? st.gpu : gpus[0].key, seq: 0, timer: null, plan: null };
  box.innerHTML = `<div class="card-h"><h2>Rent a GPU now</h2><div class="seg" role="tablist" aria-label="GPU" id="rentSeg"><span class="ind"></span>${gpus.map((x) => `<button type="button" role="tab" data-rgpu="${esc(x.key)}" aria-selected="${x.key === R.gpu}">${esc(x.name.replace(" 80GB", ""))}</button>`).join("")}</div></div>
    <div class="cb">
      <p class="note">Pay once and the machine starts, with SSH and Jupyter. Time is counted by the second, 10 minutes at least; stop it when the job is done and the hours you did not use come back to your wallet.</p>
      <div class="cp-rent-row"><div class="field"><label for="rHours">Hours</label><input class="input" id="rHours" inputmode="decimal" autocomplete="off" value="1"></div><button class="btn primary" type="button" id="rGo">Rent now</button></div>
      <p class="quote wait" id="rQuote" aria-live="polite"></p>
    </div>`;
  const seg = $("#rentSeg", box), inp = $("#rHours", box), go = $("#rGo", box), out = $("#rQuote", box);
  const name = () => D.gpus.find((x) => x.key === R.gpu)?.name || "GPU";
  const say = (t, bad = false) => { out.textContent = t; out.className = bad ? "quote off" : "quote"; };
  const paint = (instant) => { $$("[data-rgpu]", seg).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.rgpu === R.gpu))); segInd(seg, $(`[data-rgpu="${R.gpu}"]`, seg), instant); };
  // what this rent would take: hours held for this GPU first, else a buy in the shortest series that outlasts the job
  async function plan() {
    const wad = toWad(inp.value), now = g.nowS(), need = Math.ceil(Number(ethers.formatUnits(wad, 18)) * 3600) + 86400;
    const gpuOf = (id) => D.series.find((x) => x.id === id)?.gpu;
    let held = [];
    if (wallet.connected) { const H = await api(`/api/compute/hours?addr=${wallet.address}`); held = H.tokens.filter((t) => !t.expired && t.expiry > now + need && gpuOf(t.series) === R.gpu).sort((a, b) => a.expiry - b.expiry); }
    const enough = held.find((t) => BigInt(t.raw) >= wad);
    if (enough) return { wad, series: D.series.find((x) => x.id === enough.series), buy: 0n, cost: 0n, have: BigInt(enough.raw) };
    const s = D.series.filter((x) => x.gpu === R.gpu && x.open && x.expiry > now + need).sort((a, b) => a.expiry - b.expiry)[0];
    if (!s) throw new Error(`No ${name()} hours are on sale right now.`);
    const have = BigInt(held.find((t) => t.series === s.id)?.raw || 0), buy = wad - have;
    let cost, per;
    if (wallet.connected) [cost, per] = await (await desk()).quote(s.id, buy);
    else { const j = await api(`/api/compute/quote?${new URLSearchParams({ gpu: R.gpu, hours: ethers.formatUnits(buy, 18), days: String(s.days) })}`); cost = ethers.parseUnits(j.cost.toFixed(6), 6); per = ethers.parseUnits(j.pricePerHour.toFixed(6), 6); }
    return { wad, series: s, buy, cost, per, have };
  }
  const edit = (delay = 350) => {
    clearTimeout(R.timer); R.plan = null; go.disabled = true; out.className = "quote wait"; out.textContent = "Getting the price…";
    R.timer = setTimeout(async () => {
      const my = ++R.seq; let p;
      try { p = await plan(); } catch (x) { if (my === R.seq) say(x.message, true); return; }
      if (my !== R.seq) return;
      R.plan = p; go.disabled = false;
      const h = hrs(Number(ethers.formatUnits(p.wad, 18)));
      if (p.buy === 0n) return say(`You already hold ${h} of ${p.series.symbol}: nothing to pay, they go straight into the session.`);
      say(`${hrs(Number(ethers.formatUnits(p.buy, 18)))} at ${usd(Number(ethers.formatUnits(p.per, 6)))}/hr: ${g.usdg(p.cost)}${p.have > 0n ? `, plus ${hrs(Number(ethers.formatUnits(p.have, 18)))} you already hold` : ""}. Unused time stays yours as ${p.series.symbol} until ${day(p.series.expiry)}.`);
    }, delay);
  };
  seg.onclick = (e) => { const b = e.target.closest("[data-rgpu]"); if (!b) return; R.gpu = b.dataset.rgpu; paint(); edit(0); };
  inp.oninput = () => edit();
  go.onclick = async () => {
    if (!wallet.connected) { await wallet.connect().catch(() => {}); return edit(0); }
    const p = R.plan; if (!p) return;
    const h = hrs(Number(ethers.formatUnits(p.wad, 18))), maxCost = p.cost + p.cost / 100n, list = [];
    if (p.buy > 0n) list.push(
      g.approveStep(S.contracts.usdg, D.desk, maxCost, { body: `Lets the Compute contract take at most ${g.usdg(maxCost)} from your wallet, for the buy only.` }),
      { title: "Buy the hours", body: "The contract takes the USDG and mints the hour tokens to this wallet. If the price moved more than 1% the buy is refused and nothing is paid.", run: (c) => plain(async () => c.tx(await desk(true), "buy", [p.series.id, p.buy, maxCost, wallet.address, -1n])) });
    list.push({ title: "Put the hours in escrow", body: "They stay in the contract while the machine runs. The time used is burned when the session ends and the rest comes back to this wallet.",
      run: (c) => plain(async () => { const rc = await c.tx(await desk(true), "start", [p.series.id, p.wad]); for (const l of rc.logs || []) { try { const ev = IFACE.parseLog(l); if (ev?.name === "SessionStarted") c.data.session = String(ev.args.sessionId); } catch {} } return rc; }) });
    const r = await g.steps({ title: `Rent ${h} of ${name()}`, intro: p.buy > 0n ? `You pay ${g.usdg(p.cost)} now. Next you give the SSH key the machine should accept.` : "Next you give the SSH key the machine should accept.", list });
    if (!r.ok || r.data.failed) return;
    ctx.readBalances?.(); D = await api("/api/compute").catch(() => D); edit(0);
    if (r.data.session != null) askKey(r.data.session, () => mine(ctx)); else mine(ctx);
  };
  paint(true); edit(0);
}

// ── lock hours
function buyBox(ctx) {
  const box = $("#buyBox"), L = D.live;
  const gpus = D.gpus.filter((x) => x.lock), terms = D.terms.terms;
  const agents = (ctx.agents || []).filter((a) => !a.isSponsor);
  const P = ctx.params, minLoan = P ? Number(P.minLoan) / 1e6 : 5;
  const credit = agents.filter((a) => a.line > 0 && !a.defaulted && (a.available || 0) >= minLoan);   // agents whose line can pay
  if (!credit.length || !L.desk) st.pay = "wallet";
  const loTerm = P ? Number(P.minTerm) / 86400 : 1, hiTerm = P ? Number(P.maxTerm) / 86400 : 30;
  const termDays = [1, 3, 7, 14, 21, 30].filter((d) => d >= loTerm && d <= hiTerm);
  if (!termDays.includes(st.term)) st.term = termDays.includes(7) ? 7 : termDays[0];
  box.innerHTML = `<div class="card-h"><h2>Lock GPU hours</h2><div class="seg" role="tablist" aria-label="GPU" id="gpuSeg"><span class="ind"></span>${gpus.map((x) => `<button type="button" role="tab" data-gpu="${esc(x.key)}" aria-selected="${x.key === st.gpu}">${esc(x.name.replace(" 80GB", ""))}</button>`).join("")}</div></div>${D.gpus.some((x) => x.next && !x.lock) ? `<p class="cp-soonl"><small>Soon</small><span>${D.gpus.filter((x) => x.next && !x.lock).map((x) => `<b>${esc(x.name)}</b>`).join(" · ")}</span></p>` : ""}
    <div class="cb">
      <div class="leg leg-in"><div class="leg-top"><label for="cpHours">Hours</label><span class="mono" id="cpBal"></span></div><div class="leg-mid"><input class="amt" id="cpHours" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="10" aria-describedby="cpMsg"><span class="tokc"><span class="t">${I("cal")}</span><span id="cpSym">hours</span></span></div></div>
      <div class="slip cp-terms"><span>They last</span><div class="seg" role="group" aria-label="Expiry" id="termSeg"><span class="ind"></span>${terms.map((t) => `<button type="button" data-days="${t.days}" aria-pressed="${t.days === st.days}">${t.days} days</button>`).join("")}</div></div>
      ${credit.length && L.desk ? `<div class="slip cp-terms"><span>Pay from</span><div class="seg" role="group" aria-label="Pay from" id="paySeg"><span class="ind"></span><button type="button" data-pay="wallet" aria-pressed="${st.pay === "wallet"}">This wallet</button><button type="button" data-pay="line" aria-pressed="${st.pay === "line"}">An agent's line</button></div></div>` : ""}
      <div id="cpWho">${agents.length ? `<div class="slip cp-terms" id="cpForRow"><span>For agent</span><select class="input cp-sel" id="cpAgent" aria-label="Agent this buy is for"><option value="-1">none (just this wallet)</option>${agents.map((a) => `<option value="${a.id}">#${a.id} ${esc(a.name || "")}</option>`).join("")}</select></div>` : ""}
      ${credit.length ? `<div class="slip cp-terms" id="cpLineRow" hidden><span>Line of</span><select class="input cp-sel" id="cpLineAgent" aria-label="Agent whose line pays">${credit.map((a) => `<option value="${a.id}">#${a.id} ${esc(a.name || "")} · ${usd(a.available)} free</option>`).join("")}</select></div>
      <div class="slip cp-terms" id="cpTermRow" hidden><span>Repay within</span><select class="input cp-sel" id="cpTerm" aria-label="Loan term">${termDays.map((d) => `<option value="${d}" ${d === st.term ? "selected" : ""}>${d} day${d === 1 ? "" : "s"}</option>`).join("")}</select></div>` : ""}</div>
      <div class="quote off" id="cpQuote" aria-live="polite">
        <div class="qrow"><span>${I("tag")}GPU price today</span><b id="qMkt">—</b></div>
        <div class="qrow"><span>${I("pct")}Markup and expiry premium</span><b id="qAdd">—</b></div>
        <div class="qrow"><span>${I("lock")}Your locked price</span><b id="qPer">—</b></div>
        <div class="qrow"><span>${I("cal")}Hours expire</span><b id="qExp">—</b></div>
        <div class="qrow"><span>${I("usdg")}You pay</span><b id="qCost">—</b></div>
        <div class="qrow cp-credit" hidden><span>${I("borrow")}Borrowed on the line</span><b id="qLoan">—</b></div>
        <div class="qrow cp-credit" hidden><span>${I("pct")}Loan fee, fixed now</span><b id="qFee">—</b></div>
        <div class="qrow cp-credit" hidden><span>${I("repay")}Repay by</span><b id="qDue">—</b></div>
      </div>
      <p class="qmsg" id="cpMsg">Type the hours to see what they cost.</p>
      <button class="btn btn-p btn-lg swap-go mag" type="button" id="cpGo" disabled>${I("lock")}<span>${L.desk ? "Lock hours" : "Opens when the contract is deployed"}</span></button>
      <p class="fine">${L.desk ? "Your wallet shows the approval and the buy before you sign. Nothing moves until you confirm. The USDG behind every hour stays in the contract as that series' reserve." : "No hours are sold until the contract is deployed. The figures above follow today's price."}</p>
    </div>`;
  const hoursIn = $("#cpHours", box), go = $("#cpGo", box), quote = $("#cpQuote", box), gpuSeg = $("#gpuSeg", box), termSeg = $("#termSeg", box), paySeg = $("#paySeg", box);
  const onLine = () => st.pay === "line" && credit.length > 0;
  const lineAgent = () => credit.find((a) => a.id === Number($("#cpLineAgent", box)?.value)) || credit[0];
  const msg = (t, warn) => { const m = $("#cpMsg", box); m.textContent = t; m.className = "qmsg" + (warn ? " warn" : ""); };
  const series = () => D.series.find((s) => s.gpu === st.gpu && s.days === st.days && s.open) || null;
  const clear = () => { st.quote = null; ["#qMkt", "#qAdd", "#qPer", "#qExp", "#qCost", "#qLoan", "#qFee", "#qDue"].forEach((k) => ($(k, box).textContent = "—")); };
  // only the expiries this GPU has a series open for (all of them before the contract is live)
  const has = (d) => !L.desk || D.series.some((s) => s.gpu === st.gpu && s.days === d && s.open);
  const paint = (instant) => {
    if (!has(st.days)) st.days = (terms.find((t) => has(t.days)) || terms[0]).days;
    $$("[data-days]", termSeg).forEach((b) => (b.hidden = !has(+b.dataset.days)));
    $$("[data-gpu]", gpuSeg).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.gpu === st.gpu)));
    $$("[data-days]", termSeg).forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.days === st.days)));
    segInd(gpuSeg, $(`[data-gpu="${st.gpu}"]`, gpuSeg), instant); segInd(termSeg, $(`[data-days="${st.days}"]`, termSeg), instant);
    if (paySeg) { $$("[data-pay]", paySeg).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.pay === st.pay))); segInd(paySeg, $(`[data-pay="${st.pay}"]`, paySeg), instant); }
    const ln = onLine();
    for (const [sel, show] of [["#cpForRow", !ln], ["#cpLineRow", ln], ["#cpTermRow", ln]]) { const el = $(sel, box); if (el) el.hidden = !show; }
    $$(".cp-credit", box).forEach((el) => (el.hidden = !ln));
    const s = series();
    $("#cpSym", box).textContent = s ? s.symbol : "hours";
    left();
  };
  function edit(delay = 350) {
    st.seq++; clearTimeout(st.timer); go.disabled = true; clear();
    const raw = hoursIn.value.trim();
    if (!raw) { quote.className = "quote off"; return msg("Type the hours to see what they cost."); }
    let wad; try { wad = toWad(raw); } catch (e) { quote.className = "quote off"; return msg(e.message, true); }
    if (wad < WAD / 60n) { quote.className = "quote off"; return msg(DESK_WHY.BelowMinimum, true); }
    quote.className = "quote wait"; msg("Getting the price…");
    st.timer = setTimeout(() => getQuote(wad), delay);
  }
  async function getQuote(wad) {
    const seq = ++st.seq, gpu = D.gpus.find((x) => x.key === st.gpu), term = D.terms.terms.find((t) => t.days === st.days), s = series();
    const hours = Number(ethers.formatUnits(wad, 18));
    let q;
    try {
      if (D.live.desk && s && wallet.connected) {
        const [cost, per] = await (await desk()).quote(s.id, wad);
        const posted = D.posted.find((p) => p.gpu === st.gpu);
        q = { onchain: true, series: s, wad, cost, per: Number(ethers.formatUnits(per, 6)), market: posted?.price ?? gpu.price, fresh: posted?.fresh !== false };
      } else {
        const j = await api(`/api/compute/quote?${new URLSearchParams({ gpu: st.gpu, hours: String(hours), days: String(st.days) })}`);
        q = { onchain: false, series: s, wad, cost: ethers.parseUnits(j.cost.toFixed(6), 6), per: j.pricePerHour, market: j.market, fresh: true };
      }
    } catch (e) { if (seq !== st.seq) return; quote.className = "quote off"; return msg(e.body?.error ? e.body.error[0].toUpperCase() + e.body.error.slice(1) + "." : "No price right now. Try again in a moment.", true); }
    if (seq !== st.seq) return;
    // paying from a line: the loan is the cost with the buy's 1% guard, rounded up to a cent, never under the smallest loan
    if (onLine() && q.onchain) {
      const a = lineAgent(), term = BigInt(st.term * 86400);
      const maxCost = q.cost + q.cost / 100n;
      let amt = ((maxCost + 9_999n) / 10_000n) * 10_000n;
      if (P && amt < BigInt(P.minLoan)) amt = BigInt(P.minLoan);
      let fee = 0n, prem = 0n;
      try { [fee, prem] = await (await g.lens()).quoteFee(a.id, amt, term); } catch {}
      if (seq !== st.seq) return;
      q.credit = { agent: a.id, amt, fee: fee + prem, term, maxCost, avail: a.available || 0 };
    }
    st.quote = q;
    $("#qMkt", box).textContent = `${usd(q.market)} / hr`;
    $("#qAdd", box).textContent = `+${D.terms.markupBps / 100}% and +${(s ? s.premiumBps : term.premiumBps) / 100}%`;
    $("#qPer", box).textContent = `${usd(q.per)} / hr`;
    $("#qExp", box).textContent = s ? day(s.expiry) : `${st.days} days after the series opens`;
    $("#qCost", box).textContent = q.credit ? `${g.usdg(q.cost)} from the loan` : g.usdg(q.cost);
    if (q.credit) {
      $("#qLoan", box).textContent = `${g.usdg(q.credit.amt)} on #${q.credit.agent}`;
      $("#qFee", box).textContent = g.usdg(q.credit.fee);
      $("#qDue", box).textContent = `${g.usdg(q.credit.amt + q.credit.fee)} by ${day(g.nowS() + st.term * 86400)}`;
    }
    quote.className = "quote";
    if (!D.live.desk) return msg("Indicative: nothing can be bought until the contract is deployed.");
    if (!s) return msg("No series is open for this GPU and expiry right now.", true);
    if (!q.fresh) return msg(DESK_WHY.PriceStale, true);
    if (hours > s.cap - s.sold + 1e-9) return msg(DESK_WHY.CapExceeded, true);
    if (!wallet.connected) { go.disabled = false; $("span", go).textContent = "Connect a wallet"; return msg("Connect a wallet to lock these hours."); }
    if (q.credit) {
      if (P && q.credit.amt > BigInt(P.maxLoan)) return msg(`One loan is at most ${g.usdg(P.maxLoan)}. Lock fewer hours, or pay from this wallet.`, true);
      if (Number(q.credit.amt) / 1e6 > q.credit.avail + 1e-9) return msg(`Agent #${q.credit.agent}'s line has ${usd(q.credit.avail)} free; this needs a ${g.usdg(q.credit.amt)} loan.`, true);
      $("span", go).textContent = "Borrow and lock"; go.disabled = false;
      const rest = q.credit.amt - q.cost;
      return msg(`${hrs(hours)} of ${esc(gpu.name)} at ${usd(q.per)} an hour, paid with a ${g.usdg(q.credit.amt)} loan on agent #${q.credit.agent}'s line.${rest > q.cost / 100n + 10_000n ? ` The smallest loan is ${g.usdg(P?.minLoan ?? 5_000_000n)}, so about ${g.usdg(rest)} stays in this wallet.` : ""}`);
    }
    if (ctx.bal && q.cost > ctx.bal.usdg) return msg(`This wallet holds ${g.usdg(ctx.bal.usdg)}; the lock costs ${g.usdg(q.cost)}. Add USDG in Funds first${credit.length ? ", or pay from an agent's line" : ""}.`, true);
    $("span", go).textContent = "Lock hours"; go.disabled = false;
    msg(`${hrs(hours)} of ${esc(gpu.name)} at ${usd(q.per)} an hour, yours until ${day(s.expiry)}.`);
  }
  gpuSeg.onclick = (e) => { const b = e.target.closest("[data-gpu]"); if (!b) return; st.gpu = b.dataset.gpu; history.replaceState(null, "", `#compute/${st.gpu}`); paint(); edit(0); };
  termSeg.onclick = (e) => { const b = e.target.closest("[data-days]"); if (!b) return; st.days = +b.dataset.days; paint(); edit(0); };
  hoursIn.oninput = () => edit();
  if (paySeg) paySeg.onclick = (e) => { const b = e.target.closest("[data-pay]"); if (!b) return; st.pay = b.dataset.pay; paint(); edit(0); };
  const la = $("#cpLineAgent", box), tm = $("#cpTerm", box);
  if (la) la.onchange = () => edit(0);
  if (tm) tm.onchange = () => { st.term = Number(tm.value); edit(0); };
  go.onclick = async () => {
    if (!wallet.connected) { await wallet.connect().catch(() => {}); return; }
    const q = st.quote; if (!q?.onchain || !q.series) return;
    const maxCost = q.cost + q.cost / 100n;            // a 1% guard: the buy is refused if the price moved up more than that
    if (q.credit) return onCredit(q, maxCost);
    const agentId = BigInt($("#cpAgent", box)?.value ?? -1);
    const r = await g.steps({
      title: `Lock ${hrs(Number(ethers.formatUnits(q.wad, 18)))} of ${D.gpus.find((x) => x.key === q.series.gpu)?.name || "GPU"}`,
      intro: `${esc(q.series.symbol)}, expiring ${day(q.series.expiry)}. You pay ${g.usdg(q.cost)} now; the hours are yours to use, send or swap back after expiry.`,
      list: [
        g.approveStep(S.contracts.usdg, D.desk, maxCost, { body: `Lets the Compute contract take at most ${g.usdg(maxCost)} from your wallet, for the buy only.` }),
        { title: "Buy the hours", body: "The contract takes the USDG and mints the hour tokens to this wallet.", run: (c) => plain(async () => c.tx(await desk(true), "buy", [q.series.id, q.wad, maxCost, wallet.address, agentId])) },
      ],
    });
    if (r.ok && !r.data.failed) { toast("Hours locked"); hoursIn.value = ""; ctx.readBalances?.(); D = await api("/api/compute").catch(() => D); paint(true); edit(0); mine(ctx); }
  };
  // Compute on credit: borrow on the agent's line to this wallet, approve, buy; then, if the owner keeps a plan on
  // AutoRepay, mark the loan so it is repaid before it is due
  async function onCredit(q, maxCost) {
    const c = q.credit, id = c.agent, gpuName = D.gpus.find((x) => x.key === q.series.gpu)?.name || "GPU", wh = hrs(Number(ethers.formatUnits(q.wad, 18)));
    const list = [
      { title: `Borrow ${g.usdg(c.amt)} on agent #${id}'s line`, body: `The pool sends ${g.usdg(c.amt)} to this wallet. The fee, ${g.usdg(c.fee)}, is fixed now; repay ${g.usdg(c.amt + c.fee)} within ${st.term} day${st.term === 1 ? "" : "s"}. The loan is agent #${id}'s and shows on its public record.`,
        run: async (cx) => g.takeLoan(cx, id, c.amt, c.term, wallet.address) },
      g.approveStep(S.contracts.usdg, D.desk, maxCost, { body: `Lets the Compute contract take at most ${g.usdg(maxCost)} from your wallet, for the buy only.` }),
      { title: `Buy ${wh} of ${gpuName}`, body: "The contract takes the USDG and mints the hour tokens to this wallet, tagged to the agent. If the price moved more than 1% the buy is refused: the borrowed USDG stays in this wallet and you can buy again or repay.", run: (cx) => plain(async () => cx.tx(await desk(true), "buy", [q.series.id, q.wad, maxCost, wallet.address, BigInt(id)])) },
    ];
    if (V2.autoRepay) {
      try {
        const ar = await g.v2("autoRepay"), [plan, ep] = await Promise.all([ar.planOf(id, 0), ar.epochsOf(id)]);
        if (plan.on && g.same(plan.funder, wallet.address) && g.same(plan.owner, wallet.address) && Number(plan.epoch) === Number(ep.ownerEpoch)) {
          list.push({
            title: "Mark the loan for Repay on time",
            body: `Your owner plan on AutoRepay repays the loans you mark, in the hours before they are due, from your wallet: at most ${g.usdg(plan.capPerLoan)} a loan. It makes an on-time repayment likely, not certain.`,
            skip: async (cx) => (cx.data.loanId == null ? "No loan id came back, so there is nothing to mark." : c.amt + c.fee > BigInt(plan.capPerLoan) ? `This loan owes more than the plan's cap per loan (${g.usdg(plan.capPerLoan)}). Raise the cap in Repay on time, or repay it by hand.` : false),
            run: async (cx) => cx.tx(await g.v2("autoRepay", true), "cover", [cx.data.loanId]),
          });
        }
      } catch {}
    }
    const r = await g.steps({
      title: `Lock ${wh} of ${gpuName} on credit`,
      intro: `${esc(q.series.symbol)}, expiring ${day(q.series.expiry)}, paid with a loan on agent #${id}'s line. Your wallet shows every step before you sign.`,
      list,
      after: `<p class="fine">Repay the loan from Borrow in the app before it is due${V2.autoRepay ? ", or let a Repay on time plan do it" : ""}.</p>`,
    });
    if (r.ok && !r.data.failed) { toast("Hours locked on credit"); hoursIn.value = ""; ctx.readBalances?.(); D = await api("/api/compute").catch(() => D); paint(true); edit(0); mine(ctx); }
    if (r.data?.loanId != null) setTimeout(() => ctx.refresh(), 1500);   // the line is drawn, even when the buy after it was refused: read what is left of it
  }
  requestAnimationFrame(() => paint(true));
}

// ── your hours and sessions
function tops() {
  const el = document.getElementById("cpRes");
  if (!el || !D?.totals) return;
  el.querySelector("b").textContent = usd(D.totals.reserve);
  el.querySelector(".cp-chg").textContent = `${hrs(D.totals.outstanding)} outstanding`;
}
// what is left of the picked series, as last read
function left() {
  const el = document.getElementById("cpBal"), s = D.series.find((x) => x.gpu === st.gpu && x.days === st.days && x.open);
  if (el) el.textContent = s ? `${hrs(Math.max(0, s.cap - s.sold))} left in this series` : "";
}
function watchTops() {
  clearInterval(st.tops);
  st.tops = setInterval(async () => {
    if (!document.getElementById("cpRes")) return clearInterval(st.tops);
    if (document.hidden) return;
    try { const n = await api("/api/compute"); D = { ...D, totals: n.totals, series: n.series }; tops(); left(); } catch {}
  }, 30_000);
}
async function mine(ctx) {
  tops();
  const box = $("#mineBox"); if (!box) return;
  const head = `<div class="card-h"><h2>Your hours</h2></div>`;
  if (!D.live.desk) { box.innerHTML = `${head}<div class="cb"><p class="cp-empty">Hour tokens show here once the contract is deployed and you hold some.</p></div>`; return; }
  if (!wallet.connected) { box.innerHTML = `${head}<div class="cb"><p class="cp-empty">Connect a wallet to see the hours it holds.</p></div>`; return; }
  box.innerHTML = `${head}<div class="cb"><p class="cp-empty">Reading your hours…</p></div>`;
  let H; try { H = await api(`/api/compute/hours?addr=${wallet.address}`); } catch { box.innerHTML = `${head}<div class="cb"><p class="cp-empty">Your hours can't be read right now.</p></div>`; return; }
  const now = g.nowS();
  const rows = H.tokens.map((t) => `<div class="go-row"><div><b>${hrs(t.hours)} <span class="cp-sym">${esc(t.symbol)}</span></b><small>${esc(t.gpuName)} · ${t.expired ? `expired ${day(t.expiry)} · swap back before ${day(t.sweepAt)}` : `good until ${day(t.expiry)}`}</small></div>
    <div class="input-row">${t.expired ? `<button class="btn" type="button" data-swap="${t.series}">Swap back</button>` : D.live.sessions ? `<button class="btn" type="button" data-start="${t.series}">Start a session</button>` : ""}<button class="btn ghost" type="button" data-send="${t.series}">Send</button></div></div>`).join("");
  // each open session: what the session service is doing with it, and for a running one (once signed in) how to reach it
  const details = await Promise.all(H.sessions.map(async (x) => {
    const t = savedToken(x.id);
    if (!t || !D.live.sessions) return null;
    try { return await api(`/api/compute/session?id=${x.id}&token=${t}`); } catch { return null; }
  }));
  const sess = H.sessions.map((x, i) => {
    const v = details[i], state = v?.state || x.service?.state || "new", late = now >= x.reclaimAt;
    const line = state === "running" ? `running · ${dur(v || x.service, "used")} used${v ? ` · ${dur(v, "left")} left` : ""}`
      : state === "launching" ? (v?.checking ? "testing the GPU, time is not counted yet" : "the machine is starting (a few minutes)")
      : state === "closing" ? "closing: the machine is released and the hours are settled"
      : late ? "not settled in time" : D.live.sessions ? "hours in escrow, no machine rented yet" : `started ${g.when(x.startedAt)}`;
    const ssh = state === "running" ? (v?.ssh?.command
      ? `<div class="cp-ssh"><code>${esc(v.ssh.command)}</code><button class="btn ghost" type="button" data-cmd="${esc(v.ssh.command)}">${I("copy")}Copy</button></div>`
      : `<div class="cp-ssh"><button class="btn ghost" type="button" data-show="${x.id}">Show how to connect</button></div>`) : "";
    // Jupyter listens on the machine's 127.0.0.1 only: an SSH tunnel brings it to this computer, with the session's token
    const tun = state === "running" && v?.jupyter && v?.ssh?.host ? `ssh -N -L 8888:127.0.0.1:${v.jupyter.port} -p ${v.ssh.port} ${v.ssh.user || "root"}@${v.ssh.host}` : "";
    const jup = tun ? `<div class="cp-ssh"><code>${esc(tun)}</code><button class="btn ghost" type="button" data-cmd="${esc(tun)}">${I("copy")}Copy</button></div><small class="cp-why">Jupyter: run that line, then open <a class="link" href="${esc(`http://localhost:8888/lab?token=${v.jupyter.token}`)}" target="_blank" rel="noopener">localhost:8888</a>. The link holds this session's token. Jupyter can take a minute or two after the machine is up.</small>` : "";
    const btns = late && state !== "running" && state !== "closing" ? `<button class="btn" type="button" data-reclaim="${x.id}">Take the hours back</button>`
      : !D.live.sessions ? ""
      : state === "new" ? `<button class="btn" type="button" data-launch="${x.id}">Launch GPU</button><button class="btn ghost" type="button" data-stop="${x.id}" data-word="Cancel">Cancel</button>`
      : state === "launching" ? `<button class="btn" type="button" disabled>Starting…</button><button class="btn ghost" type="button" data-stop="${x.id}" data-word="Cancel" data-starting="1">Cancel</button>`
      : state === "running" ? `<button class="btn" type="button" data-stop="${x.id}" data-word="Stop">Stop and settle</button>` : "";
    return `<div class="go-row cp-sess"><div><b>Session #${x.id} · ${hrs(x.hours)} of ${esc(x.gpuName)}</b><small>${esc(line)}${late ? "" : ` · time limit ${g.rel(x.reclaimAt)}`}</small>${v?.why || x.service?.why ? `<small class="cp-why">${esc(v?.why || x.service.why)}</small>` : ""}${ssh}${jup}</div>
    <div class="input-row">${btns}</div></div>`;
  }).join("");
  clearTimeout(st.poll);
  if (D.live.sessions && H.sessions.some((x, i) => ["launching", "running", "closing"].includes(details[i]?.state || x.service?.state))) st.poll = setTimeout(() => { if (document.body.contains(box) && !document.querySelector(".modal")) mine(ctx); else if (document.body.contains(box)) st.poll = setTimeout(() => mine(ctx), 10000); }, 10000);
  box.innerHTML = `${head}<div class="cb">${rows ? `<div class="go-rows">${rows}</div>` : `<p class="cp-empty">This wallet holds no hour tokens yet.</p>`}${sess ? `<h3 class="cp-h3">Open sessions</h3><div class="go-rows">${sess}</div>` : ""}
    ${H.tokens.some((t) => !t.expired) && !D.live.sessions ? `<p class="hint" style="margin-top:10px">GPU sessions are not connected yet. Until they are, hours can be held, sent, and swapped back after expiry.</p>` : ""}</div>`;
  const tok = (id) => H.tokens.find((t) => t.series === Number(id));
  const done = async (r, text) => { if (r.ok && !r.data.failed) { toast(text); D = await api("/api/compute").catch(() => D); mine(ctx); } };
  box.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.cmd) return M.copy(b.dataset.cmd, "Command copied");
    if (b.dataset.show) { try { await sessionToken(b.dataset.show); } catch (x) { toast(x.message); } return mine(ctx); }
    if (b.dataset.launch) return askKey(b.dataset.launch, () => mine(ctx));
    if (b.dataset.stop) {
      const id = b.dataset.stop, stop = b.dataset.word === "Stop";
      if (!(await sure(stop ? `Stop session #${id}?` : `Cancel session #${id}?`, stop ? "The machine is released at once and cannot be resumed. The time it ran is settled, by the second with 10 minutes at least; everything else returns to this wallet." : (b.dataset.starting ? "The machine is starting and is usually up within a few minutes. " : "") + "Nothing is counted. Every hour in escrow returns to this wallet.", stop ? "Stop and settle" : "Cancel the session"))) return;
      b.disabled = true; b.textContent = stop ? "Settling…" : "Cancelling…";
      try { const v = await withToken(id, (token) => post("/api/compute/session/stop", { sessionId: Number(id), token })); toast(v.state === "settled" ? `Settled: ${dur(v, "used")} used, the rest is back in your wallet` : v.state === "cancelled" ? "Cancelled: every hour is back in your wallet" : "Closing the session…"); }
      catch (x) { toast(x.message); }
      D = await api("/api/compute").catch(() => D); return mine(ctx);
    }
    if (b.dataset.reclaim) return done(await g.steps({ title: `Take back session #${b.dataset.reclaim}`, list: [{ title: "Return the escrowed hours", body: "The session was never settled, so every hour goes back to this wallet.", run: (c) => plain(async () => c.tx(await desk(true), "reclaim", [b.dataset.reclaim])) }] }), "Hours returned");
    const t = tok(b.dataset.send ?? b.dataset.swap ?? b.dataset.start); if (!t) return;
    if (b.dataset.send != null) return ask({ title: `Send ${esc(t.symbol)}`, note: `You hold ${hrs(t.hours)}. The hours keep their expiry, ${day(t.expiry)}.`, to: true, max: t,
      run: async (wad, to) => done(await g.steps({ title: `Send ${hrs(Number(ethers.formatUnits(wad, 18)))} ${t.symbol}`, intro: `To ${esc(to)}.`, list: [{ title: "Send the hour tokens", run: async (c) => c.tx(new ethers.Contract(t.token, HOUR_ABI, await g.connect()), "transfer", [to, wad]) }] }), "Hours sent") });
    if (b.dataset.swap != null) return ask({ title: `Swap ${esc(t.symbol)} back to USDG`, note: `You hold ${hrs(t.hours)}, expired ${day(t.expiry)}. The contract pays that day's market price less ${D.terms.swapFeeBps / 100}%, never above the series' average price paid before markup. Swap before ${day(t.sweepAt)}: after that day this series' reserve can be released and its hours pay nothing.`, max: t,
      quote: async (wad) => { const [pay] = await (await desk()).swapQuote(t.series, wad); return pay; },
      run: async (wad, _to, pay) => done(await g.steps({ title: `Swap back ${hrs(Number(ethers.formatUnits(wad, 18)))} ${t.symbol}`, intro: `You receive about ${g.usdg(pay)}.`, list: [{ title: "Swap the hours back", body: "The hours are burned and the USDG comes from the series' reserve.", run: (c) => plain(async () => c.tx(await desk(true), "swapBack", [t.series, wad, pay - pay / 100n])) }] }), "Swapped back") });
    if (b.dataset.start != null) return ask({ title: `Start a session on ${esc(t.gpuName)}`, note: `You hold ${hrs(t.hours)}. The hours you put in are held in escrow; the time used, counted by the second with 10 minutes at least, is burned when the session ends and the rest returns.`, max: t,
      run: async (wad) => done(await g.steps({ title: `Start a session with ${hrs(Number(ethers.formatUnits(wad, 18)))}`, list: [{ title: "Put the hours in escrow", run: (c) => plain(async () => c.tx(await desk(true), "start", [t.series, wad])) }] }), "Session started") });
  };
}

// ── the machine behind a session. The session service acts only for the wallet that started the session: it signs one
// plain message (no transaction), and the token it gets back stays in this browser.
const mins = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`);
// time used or left: by the second when the session service counts seconds, else by the minute
const dur = (o, k) => { const s = o?.[k + "Seconds"]; if (s == null) return mins(o?.[k + "Minutes"] ?? 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return h ? `${h} h ${m} min` : m ? `${m} min ${x} s` : `${x} s`; };
const tokKey = (id) => `mirai.compute.session.${D.chainId}.${D.desk}.${id}`;
const savedToken = (id) => { try { return localStorage.getItem(tokKey(id)); } catch { return null; } };
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "The session service did not answer. Your hours are safe on the contract."), { status: r.status });
  return j;
}
async function sessionToken(id, fresh = false) {
  if (!fresh) { const t = savedToken(id); if (t) return t; }
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const sig = await (await g.connect()).signMessage(`MIRAI Compute session\nsession: ${id}\nwallet: ${wallet.address.toLowerCase()}\nexpiry: ${expiry}`);
  const r = await post("/api/compute/session/open", { sessionId: Number(id), expiry, sig });
  try { localStorage.setItem(tokKey(id), r.token); } catch {}
  return r.token;
}
async function withToken(id, fn) {
  try { return await fn(await sessionToken(id)); }
  catch (e) { if (e.status !== 401) throw e; return fn(await sessionToken(id, true)); }
}
const sure = (title, note, word) => new Promise((res) => {
  const m = M.modal(`<h3>${esc(title)}</h3><p class="note">${esc(note)}</p><div class="input-row" style="margin-top:14px"><button class="btn primary" type="button" data-ok>${esc(word)}</button><button class="btn ghost" type="button" data-close>Keep it</button></div>`);
  m.addEventListener("click", (e) => { if (e.target.closest("[data-ok]")) { m.remove(); res(true); } else if (e.target.closest("[data-close]")) { m.remove(); res(false); } });
});
// ask for the SSH public key the machine should accept, then rent it
function askKey(id, after) {
  let last = ""; try { last = localStorage.getItem("mirai.compute.sshkey") || ""; } catch {}
  const m = M.modal(`<h3>Launch the GPU for session #${esc(id)}</h3>
    <p class="note">Paste the SSH <b>public</b> key the machine should accept (the line in <code>~/.ssh/id_ed25519.pub</code>). You sign one message to prove the session is yours; no transaction. Time counts, by the second, only while the machine runs, 10 minutes at least, and you can stop at any time.</p>
    <div class="field"><label for="kKey">SSH public key</label><textarea class="input cp-key" id="kKey" rows="3" spellcheck="false" autocomplete="off" placeholder="ssh-ed25519 AAAA… you@laptop">${esc(last)}</textarea></div>
    <p class="go-why" id="kWhy" hidden></p>
    <div class="input-row" style="margin-top:14px"><button class="btn primary" type="button" data-ok>Launch GPU</button><button class="btn ghost" type="button" data-close>Cancel</button></div>`);
  const why = $("#kWhy", m), ok = $("[data-ok]", m);
  m.addEventListener("click", async (e) => {
    if (e.target.closest("[data-close]")) return m.remove();
    if (!e.target.closest("[data-ok]") || ok.disabled) return;
    const sshKey = $("#kKey", m).value.trim().replace(/\s*\n\s*/g, "");
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+|sk-[a-z0-9-]+@openssh\.com) [A-Za-z0-9+/]{40,}={0,3}( .{0,100})?$/.test(sshKey)) return g.refuse(why, /PRIVATE KEY/.test(sshKey) ? "That is a private key. Paste the public one (the .pub file)." : "Paste one SSH public key line, starting with ssh-ed25519 or ssh-rsa.");
    ok.disabled = true; ok.textContent = "Renting the machine…";
    try {
      await withToken(id, (token) => post("/api/compute/session/launch", { sessionId: Number(id), token, sshKey }));
      try { localStorage.setItem("mirai.compute.sshkey", sshKey); } catch {}
      m.remove(); toast("The machine is starting"); after();
    } catch (x) { ok.disabled = false; ok.textContent = "Launch GPU"; g.refuse(why, x.message); }
  });
  $("#kKey", m).focus();
}

// a small form in a modal: hours (with Max), optionally a recipient, optionally a live payout quote
function ask({ title, note, to = false, max, quote, run }) {
  const m = M.modal(`<h3>${title}</h3><p class="note">${note}</p>
    <div class="field"><label for="aHours">Hours</label><div class="input-row"><input class="input" id="aHours" inputmode="decimal" autocomplete="off" placeholder="1"><button class="btn ghost" type="button" data-max>Max</button></div></div>
    ${to ? `<div class="field" style="margin-top:12px"><label for="aTo">To (address)</label><input class="input" id="aTo" autocomplete="off" spellcheck="false" placeholder="0x…"></div>` : ""}
    <p class="go-why" id="aWhy" hidden></p>${quote ? `<p class="note" id="aPay" aria-live="polite"></p>` : ""}
    <div class="input-row" style="margin-top:14px"><button class="btn primary" type="button" data-ok>Continue</button><button class="btn ghost" type="button" data-close>Cancel</button></div>`);
  const inp = $("#aHours", m), why = $("#aWhy", m);
  let pay = null, seq = 0, all = "";                      // `all`: the text Max put in the box, which stands for the whole balance
  const read = () => { if (all && inp.value === all) return BigInt(max.raw); const wad = toWad(inp.value); if (wad <= 0n) throw new Error("Give the hours."); if (wad > BigInt(max.raw)) throw new Error(DESK_WHY.InsufficientHours); return wad; };
  const refresh = async () => { if (!quote) return; const my = ++seq; pay = null; try { const p = await quote(read()); if (my === seq) { pay = p; $("#aPay", m).textContent = `You receive about ${g.usdg(p)}.`; } } catch { if (my === seq) $("#aPay", m).textContent = ""; } };
  inp.oninput = () => { g.refuse(why, ""); refresh(); };
  m.addEventListener("click", async (e) => {
    if (e.target.closest("[data-close]")) return m.remove();
    if (e.target.closest("[data-max]")) { all = inp.value = ethers.formatUnits(BigInt(max.raw) - (BigInt(max.raw) % 10n ** 12n), 18).replace(/\.0$/, ""); return refresh(); }
    if (!e.target.closest("[data-ok]")) return;
    let wad, addr = "";
    try { wad = read(); } catch (x) { return g.refuse(why, x.message); }
    if (to) { addr = $("#aTo", m).value.trim(); if (!g.addrOk(addr)) return g.refuse(why, "Give the recipient's address (0x and 40 characters)."); if (g.same(addr, wallet.address)) return g.refuse(why, "That is this wallet."); addr = ethers.getAddress(addr); }
    if (quote && pay == null) { await refresh(); if (pay == null) return g.refuse(why, "No payout quote right now. Try again in a moment."); }
    if (quote && pay === 0n) return g.refuse(why, "Nothing would be paid for these hours right now.");
    m.remove();
    run(wad, addr, pay);
  });
  inp.focus();
}
