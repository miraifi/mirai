// The app's Funds section: the wallet's ETH (gas) and USDG on the chain, with plain warnings when either is short of
// the next step; starter gas for a first agent (server/drip, when the server runs it); swap ETH <-> USDG on Robinhood
// Chain through LI.FI (quoted by the server at /api/swap/quote, sent from the user's own wallet); and how to bring
// funds in from another chain.
import * as g from "/js/go-v2.js";
import { dripMessage } from "/js/app-drip-msg.js";
import { RM, gsap, I, HELM, nfmt, segInd } from "/js/app-ui.js";
import { balancesCard } from "/js/app-overview.js";
const M = window.MIRAI;
const { $, $$, esc, S, wallet, api, toast } = M;
const { ethers } = g;
export const LOW_GAS = 20_000_000_000_000n;   // 0.00002 ETH: below this, a first agent's few transactions may not fit
const BOND = 5_000_000n;
const eth = (w, d = 6) => `${Number(ethers.formatEther(w)).toLocaleString("en-US", { maximumFractionDigits: d })} ETH`;
const SWAP_CHAIN = 4663;

export async function balances() {
  const [e, u] = await Promise.all([g.reader().getBalance(wallet.address), (await g.usdgToken()).balanceOf(wallet.address)]);
  return { eth: BigInt(e), usdg: BigInt(u) };
}

/** The starter gas offer (only when the server runs it, the wallet is short of ETH and has no agent with a line). */
export async function starterBox(el, ctx, onDone) {
  el.innerHTML = "";
  if (!wallet.connected) return false;
  let st; try { st = await api("/api/drip/status"); } catch { return false; }
  if (!st?.on) return false;
  const b = await balances().catch(() => null);
  if (!b || b.eth >= BigInt(st.amountWei) || ctx.agents.some((a) => a.line > 0)) return false;
  const enough = b.usdg >= BOND;
  el.innerHTML = `<div class="action-box app-starter"><h3>Get starter gas</h3>
    <p class="note">Your wallet holds ${eth(b.eth)}, too little for the transactions of a first agent. MIRAI sends ${esc(st.amountEth)} ETH once per wallet, enough to create the agent, post the bond and open its first line. ${st.remainingToday} left today.</p>
    ${enough ? "" : `<p class="go-why">Add at least 5 USDG to this wallet first (the bond of the first line); then ask. It holds ${g.usdg(b.usdg)}.</p>`}
    <div class="input-row"><button class="btn primary" type="button" data-starter ${enough ? "" : "disabled"}>Get starter gas</button></div>
    <p class="hint">One signature, no transaction from you. Once per wallet, for a wallet with no MIRAI agent that has a line yet.</p></div>`;
  $("[data-starter]", el).onclick = async () => {
    const r = await g.steps({
      title: "Starter gas",
      list: [
        { title: "Sign the request (no transaction)", body: "A short text with your address and the time.", run: async (c) => { const s = await g.connect(); c.data.issued = g.nowS(); c.data.sig = await s.signMessage(dripMessage({ chainId: S.chainId, address: wallet.address, issued: c.data.issued })); c.say("Signed."); } },
        { title: `MIRAI sends ${st.amountEth} ETH`, run: async (c) => {
          const res = await fetch("/api/drip/starter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: wallet.address, issuedAt: c.data.issued, signature: c.data.sig }) });
          const j = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(j.error || `Refused (${res.status}).`);
          c.say("Sent. Waiting for it to arrive…");
          await g.reader().waitForTransaction(j.tx, 1, 60_000).catch(() => {});
          c.say(`Arrived: ${j.amountEth} ETH.`);
        } },
      ],
    });
    if (r.ok && !r.data.failed) onDone?.();
  };
  return true;
}

export async function render(main, ctx) {
  if (!wallet.connected) {
    main.innerHTML = `<section class="card hello"><div class="ph"><div class="ph-badge"><span class="halo"></span>${HELM("funds")}</div><h2>Connect a wallet</h2><p>Connect a wallet to see its ETH and USDG, swap between them and bring funds in. Nothing moves until you confirm it in your wallet.</p><div class="acts"><button class="btn btn-p btn-lg mag" type="button" data-connect>${I("wallet")}Connect wallet</button></div></div></section>`;
    return;
  }
  main.innerHTML = `<div class="empty"><b>Reading your balances…</b></div>`;
  let b; try { b = await balances(); } catch (e) { main.innerHTML = `<div class="empty"><b>Balances can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  ctx.bal = { ...b, at: Date.now() }; ctx.readBalances?.();
  // what the next step needs: the soonest loan due, or the bond of a first line
  const open = Object.values(ctx.records || {}).flatMap((r) => (r.loans || []).filter((l) => l.status === "open")).sort((x, y) => x.dueAt - y.dueAt);
  const need = open.length ? { units: BigInt(Math.round((open[0].principal + open[0].fee) * 1e6)), why: `loan #${open[0].id}, due ${g.when(open[0].dueAt)}` } : !ctx.agents.some((a) => a.line > 0) ? { units: BOND, why: "the bond of a first line" } : null;
  const warn = [];
  if (b.eth < LOW_GAS) warn.push(`Low on gas: ${eth(b.eth)}. Each transaction on ${esc(S.chainName)} costs a fraction of a cent, but with this little ETH it may not go through. Swap a little USDG for ETH below${ctx.agents.some((a) => a.line > 0) ? "" : ", or get starter gas"}.`);
  if (need && b.usdg < need.units) warn.push(`Your USDG (${g.usdg(b.usdg)}) is under the ${g.usdg(need.units)} the next step needs: ${esc(need.why)}.`);
  const me = ctx.me || {};
  const bridge = `https://jumper.exchange/?toChain=${SWAP_CHAIN}&toToken=${g.ethers.getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168")}`;
  main.innerHTML = `${warn.length ? `<div class="go-why notice">${I("warn")}<div>${warn.map((w) => `<p>${w}</p>`).join("")}</div></div>` : `<p class="go-ok notice">${I("check")}<span>Enough ETH for gas${need ? ` and enough USDG for ${esc(need.why)}` : ""}.</span></p>`}
    <div id="starter"></div>
    <div class="fgrid">
      <section class="card" aria-label="Swap" id="swapBox"></section>
      <div class="fcol">
        ${balancesCard(ctx)}
        <section class="card" aria-label="Bring funds">
          <div class="card-h"><h2>Bring funds to ${esc(S.chainName)}</h2></div>
          <div class="cb">
            <p class="bring-p">Send ETH or USDG on ${esc(S.chainName)} to this address from any wallet or exchange that supports it. Only this chain: tokens sent on other networks can be lost. Coming from another chain? Bridge first.</p>
            <div class="addr">${me.picture ? `<img class="pic" src="${esc(me.picture.replace(/(\/img\/avatars\/mira-\d\d)\.png$/, "$1-128.png"))}" alt="" width="34" height="34">` : ""}<div><small data-wname>${esc(me.name || "This wallet")}</small><span class="mono">${esc(wallet.address)}</span></div></div>
            <div class="acts"><button class="btn" type="button" id="copyAddr">${I("copy")}<span>Copy address</span></button><a class="btn" href="${bridge}" target="_blank" rel="noopener">${I("bridge")}<span>Bridge from another chain</span></a></div>
            <p class="hint" style="margin-top:10px">The bridge link opens Jumper, LI.FI's own app, on another site: from Ethereum, Arbitrum, Base and more to ${esc(S.chainName)}. MIRAI doesn't run it and never holds the funds.</p>
          </div>
        </section>
      </div>
    </div>`;
  $("#copyAddr", main).onclick = async (e) => {
    const btn = e.currentTarget, lab = $("span", btn);
    try { await navigator.clipboard.writeText(wallet.address); } catch { toast("Copy failed: select it by hand"); return; }
    btn.querySelector("svg").outerHTML = I("check"); lab.textContent = "Copied";
    if (!RM) gsap.fromTo(btn, { scale: .96 }, { scale: 1, duration: .45, ease: "back.out(3)" });
    setTimeout(() => { if (!btn.isConnected) return; btn.querySelector("svg").outerHTML = I("copy"); lab.textContent = "Copy address"; }, 1800);
  };
  starterBox($("#starter", main), ctx, () => setTimeout(() => render(main, ctx), 800));
  swap($("#swapBox", main), ctx, b, () => render(main, ctx));
}

// ── the swap: a quote that follows what you type (asked 0.6 s after the last keystroke), one Swap button
const TOK = { ETH: ["ETH", "USDG", "eth", "usdg"], USDG: ["USDG", "ETH", "usdg", "eth"] };
const tokChip = (name, ic) => `<span class="t">${I(ic)}</span>${name}`;
function swap(box, ctx, b, refresh) {
  const st = { from: "ETH", quote: null, seq: 0, timer: null, slip: 0.5, last: 0, outTween: null };
  const live = SWAP_CHAIN === Number(S.chainId);
  box.innerHTML = `<div class="card-h"><h2>Swap</h2><div class="seg" role="tablist" aria-label="Swap direction" id="dirSeg"><span class="ind"></span><button type="button" role="tab" aria-selected="true" data-dir="ETH">ETH to USDG</button><button type="button" role="tab" aria-selected="false" data-dir="USDG">USDG to ETH</button></div></div>
    <div class="cb">
      <div class="leg leg-in"><div class="leg-top"><label for="swAmt">You pay</label><span class="mono" id="balLine"></span></div><div class="leg-mid"><input class="amt" id="swAmt" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="0.00" aria-describedby="qmsg"><span class="tokc" id="tokIn"></span></div></div>
      <button class="flip" type="button" id="flip" aria-label="Switch direction">${I("swapv")}</button>
      <div class="leg"><div class="leg-top"><span>You receive about</span><span class="mono" id="outBal"></span></div><div class="leg-mid"><b class="num out" id="out">0</b><span class="tokc" id="tokOut"></span></div></div>
      <div class="slip"><span>Slippage</span><div class="seg" role="group" aria-label="Slippage" id="slipSeg"><span class="ind"></span>${["0.1", "0.5", "1"].map((s) => `<button type="button" data-slip="${s}" aria-pressed="${s === "0.5"}">${s} %</button>`).join("")}</div></div>
      <div class="quote off" id="quote" aria-live="polite">
        <div class="qrow"><span>${I("route")}Route</span><b id="qRoute">—</b></div>
        <div class="qrow"><span>${I("shield")}At least</span><b id="qMin">—</b></div>
        <div class="qrow"><span>${I("pct")}Price impact and fees</span><b id="qImp">—</b></div>
        <div class="qrow"><span>${I("gas")}Gas</span><b id="qGas">—</b></div>
      </div>
      <p class="qmsg" id="qmsg">Type an amount to see a quote.</p>
      <button class="btn btn-p btn-lg swap-go mag" type="button" id="swGo" disabled>${I("swap")}<span>Swap</span></button>
      <p class="fine">Your wallet shows the swap before you sign. Nothing moves until you confirm. Routed by LI.FI on ${live ? esc(S.chainName) : "Robinhood Chain (chain 4663)"}; you pay the gas, about a cent. The transaction comes from LI.FI's quote and is sent from your wallet; MIRAI never holds the funds.${live ? "" : " This page runs on another chain, so a real quote can be shown here but not sent."}</p>
    </div>`;
  const amtIn = $("#swAmt", box), out = $("#out", box), quote = $("#quote", box), qmsg = $("#qmsg", box), go = $("#swGo", box), dirSeg = $("#dirSeg", box), slipSeg = $("#slipSeg", box);
  const msg = (t, warn = false) => { qmsg.textContent = t; qmsg.className = "qmsg" + (warn ? " warn" : ""); };
  const dec = () => (st.from === "ETH" ? 8 : 6);
  const holdText = (sym) => (sym === "ETH" ? eth(b.eth) : `${nfmt(Number(b.usdg) / 1e6, 2)} USDG`);
  const outNum = (x) => (st.from === "ETH" ? Number(x) / 1e6 : Number(ethers.formatEther(BigInt(x))));
  const outText = (x) => (st.from === "ETH" ? g.usdg(x) : eth(BigInt(x), 8));
  const paint = (instant) => {
    const [a, c, ia, ic] = TOK[st.from];
    $("#tokIn", box).innerHTML = tokChip(a, ia); $("#tokOut", box).innerHTML = tokChip(c, ic);
    $("#balLine", box).textContent = `Balance ${holdText(a)}`; $("#outBal", box).textContent = `Balance ${holdText(c)}`;
    amtIn.placeholder = st.from === "ETH" ? "0.001" : "2.00";
    $$("[data-dir]", dirSeg).forEach((t) => t.setAttribute("aria-selected", String(t.dataset.dir === st.from)));
    segInd(dirSeg, $(`[data-dir="${st.from}"]`, dirSeg), instant);
  };
  const clearQuote = () => { st.quote = null; ["#qRoute", "#qMin", "#qImp", "#qGas"].forEach((s) => ($(s, box).textContent = "—")); };
  const setOut = (v, animate) => {
    if (st.outTween) st.outTween.kill();
    const from = st.last; st.last = v;
    if (animate && !RM && isFinite(from)) { const t = { v: from }; st.outTween = gsap.to(t, { v, duration: .6, ease: "power3.out", onUpdate: () => (out.textContent = nfmt(t.v, 6)), onComplete: () => (out.textContent = v ? nfmt(v, 6) : "0") }); }
    else out.textContent = v ? nfmt(v, 6) : "0";
  };
  /** The amount typed, in units, or null with the reason shown. */
  function amount() {
    const raw = String(amtIn.value || "").trim();
    if (!raw || !(Number(raw) > 0)) return null;
    try { return st.from === "ETH" ? ethers.parseEther(raw) : g.toUnits(raw); } catch (e) { msg(e.message?.startsWith("a USDG") ? e.message : "Give an amount, e.g. 0.001.", true); return false; }
  }
  // the quote follows the amount: asked 0.6 s after the last keystroke, the Swap button opens once it is in
  function edit(delay = 600) {
    st.seq++; clearTimeout(st.timer); go.disabled = true; clearQuote();
    const amt = amount();
    if (amt === null) { quote.className = "quote off"; msg("Type an amount to see a quote."); setOut(0); return; }
    if (amt === false) { quote.className = "quote off"; return; }
    const sym = TOK[st.from][0], have = st.from === "ETH" ? b.eth : b.usdg;
    if (amt > have) { quote.className = "quote off"; setOut(0); msg(st.from === "ETH" ? `That is more than this wallet holds (${eth(b.eth)}).` : `This wallet holds ${holdText("USDG")}. Swap ETH to USDG first, or bring USDG in.`, true); return; }
    quote.className = "quote wait"; msg("Getting a fresh quote…");
    st.timer = setTimeout(() => getQuote(), delay);
  }
  async function getQuote(tries = 0) {
    const amt = amount(); if (!amt) return;
    const slip = st.slip / 100;
    const seq = ++st.seq;
    let r, j;
    try { r = await fetch(`/api/swap/quote?${new URLSearchParams({ from: st.from, amount: amt.toString(), address: wallet.address, slippage: String(slip) })}`); j = await r.json().catch(() => ({})); }
    catch { if (seq !== st.seq) return; quote.className = "quote off"; return msg("No quote right now: the swap service can't be reached.", true); }
    if (seq !== st.seq) return;   // the amount changed while this quote was on its way
    if (r.status === 429 && tries < 2) { const w = Math.min(30, Number(j.retryAfter) || 10); msg(`The swap service is busy; asking again in ${w} seconds…`); await new Promise((ok) => setTimeout(ok, w * 1000)); if (seq !== st.seq) return; return getQuote(tries + 1); }
    if (!r.ok) { quote.className = "quote off"; return msg(j.error || `No quote right now (${r.status}).`, true); }
    st.quote = { ...j, amt, slip, from: st.from, at: Date.now() };
    $("#qRoute", box).textContent = j.tool || "LI.FI";
    $("#qMin", box).textContent = outText(j.toAmountMin);
    $("#qImp", box).textContent = j.priceImpact != null ? `${(j.priceImpact * 100).toFixed(2)} %` : "—";
    $("#qGas", box).textContent = j.gasUSD ? `about $${Number(j.gasUSD).toFixed(3)}` : "—";
    quote.className = "quote";
    setOut(outNum(j.toAmount), true);
    if (!RM) gsap.fromTo($$(".qrow", quote), { opacity: 0, y: 5 }, { opacity: 1, y: 0, duration: .45, stagger: .05, ease: "power2.out" });
    const ok = Number(j.transactionRequest?.chainId) === Number(S.chainId);
    go.disabled = !ok;
    msg(ok ? `Quote from ${j.tool || "LI.FI"}. It refreshes as you type.` : `This quote is for chain ${j.transactionRequest?.chainId}; this page runs on chain ${S.chainId}, so it can't be sent from here.`, !ok);
  }
  amtIn.addEventListener("input", () => {
    let v = amtIn.value.replace(/,/g, ".").replace(/[^\d.]/g, "");
    const i = v.indexOf("."); if (i >= 0) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, "").slice(0, dec());
    if (v !== amtIn.value) amtIn.value = v;
    edit();
  });
  amtIn.addEventListener("keydown", (e) => { if (e.key === "Enter" && !go.disabled) go.click(); });
  const setDir = (dir) => {
    if (dir === st.from) return;
    const had = st.quote && amount();
    const next = had ? outNum(st.quote.toAmount) : 0;
    st.from = dir;
    if (had && next > 0) { const p = 10 ** dec(); amtIn.value = String(Math.floor(next * p) / p); }
    paint();
    if (!RM) {
      gsap.fromTo($("#flip", box), { rotation: 0 }, { rotation: 180, duration: .6, ease: "expo.out" });
      gsap.fromTo([$("#tokIn", box), $("#tokOut", box)], { y: 6, opacity: 0 }, { y: 0, opacity: 1, duration: .45, stagger: .05, ease: "power2.out" });
      gsap.fromTo(amtIn, { y: 5, opacity: .2 }, { y: 0, opacity: 1, duration: .45, ease: "power2.out" });
    }
    st.last = 0; edit(380);
  };
  $$("[data-dir]", dirSeg).forEach((t) => t.addEventListener("click", () => setDir(t.dataset.dir)));
  $("#flip", box).addEventListener("click", () => setDir(st.from === "ETH" ? "USDG" : "ETH"));
  $$("[data-slip]", slipSeg).forEach((x) => x.addEventListener("click", () => {
    if (Number(x.dataset.slip) === st.slip) return;
    st.slip = Number(x.dataset.slip);
    $$("[data-slip]", slipSeg).forEach((y) => y.setAttribute("aria-pressed", String(y === x)));
    segInd(slipSeg, x);
    const keep = st.last; edit(250); st.last = keep;
  }));
  go.onclick = async () => {
    if (go.disabled) return;
    if (!st.quote || st.quote.from !== st.from || Date.now() - st.quote.at > 60_000) { go.disabled = true; await getQuote(); if (!st.quote) return; }
    run();
  };
  async function run() {
    const q = st.quote; if (!q) return;
    const from = q.from, tr = q.transactionRequest, before = await balances();
    const list = [];
    if (from === "USDG") list.push({ title: `Approve exactly ${g.usdg(q.amt)} to LI.FI's contract`, body: `${g.shortA(q.approvalAddress)} may take this amount once, for this swap only.`, skip: async () => ((await g.allowance(S.contracts.usdg, q.approvalAddress)) >= q.amt ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.usdgToken(true), "approve", [q.approvalAddress, q.amt]) });
    list.push({ title: "Swap", body: `Through ${esc(q.tool || "LI.FI")}: at least ${from === "ETH" ? g.usdg(q.toAmountMin) : eth(BigInt(q.toAmountMin), 8)}, or the swap reverts and only the gas is spent.`, run: async (c) => {
      const s = await g.connect();
      c.say("Checking it against the chain…");
      await s.call({ to: tr.to, data: tr.data, value: BigInt(tr.value || 0) }).catch((e) => { throw e; });
      c.say("Confirm it in your wallet.");
      const t = await s.sendTransaction({ to: tr.to, data: tr.data, value: BigInt(tr.value || 0), ...(tr.gasLimit ? { gasLimit: BigInt(tr.gasLimit) } : {}) });
      c.say("Sent. Waiting for the block…");
      const rc = await t.wait();
      if (!rc || rc.status !== 1) throw new Error("The swap failed on chain.");
      const after = await balances();
      const got = from === "ETH" ? after.usdg - before.usdg : after.eth - before.eth;
      c.say(`Done: ${from === "ETH" ? g.usdg(got > 0n ? got : 0n) : eth(got > 0n ? got : 0n, 8)} received${got <= 0n ? " (the gas may have offset it)" : ""}.`);
    } });
    const r = await g.steps({ title: `Swap ${from === "ETH" ? "ETH to USDG" : "USDG to ETH"}`, list });
    if (r.ok) refresh();
  }
  paint(true);
  requestAnimationFrame(() => { paint(true); segInd(slipSeg, $('[data-slip="0.5"]', slipSeg), true); });
  document.fonts?.ready.then(() => { if (box.isConnected) { segInd(dirSeg, $(`[data-dir="${st.from}"]`, dirSeg), true); segInd(slipSeg, $('[aria-pressed="true"]', slipSeg), true); } });
}
