// Participate (concept A "One studio"): lend USDG to the pool or back your own agent. The pool figures are read live
// from /api/stats; your position from the chain through your wallet. Every step asks the wallet first: Connect only
// reads your address, Deposit and Withdraw simulate, ask for approval where needed and wait for your signature
// (/js/chain.js). In the studio panel the clearing's camera looks out over the sea, the pool.
import { A } from "/js/studio.js";
import { park } from "/js/studio-park.js";
import { ORBIT } from "/js/studio-orbit.js";
import { wallet } from "/js/site.js";

const { $, $$, S, toast, api } = A;
const fmt = A.M.fmt;
const ch = () => import("/js/chain.js");
$$("[data-sym]").forEach((e) => (e.textContent = S.tokenSymbol || "MIRAI"));

park(ORBIT.kite);

async function pool() {
  try {
    const s = await api("/api/stats");
    const t = s.totals || {}, p = s.stats || {};
    A.put($("#pLent"), fmt.usd(t.deposits || 0, 0));
    A.put($("#pOnLoan"), fmt.usd(s.onLoan || 0, 0));
    A.put($("#pOpen"), `${fmt.num(s.openLoans || 0)} open ${s.openLoans === 1 ? "loan" : "loans"}`);
    A.put($("#pLoss"), fmt.usd(t.lenderLoss || 0, 0));
    A.put($("#pDefaults"), s.deployed ? `${fmt.num(t.defaults || 0)} ${t.defaults === 1 ? "default" : "defaults"} so far` : "not live yet");
    A.put($("#inPool"), fmt.usd(Number(p.totalAssets || 0) / 1e6));
    A.put($("#fees"), fmt.usd(t.fees || 0));
    A.put($("#reserve"), fmt.usd(Number(p.reserve || 0) / 1e6));
    // what lending earns: the pool earns only on what is out, and keeps the fee minus the backer's and reserve's cuts
    const P = s.params || {}, assets = Number(p.totalAssets || 0), use = assets > 0 ? Number(p.principalOut || 0) / assets : 0;
    const kept = 1 - (Number(P.sponsorFeeBps || 0) + Number(P.protocolFeeBps || 0)) / 1e4, full = (Number(P.feeBps || 0) / 1e4) * kept * (365 / 30);
    const pc = (x, d) => `${(x * 100).toFixed(d)}%`, sp = Number(p.sharePrice || 0) / 1e6;
    if (s.deployed) {
      A.put($("#pUse"), pc(use, use > 0 && use < 0.1 ? 1 : 0));
      A.put($("#pRate"), pc(full * use, 1));
      if (sp) { A.put($("#pShare"), sp.toFixed(4)); A.put($("#pShareS"), `+${((sp - 1) * 100).toFixed(2)}% since the pool opened`); }
    }
  } catch {}
}

const kv = (rows) => rows.map(([k, v, off]) => `<dt>${k}</dt><dd${off ? ' class="off"' : ""}>${v}</dd>`).join("");
async function me() {
  const tag = $("#walletTag"), btn = $("#connect");
  if (!wallet.connected) {
    tag.textContent = "not connected"; btn.hidden = false;
    $("#lendKv").innerHTML = kv([["Wallet", "not connected", 1], ["USDG in wallet", "—", 1], ["Your pool shares", "—", 1], ["Worth", "—", 1]]);
    $("#lendHint").textContent = S.deployed ? "Connect a wallet to lend." : "Lending opens when the pool contract is live.";
    return;
  }
  tag.textContent = "connected"; btn.hidden = true;
  $("#lendKv").innerHTML = kv([["Wallet", fmt.short(wallet.address)], ["USDG in wallet", "…"], ["Your pool shares", "…"], ["Worth", "…"]]);
  if (!S.deployed) { $("#lendHint").textContent = "Lending opens when the pool contract is live."; return; }
  try {
    const c = await ch();
    const [b, p] = await Promise.all([c.balances(wallet.address), c.position(wallet.address)]);
    $("#lendKv").innerHTML = kv([["Wallet", fmt.short(wallet.address)], ["USDG in wallet", fmt.usd(c.fromUsd6(b.usdg))], ["Your pool shares", Number(c.ethers.formatUnits(p.shares, 6)).toLocaleString("en-US", { maximumFractionDigits: 4 })], ["Worth", fmt.usd(c.fromUsd6(p.worth))]]);
    $("#lendHint").textContent = "Withdrawals cost no fee. Up to the pool's idle USDG pays out at once.";
  } catch {}
}
document.addEventListener("mirai:wallet", me);
$("#connect").addEventListener("click", async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try { await wallet.connect(); } catch {} finally { b.disabled = false; me(); }
});

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const act = b.dataset.act;
  if (act.startsWith("seat")) return seatAct(b, act);
  if (!S.deployed) return toast("Opens when the pool contract is live");
  const amt = Number($("#lendAmt").value);
  b.disabled = true;
  try {
    const c = await ch();
    if (act === "deposit") { if (!(amt > 0)) return toast("Enter an amount"); await c.deposit(amt); }
    if (act === "withdraw") { if (!(amt > 0)) return toast("Enter an amount"); await c.withdraw(amt); }
    me(); pool();
  } catch {} finally { b.disabled = false; }
});

/* ---------- seat vault ---------- */
const SYM = () => "$" + (S.tokenSymbol || "MIRAI");
const seatOn = () => Boolean((S.contracts?.seatVault2 || S.contracts?.seatVault) && S.ca);
const fmtTok = (v, d) => (Number(v) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: 0 });
const when = (t) => new Date(t * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
async function seat() {
  if (!seatOn()) { $("#seatBox").style.opacity = ".7"; $("#seatNote").textContent = `Opens when ${SYM()} and the seat vault are live.`; return; }
  try {
    const c = await ch();
    const id = $("#seatAgent").value.trim();
    const owner = wallet.connected ? wallet.address : null;
    const i = await c.seatInfo(/^\d+$/.test(id) ? id : null, owner);
    const d = i.decimals, now = Date.now() / 1000;
    if (/^0x0+$/.test(i.token)) { $("#seatTag").textContent = "not open yet"; $("#seatNote").textContent = `The seat vault is deployed; ${SYM()} is not connected to it yet.`; return; }
    const stale = !i.price || (i.checks ? !i.price.live : now - i.price.at > i.maxAge);
    const pxUsd = i.price ? i.price.usd ?? Number(i.price.px) / 1e6 : 0;
    const cover = !i.price || i.price.vol || stale ? i.cover.stress : i.cover.base;
    const free = c.fromUsd6(i.free), minLine = c.fromUsd6(i.minLine), step = c.fromUsd6(i.lineStep || 5_000_000n) || 5;
    const canBack = Math.floor(free / step + 1e-9) * step;   // lines come in steps: never round the room up
    $("#seatTag").textContent = free >= minLine ? "open" : "waiting for capacity";
    $("#seatNote").textContent = free >= minLine
      ? `Live on Robinhood Chain. The vault can back ${fmt.usd(canBack, 0)} of new lines right now. Its USDG is staked in the pool as sponsor ${i.sponsorId}, so the vault contract itself holds none.`
      : `Live on Robinhood Chain. Its USDG is staked in the pool as sponsor ${i.sponsorId} (the vault contract itself holds none) and backs ${fmt.usd(c.fromUsd6(i.linesOut), 0)} of open seat lines. ${fmt.usd(free, 2)} is free, under the $${minLine} smallest line, so new lines open as more USDG is added.`;
    const rows = [
      ["Price the vault uses", i.price ? `$${pxUsd.toFixed(7)} per ${SYM()}${i.checks ? (stale ? " · lending waits for a steady price" : " · the lowest of now, the last hour and the last 7 days") : `${i.price.vol ? " · moving" : ""}${stale ? " · old" : ""}`}` : "no price yet", !i.price],
      ["Cover asked", `${cover / 10000}x the line`],
      ["USDG behind seat lines", fmt.usd(c.fromUsd6(i.backing), 2) + " · staked in the pool"],
      ["Seat lines out now", fmt.usd(c.fromUsd6(i.linesOut), 0)],
      ["Free for new lines", fmt.usd(free, 2)],
    ];
    if (owner) rows.push([`${SYM()} in wallet`, fmtTok(i.wallet, d)]);
    if (i.book) {
      if (i.book.open) {
        rows.push(["This agent's stake", `${fmtTok(i.book.staked, d)} ${SYM()}`], ["Line it supports", fmt.usd(c.fromUsd6(i.supported), 0) + ` · tier ${i.book.tier}`]);
        if (i.checks) rows.push(["Free to borrow now", i.book.available > 0n ? fmt.usd(c.fromUsd6(i.book.available), 2) : `$0 · ${i.book.why}`]);
        if (i.book.calledAt) rows.push(["Stake is low", `Add ${SYM()} or repay before ${when(i.book.calledAt + i.callDelay)}. After that part of the stake is sold to repay the loan.`]);
        if (i.book.fees > 0n) rows.push(["Fees to claim", fmt.usd(c.fromUsd6(i.book.fees))]);
        if (i.book.pending > 0n) rows.push(["Release asked", `${fmtTok(i.book.pending, d)} ${SYM()} · ${i.book.releaseAt <= now ? "ready now" : "from " + when(i.book.releaseAt)}`]);
      } else rows.push(["This agent", "no seat line yet"]);
    }
    $("#seatKv").innerHTML = kv(rows);
    $('[data-act="seatRelease"]').textContent = i.book?.open && i.book.pending > 0n && i.book.releaseAt <= now ? "Release now" : "Ask for release";
    $('[data-act="seatStake"]').textContent = i.book?.open ? "Add to the stake" : "Back my agent";
    $("#seatBox").style.opacity = "";
  } catch { $("#seatNote").textContent = "Couldn't read the seat vault right now. Try again in a moment."; }
}
async function seatAct(b, act) {
  if (!seatOn()) return toast(`Opens when ${SYM()} and the seat vault are live`);
  const id = $("#seatAgent").value.trim(), amt = $("#seatAmt").value.trim().replace(/,/g, "");
  if (!/^\d+$/.test(id)) return toast("Enter your agent id");
  b.disabled = true;
  try {
    if (!wallet.connected) await wallet.connect();
    const c = await ch();
    const i = await c.seatInfo(id, wallet.address);
    const d = i.decimals, now = Date.now() / 1000;
    if (act === "seatStake") {
      if (!(Number(amt) > 0)) return toast(`Enter how much ${SYM()} to stake`);
      if (i.book?.open) await c.seatStake(id, amt, d);
      else {
        if (i.mayOpenAt && now < i.mayOpenAt) return toast(`This wallet can open its next seat line from ${when(i.mayOpenAt)}`);
        if (i.lastOpen && now < i.lastOpen + i.cooldown) return toast(`One new seat line per wallet every 7 days. Next from ${when(i.lastOpen + i.cooldown)}`);
        if (i.checks && !i.price?.live) return toast(`New lines wait for a steady ${SYM()} price. Try again later.`);
        const { value, cover } = await c.seatValue(amt, d);
        let line = [(value * 10000n) / BigInt(cover), i.line1 || 50_000_000n, i.free].reduce((x, y) => (y < x ? y : x));
        const unit = i.lineStep || 1_000_000n;
        line = (line / unit) * unit;
        if (i.weekOpen != null && line > i.weekOpen) line = (i.weekOpen / unit) * unit;
        if (line < i.minLine) {
          if (i.weekOpen != null && i.weekOpen < i.minLine) return toast("The vault has opened its limit of new lines for this week. Try again next week.");
          if (i.free < i.minLine) return toast(`The vault has ${fmt.usd(c.fromUsd6(i.free), 0)} free right now; new lines open as it is funded`);
          return toast(`That stake is worth ${fmt.usd(c.fromUsd6(value))}; a $${c.fromUsd6(i.minLine)} line needs ${fmt.usd(c.fromUsd6(i.minLine) * cover / 10000)} at ${cover / 10000}x cover`);
        }
        toast(`Opening a ${fmt.usd(c.fromUsd6(line), 0)} line`);
        await c.seatOpen(id, amt, line, d);
      }
    }
    if (act === "seatRelease") {
      if (!i.book?.open) return toast("This agent has no seat line");
      if (i.book.pending > 0n && i.book.releaseAt <= now) await c.seatRelease(id);
      else { if (!(Number(amt) > 0)) return toast(`Enter how much ${SYM()} to release`); await c.seatRequestRelease(id, amt, d); }
    }
  } catch {} finally { b.disabled = false; seat(); }
}
{ const q = new URLSearchParams(location.search).get("agent"); if (q && /^\d+$/.test(q)) $("#seatAgent").value = q; }
$("#seatAgent").addEventListener("change", seat);
document.addEventListener("mirai:wallet", seat);
seat(); setInterval(seat, 60000);

pool(); me();
setInterval(pool, 30000);
