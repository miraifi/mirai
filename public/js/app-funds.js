// The app's Funds section: the wallet's ETH (gas) and USDG on the chain, with plain warnings when either is short of
// the next step; starter gas for a first agent (server/drip, when the server runs it); swap ETH <-> USDG on Robinhood
// Chain through LI.FI (quoted by the server at /api/swap/quote, sent from the user's own wallet); and how to bring
// funds in from another chain.
import * as g from "/js/go-v2.js";
import { dripMessage } from "/js/app-drip-msg.js";
const M = window.MIRAI;
const { $, esc, S, wallet, api, toast } = M;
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
  if (!wallet.connected) { main.innerHTML = g.needWallet("Connect a wallet to see its ETH and USDG, swap between them and bring funds in."); return; }
  main.innerHTML = `<div class="empty"><b>Reading your balances…</b></div>`;
  let b; try { b = await balances(); } catch (e) { main.innerHTML = `<div class="empty"><b>Balances can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  // what the next step needs: the soonest loan due, or the bond of a first line
  const open = Object.values(ctx.records || {}).flatMap((r) => (r.loans || []).filter((l) => l.status === "open")).sort((x, y) => x.dueAt - y.dueAt);
  const need = open.length ? { units: BigInt(Math.round((open[0].principal + open[0].fee) * 1e6)), why: `loan #${open[0].id}, due ${g.when(open[0].dueAt)}` } : !ctx.agents.some((a) => a.line > 0) ? { units: BOND, why: "the bond of a first line" } : null;
  const warn = [];
  if (b.eth < LOW_GAS) warn.push(`Low on gas: ${eth(b.eth)}. Each transaction on ${esc(S.chainName)} costs a fraction of a cent, but with this little ETH it may not go through. Swap a little USDG for ETH below${ctx.agents.some((a) => a.line > 0) ? "" : ", or get starter gas"}.`);
  if (need && b.usdg < need.units) warn.push(`Your USDG (${g.usdg(b.usdg)}) is under the ${g.usdg(need.units)} the next step needs: ${esc(need.why)}.`);
  main.innerHTML = `<div class="app-stats app-stats-2"><div><span class="k">ETH for gas</span><b>${eth(b.eth)}</b></div><div><span class="k">USDG</span><b>${g.usdg(b.usdg)}</b></div></div>
    ${warn.length ? `<div class="go-why">${warn.map((w) => `<p>${w}</p>`).join("")}</div>` : `<p class="go-ok">Enough ETH for gas${need ? ` and enough USDG for ${esc(need.why)}` : ""}.</p>`}
    <div id="starter"></div>
    <div class="go-grid"><div class="action-box" id="swapBox"></div><div class="action-box"><h3>Bring funds to ${esc(S.chainName)}</h3>
      <p class="note">Send USDG on ${esc(S.chainName)} to your address from any wallet or exchange that supports it. Only USDG on this chain: other tokens or networks can be lost.</p>
      <div class="keybox">${esc(wallet.address)}</div>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn" type="button" data-copy="${esc(wallet.address)}">Copy address</button><a class="btn ghost" href="https://jumper.exchange/?toChain=${SWAP_CHAIN}&toToken=${g.ethers.getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168")}" target="_blank" rel="noopener">Bridge from another chain</a></div>
      <p class="hint">The bridge link opens Jumper, LI.FI's own app, on another site: from Ethereum, Arbitrum, Base and more to ${esc(S.chainName)}. MIRAI doesn't run it and never holds the funds.</p></div></div>`;
  starterBox($("#starter", main), ctx, () => setTimeout(() => render(main, ctx), 800));
  swap($("#swapBox", main), ctx, b, () => render(main, ctx));
}

function swap(box, ctx, b, refresh) {
  const st = { from: "ETH", quote: null, seq: 0, timer: null };
  const draw = () => {
    box.innerHTML = `<h3>Swap ETH and USDG</h3>
      <div class="tabs" role="tablist"><button type="button" data-dir="ETH" aria-pressed="${st.from === "ETH"}">ETH to USDG</button><button type="button" data-dir="USDG" aria-pressed="${st.from === "USDG"}">USDG to ETH</button></div>
      <div class="go-form"><div class="field"><label for="swAmt">You send, ${st.from}</label><input class="input mono" id="swAmt" inputmode="decimal" placeholder="${st.from === "ETH" ? "e.g. 0.001" : "e.g. 2"}"></div><div class="field"><label for="swSlip">Slippage, %</label><input class="input mono" id="swSlip" inputmode="decimal" value="0.5"></div></div>
      <p class="go-why" id="swWhy" hidden></p>
      <div id="swQuote"></div>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="swGo" disabled>Swap</button></div>
      <p class="hint">The quote updates as you type. Routed by LI.FI on ${SWAP_CHAIN === Number(S.chainId) ? esc(S.chainName) : "Robinhood Chain (chain 4663)"}; you pay the gas, about a cent. The transaction comes from LI.FI's quote and is sent from your wallet; MIRAI never holds the funds.${SWAP_CHAIN === Number(S.chainId) ? "" : " This page runs on another chain, so a real quote can be shown here but not sent."}</p>`;
    box.querySelectorAll("[data-dir]").forEach((x) => (x.onclick = () => { st.from = x.dataset.dir; st.quote = null; draw(); }));
    // the quote follows the amount: asked 0.6 s after the last keystroke, the Swap button opens once it is in
    const edit = () => {
      st.quote = null; st.seq++; clearTimeout(st.timer); $("#swGo", box).disabled = true;
      if (!String($("#swAmt", box).value || "").trim()) { $("#swQuote", box).innerHTML = ""; why(""); return; }
      st.timer = setTimeout(() => getQuote(), 600);
    };
    $("#swAmt", box).oninput = edit; $("#swSlip", box).oninput = edit;
    $("#swGo", box).onclick = async () => {
      if (!st.quote || Date.now() - st.quote.at > 60_000) { await getQuote(); if (!st.quote) return; }
      run();
    };
  };
  const why = (t) => g.refuse($("#swWhy", box), t);
  async function getQuote(tries = 0) {
    let amt;
    try { amt = st.from === "ETH" ? ethers.parseEther(String($("#swAmt", box).value || "").trim()) : g.toUnits($("#swAmt", box).value); if (amt <= 0n) throw new Error("Give an amount above 0."); }
    catch (e) { return why(e.message?.startsWith("a USDG") || e.message?.startsWith("Give") ? e.message : "Give an amount, e.g. 0.001."); }
    const have = st.from === "ETH" ? b.eth : b.usdg;
    if (amt > have) return why(`Your wallet holds ${st.from === "ETH" ? eth(have) : g.usdg(have)}.`);
    const slip = Number($("#swSlip", box).value) / 100;
    if (!(slip >= 0.0001 && slip <= 0.05)) return why("Slippage is 0.01% to 5%.");
    why(""); $("#swQuote", box).innerHTML = `<p class="note">Asking LI.FI for a route…</p>`; $("#swGo", box).disabled = true;
    const seq = ++st.seq;
    const r = await fetch(`/api/swap/quote?${new URLSearchParams({ from: st.from, amount: amt.toString(), address: wallet.address, slippage: String(slip) })}`);
    const j = await r.json().catch(() => ({}));
    if (seq !== st.seq) return;   // the amount changed while this quote was on its way
    if (r.status === 429 && tries < 2) { const wait = Math.min(30, Number(j.retryAfter) || 10); $("#swQuote", box).innerHTML = `<p class="note">The swap service is busy; asking again in ${wait} seconds…</p>`; await new Promise((ok) => setTimeout(ok, wait * 1000)); return getQuote(tries + 1); }
    if (!r.ok) { $("#swQuote", box).innerHTML = ""; return why(j.error || `No quote right now (${r.status}).`); }
    st.quote = { ...j, amt, slip, at: Date.now() };
    const out = st.from === "ETH" ? (x) => g.usdg(x) : (x) => eth(BigInt(x), 8);
    $("#swQuote", box).innerHTML = `<dl class="kv"><dt>Route</dt><dd>${esc(j.tool || "LI.FI")}</dd><dt>You send</dt><dd>${st.from === "ETH" ? eth(amt) : g.usdg(amt)}</dd><dt>You receive about</dt><dd>${out(j.toAmount)}</dd><dt>At least</dt><dd>${out(j.toAmountMin)}</dd><dt>Price impact and fees</dt><dd>${j.priceImpact != null ? (j.priceImpact * 100).toFixed(2) + "%" : "—"}</dd><dt>Gas</dt><dd>${j.gasUSD ? "about $" + j.gasUSD.toFixed(3) : "—"}</dd></dl>`;
    const ok = Number(j.transactionRequest?.chainId) === Number(S.chainId);
    $("#swGo", box).disabled = !ok;
    if (!ok) why(`This quote is for chain ${j.transactionRequest?.chainId}; this page runs on chain ${S.chainId}, so it can't be sent from here.`);
  }
  async function run() {
    const q = st.quote; if (!q) return;
    const tr = q.transactionRequest, before = await balances();
    const list = [];
    if (st.from === "USDG") list.push({ title: `Approve exactly ${g.usdg(q.amt)} to LI.FI's contract`, body: `${g.shortA(q.approvalAddress)} may take this amount once, for this swap only.`, skip: async () => ((await g.allowance(S.contracts.usdg, q.approvalAddress)) >= q.amt ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.usdgToken(true), "approve", [q.approvalAddress, q.amt]) });
    list.push({ title: "Swap", body: `Through ${esc(q.tool || "LI.FI")}: at least ${st.from === "ETH" ? g.usdg(q.toAmountMin) : eth(BigInt(q.toAmountMin), 8)}, or the swap reverts and only the gas is spent.`, run: async (c) => {
      const s = await g.connect();
      c.say("Checking it against the chain…");
      await s.call({ to: tr.to, data: tr.data, value: BigInt(tr.value || 0) }).catch((e) => { throw e; });
      c.say("Confirm it in your wallet.");
      const t = await s.sendTransaction({ to: tr.to, data: tr.data, value: BigInt(tr.value || 0), ...(tr.gasLimit ? { gasLimit: BigInt(tr.gasLimit) } : {}) });
      c.say("Sent. Waiting for the block…");
      const rc = await t.wait();
      if (!rc || rc.status !== 1) throw new Error("The swap failed on chain.");
      const after = await balances();
      const got = st.from === "ETH" ? after.usdg - before.usdg : after.eth - before.eth;
      c.say(`Done: ${st.from === "ETH" ? g.usdg(got > 0n ? got : 0n) : eth(got > 0n ? got : 0n, 8)} received${got <= 0n ? " (the gas may have offset it)" : ""}.`);
    } });
    const r = await g.steps({ title: `Swap ${st.from === "ETH" ? "ETH to USDG" : "USDG to ETH"}`, list });
    if (r.ok) refresh();
  }
  draw();
}
