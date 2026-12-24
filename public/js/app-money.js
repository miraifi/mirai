// The app's Borrow and Lend sections. Borrow: draw on any of the wallet's lines (the Desk's own flow, with the
// Repay on time mark after an owner borrow), or open a stock line on the stock vault. Lend: deposit USDG in the pool
// and withdraw it, with the pool's figures and the wallet's share, read live.
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
const M = window.MIRAI;
const { $, esc, S, wallet, api, toast } = M;
const U = desk.U;

// ── Borrow
export async function borrow(main, ctx) {
  if (!wallet.connected) { main.innerHTML = g.needWallet("Connect the wallet that owns your agents to borrow on their lines."); return; }
  if (!ctx.loaded) { main.innerHTML = `<div class="empty"><b>Reading your lines…</b></div>`; return; }
  const withLine = ctx.agents.filter((a) => a.line && !a.defaulted);
  const rows = withLine.length ? withLine.map((a) => `<div class="go-row"><div><span class="ag">${g.avatar(a.id, a.name)}<span><b>${esc(desk.label(a))}</b><small>#${a.id} · line ${U(a.line)} · free ${U(a.available)}</small></span></span></div>
      <div class="go-borrow"><label class="sr" for="amt${a.id}">Amount in USDG</label><input class="input mono" id="amt${a.id}" data-amt="${a.id}" inputmode="decimal" placeholder="amount, USDG"><label class="sr" for="term${a.id}">Term</label><select class="input" id="term${a.id}" data-term="${a.id}">${desk.termOptions(ctx, a)}</select><button class="btn sm primary" type="button" data-act="borrow" data-agent="${a.id}">Borrow</button></div></div>`).join("")
    : `<p class="note">None of your agents has a line yet. <a class="link" href="#start">Start</a> or <a class="link" href="#back">Back</a> shows the ways to open one.</p>`;
  const p = ctx.params;
  main.innerHTML = `<div class="action-box" id="borrowList"><h3>Borrow on a line</h3>
    <p class="note">The pool sends the USDG to your wallet; the loan is the agent's and shows on its public record. ${p ? `One loan is ${g.usdg(p.minLoan)} to ${g.usdg(p.maxLoan)}, for ${Number(p.minTerm) / 86400} to ${Number(p.maxTerm) / 86400} days, ${Number(p.feeBps) / 100}% per 30 days.` : ""} Loans of 7 days or more, repaid on time, count most toward the score.</p>
    <div class="go-rows">${rows}</div></div>
    <div id="stockBox"></div>`;
  desk.bindActions($("#borrowList"), ctx);
  stocks($("#stockBox"), ctx);
}

const SV = ["function sponsorId() view returns (uint256)", "function deposit(uint256 agentId, address token, uint256 amount, (uint256 agentId,uint256 sponsorId,address owner,uint256 maxPremiumBps,uint256 nonce,uint256 deadline) c, bytes sig)", "function close(uint256 agentId)"];
const stockVault = () => S.contracts?.stockVault3 || S.contracts?.stockVault || "";
async function stocks(box, ctx) {
  const V = stockVault(), checks = Boolean(S.contracts?.stockVault3);
  if (!V) { box.innerHTML = g.notLive("Stock lines", "Deposit stock tokens in the stock vault and it vouches a USDG line for your agent: value times the token's loan-to-value, at most 500 USDG."); return; }
  let rows = [], room = null; // room: USDG the vault can still lend against new lines
  try { rows = (await api("/api/stocks")).rows || []; } catch {}
  if (checks) try { room = Number((await api("/api/stock3")).free) / 1e6; } catch {}
  const mine = ctx.agents.filter((a) => !a.isSponsor && !a.defaulted);
  box.innerHTML = `<section class="go-sec"><div class="action-box"><h3>Open a stock line</h3>
    <p class="go-why">Not available to persons of the US, the UK, Canada or Switzerland, or of restricted countries.</p>
    <label class="go-check"><input type="checkbox" id="notUs"> I am not a person of any of those places and I am not acting for one.</label>
    <div class="go-form">
      <div class="field"><label for="stkAgent">For which agent</label><select class="input" id="stkAgent">${mine.map((a) => `<option value="${a.id}">#${a.id} · ${esc(desk.label(a))}${a.source === "stock" ? " · has a stock line" : ""}</option>`).join("")}</select></div>
      <div class="field"><label for="stkToken">Token</label><select class="input" id="stkToken">${rows.map((r) => `<option value="${esc(r.token)}" data-dec="${r.decimals || 18}" data-ltv="${r.ltv}" data-p="${r.price || 0}" ${r.status !== "open" ? "disabled" : ""}>${esc(r.symbol)} · ${esc(r.name)} · lends ${r.ltv}%${r.status !== "open" ? " · on hold" : ""}</option>`).join("")}</select></div>
      <div class="field wide"><label for="stkAmt">Amount of tokens</label><input class="input mono" id="stkAmt" inputmode="decimal" placeholder="1.0"></div>
    </div>
    <p class="hint" id="stkLine">Line = value × the token's loan-to-value, at most 500 USDG.</p>
    ${room == null ? "" : `<p class="hint">${room < 5 ? "The stock vault has no free USDG right now; lines open here again as it is funded." : `The stock vault has ${U(room)} free for new lines right now.`}</p>`}
    <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="stkOpen">Review the steps</button><button class="btn ghost" type="button" id="stkClose">Repay first, then close the line</button></div>
    <p class="hint">Borrow 1 to 30 days at 1% per 30 days.${checks ? " Every loan is checked against the stock's price at that moment, so a line can lend less after a fall." : ""} Close the line with no loan open and the tokens come back. On a default the vault keeps tokens worth what is owed plus 20% and returns the rest. If the stock has no price from the last 2 days at that moment, it keeps all of them.</p></div></section>`;
  const upd = () => { const o = $("#stkToken", box).selectedOptions[0], amt = Number($("#stkAmt", box).value); if (!o) return; const v = Number(o.dataset.p) * (amt || 0), line = Math.min(500, (v * Number(o.dataset.ltv)) / 100); $("#stkLine", box).textContent = amt ? `About ${U(v)} of tokens: a line of about ${U(line)} (at most 500 USDG).` : "Line = value × the token's loan-to-value, at most 500 USDG."; };
  $("#stkToken", box).onchange = upd; $("#stkAmt", box).oninput = upd;
  $("#stkOpen", box).onclick = async () => {
    if (!$("#notUs", box).checked) return toast("Confirm the jurisdiction statement first");
    const id = Number($("#stkAgent", box).value), o = $("#stkToken", box).selectedOptions[0];
    let amt; try { amt = g.ethers.parseUnits(String($("#stkAmt", box).value || "").trim(), Number(o?.dataset.dec || 18)); if (amt <= 0n) throw 0; } catch { return toast("Give an amount of tokens"); }
    if (!id && id !== 0 || !o) return toast("Pick an agent and a token");
    if (room != null && room < 5) return toast("The stock vault has no free USDG right now; lines open here again as it is funded.");
    await g.steps({
      title: `A stock line for agent #${id}`,
      intro: "The stock vault holds the tokens and vouches a USDG line for your agent.",
      list: [
        { title: "Approve the tokens to the stock vault", skip: async () => ((await (await g.token(o.value)).allowance(wallet.address, V)) >= amt ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.token(o.value, true), "approve", [V, amt]) },
        ...(checks ? [g.operatorStep(id, V)] : []),
        { title: "Sign the pool consent (no transaction)", body: "Lets the stock vault's backer identity vouch the line for your agent, at no premium.", run: async (c) => { const v = new g.ethers.Contract(V, SV, g.reader()); const r = await g.signConsent(id, await v.sponsorId()); c.data.c = r.c; c.data.sig = r.sig; c.say("Signed."); } },
        { title: "Deposit and open the line", run: async (c) => c.tx(new g.ethers.Contract(V, SV, await g.connect()), "deposit", [id, o.value, amt, c.data.c, c.data.sig]) },
      ],
    });
    setTimeout(() => ctx.refresh(), 1500);
  };
  $("#stkClose", box).onclick = async () => {
    const id = Number($("#stkAgent", box).value);
    await g.steps({ title: `Close agent #${id}'s stock line`, intro: "Needs no loan open: repay first in Repay. The tokens come back to you.", list: [{ title: "Close the stock line", run: async (c) => c.tx(new g.ethers.Contract(V, SV, await g.connect()), "close", [id]) }] });
    setTimeout(() => ctx.refresh(), 1500);
  };
}

// ── Lend
export async function lend(main, ctx) {
  let st = null;
  try { st = await api("/api/stats"); } catch {}
  const t = st?.totals || {}, s = st?.stats || {}, p = st?.params || {};
  const sp = s.sharePrice ? Number(s.sharePrice) / 1e6 : null;
  const head = `<div class="app-stats"><div><span class="k">Lent in</span><b>${U(t.deposits)}</b></div><div><span class="k">On loan now</span><b>${U(st?.onLoan)}</b></div><div><span class="k">Free in the pool</span><b>${s.liquid ? U(Number(s.liquid) / 1e6) : "—"}</b></div><div><span class="k">Lender losses</span><b>${U(t.lenderLoss)}</b></div></div>`;
  const how = `<p class="note">Lenders own the pool in shares. Every fee an agent pays raises the share's value${p.feeBps ? ` (the fee is ${Number(p.feeBps) / 100}% per 30 days; backers take ${Number(p.sponsorFeeBps) / 100}% of it and the reserve ${Number(p.protocolFeeBps) / 100}%)` : ""}. Every line stands on a backer's own stake, so a default costs that backer first, not the lenders.${Number(p.earlyExitBps || 0) > 0 ? ` A withdrawal within ${Math.round(Number(p.earlyExitWindow) / 86400)} days of your last deposit costs ${Number(p.earlyExitBps) / 100}%.` : ""}</p>`;
  if (!S.deployed) { main.innerHTML = head + g.notLive("Lend", "Deposit USDG in the pool and earn the lenders' share of every fee."); return; }
  if (!wallet.connected) { main.innerHTML = head + `<div class="action-box"><h3>Lend USDG to the pool</h3>${how}<button class="btn primary" type="button" data-connect>Connect wallet</button></div>`; return; }
  main.innerHTML = head + `<div class="empty"><b>Reading your position…</b></div>`;
  let pos;
  try {
    const pl = await g.pool(), [sh, bal, last] = await Promise.all([pl.sharesOf(wallet.address), (await g.usdgToken()).balanceOf(wallet.address), pl.lastDepositAt(wallet.address)]);
    pos = { sh, worth: sh ? await pl.convertToAssets(sh) : 0n, bal, last: Number(last) };
  } catch (e) { main.innerHTML = head + `<div class="empty"><b>The pool can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  const exitUntil = p.earlyExitWindow && Number(p.earlyExitBps || 0) > 0 && pos.last ? pos.last + Number(p.earlyExitWindow) : 0;
  main.innerHTML = head + `<div class="go-grid"><div class="action-box"><h3>Your position</h3><dl class="kv"><dt>Worth now</dt><dd>${g.usdg(pos.worth)}</dd><dt>Shares</dt><dd>${g.ethers.formatUnits(pos.sh, 12)}</dd>${sp ? `<dt>Share value</dt><dd>${sp.toFixed(6)} USDG</dd>` : ""}<dt>USDG in your wallet</dt><dd>${g.usdg(pos.bal)}</dd>${exitUntil > g.nowS() && BigInt(pos.sh || 0) > 0n ? `<dt>Early-exit fee until</dt><dd>${g.when(exitUntil)}</dd>` : ""}</dl>${how}</div>
    <div class="action-box"><h3>Deposit or withdraw</h3><div class="field"><label for="lendAmt">Amount, USDG</label><input class="input mono" id="lendAmt" inputmode="decimal" placeholder="e.g. 100"></div><p class="go-why" id="lendWhy" hidden></p>
    <div class="input-row"><button class="btn primary" type="button" id="dep">Deposit</button><button class="btn ghost" type="button" id="wd">Withdraw</button></div><p class="hint">Withdraw takes at most what your shares are worth; what is on loan comes back as agents repay, so a large withdrawal may wait for free USDG in the pool.</p></div></div>`;
  const amount = () => { try { const a = g.toUnits($("#lendAmt").value); if (a <= 0n) throw new Error("Give an amount above 0."); g.refuse($("#lendWhy"), ""); return a; } catch (e) { g.refuse($("#lendWhy"), e.message); return null; } };
  $("#dep").onclick = async () => {
    const a = amount(); if (a == null) return;
    if (a > BigInt(pos.bal)) return g.refuse($("#lendWhy"), `Your wallet holds ${g.usdg(pos.bal)}.`);
    await g.steps({ title: `Deposit ${g.usdg(a)} in the pool`, list: [
      g.approveStep(S.contracts.usdg, S.contracts.pool, a, { title: `Approve ${g.usdg(a)} to the pool` }),
      { title: "Deposit", body: "You receive pool shares; at least 99% of the shares quoted now, or nothing happens.", run: async (c) => { const pl = await g.pool(true); const sh = await pl.convertToShares(a); await c.tx(pl, "deposit", [a, wallet.address, (sh * 99n) / 100n]); } },
    ] });
    setTimeout(() => lend(main, ctx), 1200);
  };
  $("#wd").onclick = async () => {
    const a = amount(); if (a == null) return;
    const pl = await g.pool();
    let sh = await pl.convertToShares(a); if (sh > BigInt(pos.sh)) sh = BigInt(pos.sh);
    if (sh === 0n) return g.refuse($("#lendWhy"), "You hold no pool shares.");
    await g.steps({ title: `Withdraw about ${g.usdg(a > pos.worth ? pos.worth : a)}`, intro: exitUntil > g.nowS() ? `Within ${Math.round(Number(p.earlyExitWindow) / 86400)} days of your last deposit a ${Number(p.earlyExitBps) / 100}% fee applies.` : "", list: [{ title: "Withdraw", body: `Redeems ${g.ethers.formatUnits(sh, 12)} shares for USDG to your wallet.`, run: async (c) => c.tx(await g.pool(true), "withdraw", [sh, wallet.address, 0n]) }] });
    setTimeout(() => lend(main, ctx), 1200);
  };
}
