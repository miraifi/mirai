// Lock and borrow on one screen: how much USDG, what to lock for it, how long. The page works out the amount to lock,
// then one window runs every signature in order (approve, let the vault lend for the agent, consent, open the line,
// borrow). It only offers what the vaults can do right now; they check the price again on chain. A wallet with a good
// enough Ethos score can take a small first line with nothing to lock (ethos-lane.js).
import * as g from "/js/go-v2.js";
import { ethosOn, ethosLook, ethosSteps } from "/js/ethos-lane.js";
import { seatLock, stockLock, feeFor, seatStop, lineFor, byEase, least } from "/js/quick-math.js";
const M = window.MIRAI;
const { $, $$, esc, S, wallet, api, toast } = M;
const E = g.ethers;
const CONSENT = "(uint256 agentId,uint256 sponsorId,address owner,uint256 maxPremiumBps,uint256 nonce,uint256 deadline) c, bytes sig";
const SEAT = ["function sponsorId() view returns (uint256)", `function open(uint256 agentId, uint256 amount, uint256 line, ${CONSENT})`];
const STOCK = ["function sponsorId() view returns (uint256)", `function deposit(uint256 agentId, address token, uint256 amount, ${CONSENT})`];
const BAL = ["function balanceOf(address) view returns (uint256)"];
const AMOUNTS = [5, 10, 25, 50];
const TERMS = { ethos: [3, 7, 14], seat: [3, 7, 10], stock: [3, 7, 14, 30] };
const SYM = () => "$" + (S.tokenSymbol || "MIRAI");
const day = (n) => `${n} day${n === 1 ? "" : "s"}`;
const tok = (units, dec) => { const v = Number(E.formatUnits(units, dec)); return v.toLocaleString("en-US", v >= 1000 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 5 }); };
const money = (six) => g.usdg(BigInt(six));
const about = (six) => `${(Number(six) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDG`;

const pick = { amount: 5, lane: "", days: 0, token: "" }; // kept while the owner moves between screens

/** Can both vaults that check every loan be used here? Otherwise app-start.js keeps its list of ways. */
export const quickOn = () => Boolean(S.contracts?.stockVault3 || (S.ca && S.contracts?.seatVault2));

// The paid jobs anyone can take now, as a way in for a wallet with nothing to lock: "" or "5 paid jobs are open, 5.00 USDG each".
export async function jobsLine() {
  const open = ((await api("/api/work?state=open").catch(() => null))?.items || []).filter((j) => j.who === "any" && j.expiry > g.nowS());
  if (!open.length) return "";
  const pay = new Set(open.map((j) => j.budget)), n = open.length;
  return `${n} paid ${n === 1 ? "job is" : "jobs are"} open${pay.size === 1 ? `, ${esc([...pay][0])} USDG${n === 1 ? "" : " each"}` : ""}`;
}

// What a first loan takes, for someone who has not connected yet. The amounts are today's.
export async function needs() {
  const [stocks, stock3, gas, jobs] = await Promise.all([
    S.contracts?.stockVault3 ? api("/api/stocks").catch(() => null) : null,
    S.contracts?.stockVault3 ? api("/api/stock3").catch(() => null) : null,
    api("/api/drip/status").catch(() => null),
    jobsLine(),
  ]);
  const row = byEase((stocks?.rows || []).filter((r) => r.status === "open" && r.price > 0))[0], lock = row && stock3 && !stock3.breaker && Number(stock3.free) >= 5e6 ? stockLock(5_000_000n, row) : null;
  const ways = [lock ? `stock tokens worth about ${about(lock.worth6)}` : "", S.ca && S.contracts?.seatVault2 ? `${esc(SYM())} you stake` : "", ethosOn() ? "an Ethos score of 1400 or more, with nothing to lock" : ""].filter(Boolean);
  const list = ways.length > 1 ? `${ways.slice(0, -1).join(", ")} or ${ways.at(-1)}` : ways[0];
  return `<ul class="go-needs"><li><b>A little ETH for gas</b><span>${gas?.on ? `${esc(gas.amountEth)} ETH is enough to create the agent and open its line. No ETH? A wallet with ${esc(gas.minUsdg)} USDG can get it from us in the next step.` : "Every step is a transaction on Robinhood Chain. Each costs a fraction of a cent."}</span></li>
    ${list ? `<li><b>Something behind the loan</b><span>For 5 USDG: ${list}.</span></li>` : ""}
    ${jobs ? `<li><b>Nothing to lock?</b><span>${jobs}. They take an agent and a little gas. <a class="link" href="#work">See the jobs</a></span></li>` : ""}</ul>`;
}

async function look(id) {
  const [line, seat, stocks, stock3, ethos, jobs] = await Promise.all([
    api(`/api/draw?agent=${id}`).then((x) => (x.kind === "pool" ? null : x), () => null), // read from the chain: a line opened a minute ago counts
    S.ca && S.contracts?.seatVault2 ? api(`/api/seat2?owner=${wallet.address}`).catch(() => null) : null,
    S.contracts?.stockVault3 ? api("/api/stocks").catch(() => null) : null,
    S.contracts?.stockVault3 ? api("/api/stock3").catch(() => null) : null,
    ethosOn() ? ethosLook(id).catch(() => null) : null,
    jobsLine(),
  ]);
  const rows = (stocks?.rows || []).filter((r) => r.status === "open" && r.price > 0);
  const held = await Promise.all(rows.map((r) => new E.Contract(r.token, BAL, g.reader()).balanceOf(wallet.address).then(BigInt, () => 0n)));
  rows.forEach((r, i) => { r.held = held[i]; r.worth = Number(E.formatUnits(held[i], r.decimals || 18)) * r.price; });
  return { line, seat, stock3, ethos, rows: byEase(rows), jobs };
}

const SEAT_WHY = {
  dry: "This vault has no free USDG right now; lines open here again as it is funded.",
  paused: "This vault is not opening new lines right now.",
  price: "New lines wait for a steady price. Try again later.",
  big: "A first line here is at most 50.00 USDG.",
  room: "That is more than this vault has free right now. Try a smaller amount.",
  week: "The vault has opened its limit of new lines for this week.",
};

// what each way would take for `amount6`, and whether this wallet can do it now
function plan(d, amount6) {
  const out = { ethos: null, seat: null, stock: null }, now = g.nowS();
  if (d.ethos) {
    const e = d.ethos, big = !e.stop && amount6 > BigInt(e.line);
    out.ethos = { line: BigInt(e.line), units: 0n, worth6: 0n, have: 0n, dec: 18, enough: true, score: e.profile?.score, stop: big ? "big" : e.stop, why: big ? `This way lends at most ${money(e.line)}. Pick a smaller amount.` : e.why };
  }
  if (d.seat) {
    const k = seatLock(amount6, d.seat), stop = seatStop(k.line, d.seat, now), have = BigInt(d.seat.wallet || 0);
    out.seat = { ...k, have, dec: d.seat.decimals, enough: k.units > 0n && have >= k.units, stop, why: stop === "wait" ? `This wallet can open its next ${SYM()} line from ${g.when(d.seat.mayOpenAt)}.` : SEAT_WHY[stop] || "" };
  }
  if (d.stock3 && d.rows.length) {
    const r = d.rows.find((x) => x.token === pick.token) || d.rows[0], k = stockLock(amount6, r), free = BigInt(d.stock3.free || 0);
    const stop = d.stock3.breaker ? "paused" : free < 5_000_000n ? "dry" : lineFor(amount6) > free ? "room" : "";
    out.stock = { ...k, row: r, have: r.held, dec: r.decimals || 18, enough: k.units > 0n && r.held >= k.units, stop, why: SEAT_WHY[stop] || "" };
  }
  return out;
}

export async function quick(el, ctx, id, { done, skip }) {
  el.innerHTML = `<h3>Borrow with agent #${id}</h3><p class="note" id="doorNote">Reading what your wallet holds…</p>`;
  const known = ctx.agents.find((x) => x.id === id && x.line && !x.defaulted);
  const d = await look(id).catch((e) => { console.warn("[quick]", e); return null; });
  if (!$("#doorNote", el)) return; // the owner moved on while the wallet was read
  if (d?.line || known) {
    el.innerHTML = `<h3>Agent #${id} already has a line</h3><p class="note">${d?.line ? (Number(d.line.available) ? `${about(d.line.available)} of it is free to borrow now.` : esc(d.line.why || "Nothing on it is free to borrow right now.")) : `${about(known.available * 1e6)} of it is free to borrow now.`}</p><div class="input-row"><a class="btn primary" href="#borrow">Open Borrow</a><button class="btn ghost" type="button" id="skip">Connect your AI</button></div>`;
    $("#skip", el).onclick = skip;
    return;
  }
  if (!d || (!d.seat && !d.stock3 && !d.ethos)) {
    el.innerHTML = `<h3>Borrow with agent #${id}</h3><p class="note">The vaults can't be read right now. Try again in a moment.</p><div class="input-row"><button class="btn primary" type="button" id="again">Try again</button><button class="btn ghost" type="button" id="skip">Skip for now</button></div>`;
    $("#again", el).onclick = () => quick(el, ctx, id, { done, skip }); $("#skip", el).onclick = skip;
    return;
  }
  const feeBps = Number(ctx.params?.feeBps || 100);
  let p, lane;
  const draw = () => {
    const six = BigInt(pick.amount) * 1_000_000n;
    p = plan(d, six);
    const ways = ["ethos", "seat", "stock"].filter((k) => p[k]);
    const good = (k) => p[k] && !p[k].stop && p[k].enough;
    if (!pick.lane || !p[pick.lane]) pick.lane = ways.find(good) || least(ways, p) || ways.find((k) => !p[k].stop) || ways[0];
    lane = pick.lane;
    const none = !ways.some(good), low = none ? least(ways, p) : "";
    const w = p[lane], terms = TERMS[lane], days = terms.includes(pick.days) ? pick.days : lane === "seat" ? 10 : 14;
    pick.days = days;
    const fee = feeFor(six, days, feeBps), name = lane === "seat" ? SYM() : lane === "stock" ? w.row.symbol : "";
    const line = (k) => {
      const x = p[k], what = k === "seat" ? SYM() : k === "stock" ? x.row.symbol : "";
      if (x.stop) return x.why;
      if (k === "ethos") return `Nothing to lock. This wallet's Ethos score is ${x.score}, good for one line of ${money(x.line)}, once per person.`;
      const more = x.line > lineFor(six) ? ` The smallest line here is ${money(x.line)} today, so it locks for that.` : "";
      return `Lock about ${tok(x.units, x.dec)} ${what}, worth ${about(x.worth6)}.${more} ${x.enough ? `This wallet holds ${tok(x.have, x.dec)}.` : `This wallet holds ${tok(x.have, x.dec)}, so it needs ${tok(x.units - x.have, x.dec)} more.`}`;
    };
    const tag = (k) => { const x = p[k]; return x.stop === "dry" ? ["being funded", ""] : ["profile", "flagged", "score"].includes(x.stop) ? ["no match", ""] : x.stop ? ["not now", ""] : x.enough ? ["ready", "up"] : ["not enough", ""]; };
    el.innerHTML = `<h3>Borrow with agent #${id}</h3><p class="note">${lane === "ethos" ? "Your Ethos score stands behind the loan. You lock nothing." : "You lock tokens you already hold and borrow USDG. You sell nothing."}</p>
      <div class="qk">
        <fieldset><legend>How much USDG?</legend><div class="qk-amts">${AMOUNTS.map((a) => `<button type="button" data-a="${a}" aria-pressed="${a === pick.amount}">${a}</button>`).join("")}</div></fieldset>
        <fieldset><legend>${p.ethos ? "What stands behind it?" : "What do you lock for it?"}</legend><div class="choice">${ways.map((k) => { const [t, c] = tag(k); return `<label><input type="radio" name="lane" value="${k}"${k === lane ? " checked" : ""}><span><b>${k === "seat" ? SYM() : k === "stock" ? "Stock tokens" : "Your Ethos score"}</b><small>${line(k)}</small></span><span class="pill ${c}">${t}</span></label>`; }).join("")}</div>
        ${lane === "stock" ? `<div class="qk-row"><label for="qkTok">Which stock</label><select class="input" id="qkTok">${d.rows.map((r) => `<option value="${esc(r.token)}"${r === w.row ? " selected" : ""}>${esc(r.symbol)} · ${esc(r.name)} · lends ${r.ltv}%${r.held > 0n ? ` · you hold ${tok(r.held, r.decimals || 18)}` : ""}</option>`).join("")}</select></div>
        <label class="go-check"><input type="checkbox" id="notUs"${pick.ok ? " checked" : ""}> I am not a person of the US, the UK, Canada, Switzerland or a restricted country, and I am not acting for one.</label>` : ""}</fieldset>
        <div class="qk-row"><label for="qkDays">Repay within</label><select class="input" id="qkDays">${terms.map((n) => `<option value="${n}"${n === days ? " selected" : ""}>${day(n)}</option>`).join("")}</select></div>
        <dl class="kv"><dt>You lock</dt><dd>${lane === "ethos" ? "nothing" : w.stop || w.units === 0n ? "—" : `${tok(w.units, w.dec)} ${esc(name)}`}</dd><dt>You get</dt><dd>${money(six)}</dd><dt>You repay</dt><dd>${money(six + fee)} by ${g.when(g.nowS() + days * 86400)}</dd>${lane === "ethos" ? "" : `<dt>Your tokens come back</dt><dd>${lane === "seat" ? "after you repay and wait 7 days" : "when you repay and close the line"}</dd>`}</dl>
      </div>
      ${none ? `<div class="qk-out"><b>This wallet can't open a line yet</b>${low ? `<p>The least to lock for ${money(six)} right now is about ${about(p[low].worth6)} of <span translate="no">${low === "seat" ? SYM() : esc(p[low].row.symbol)}</span>.</p>` : ""}${d.jobs ? `<p>Or earn first: ${d.jobs}, with nothing to lock.</p>` : ""}<div class="input-row">${d.jobs ? `<a class="btn primary" href="#work">See the paid jobs</a>` : ""}<a class="btn ghost" href="#funds">Add funds</a></div></div>` : ""}
      <p class="go-why" id="qkWhy" hidden></p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="lane"${w.stop || !w.enough ? " disabled" : ""}>${lane === "ethos" ? "Borrow" : "Lock and borrow"} ${money(six)}</button><button class="btn ghost" type="button" id="skip">Skip for now</button></div>
      ${lane === "ethos" ? `<p class="hint">Not repaid 3 days after the due date, the loan can be marked defaulted. It stays on this agent's public record for good, and this wallet's agents cannot borrow again.</p>
      <p class="hint">Does someone else stake USDG for your agent? <a class="link" href="#back/${id}">Open Back</a>.</p>` : `<p class="hint">Not repaid 3 days after the due date, the loan can be marked defaulted: the vault keeps ${lane === "seat" ? `at least 75% of the ${SYM()} you locked` : "stock tokens worth what you owe plus 20% (all of them if the stock has no price from the last 2 days)"}, and this wallet's agents cannot borrow again.${lane === "seat" ? ` If ${SYM()} falls until your stake is worth under 2 times what you owe, you have 30 minutes to add more or repay before part of it is sold to repay the loan.` : ""}</p>
      <p class="hint">The amount to lock has 10% to spare, so a small price move does not stop the loan. Does someone else stake USDG for your agent? <a class="link" href="#back/${id}">Open Back</a>. More than 50 USDG on stock tokens? <a class="link" href="#borrow">Open Borrow</a>.</p>`}`;
    $$("[data-a]", el).forEach((b) => { b.onclick = () => { pick.amount = Number(b.dataset.a); draw(); $(`[data-a="${pick.amount}"]`, el).focus(); }; });
    $$("input[name=lane]", el).forEach((r) => { r.onchange = () => { pick.lane = r.value; draw(); $(`input[name=lane][value="${pick.lane}"]`, el).focus(); }; });
    if ($("#qkTok", el)) $("#qkTok", el).onchange = (e) => { pick.token = e.target.value; draw(); };
    if ($("#notUs", el)) $("#notUs", el).onchange = (e) => { pick.ok = e.target.checked; };
    $("#qkDays", el).onchange = (e) => { pick.days = Number(e.target.value); draw(); };
    $("#skip", el).onclick = skip;
    $("#lane", el).onclick = start;
  };
  const start = async () => {
    if (lane === "stock" && !pick.ok) return g.refuse($("#qkWhy", el), "Tick the box about where you live first.");
    const w = p[lane], six = BigInt(pick.amount) * 1_000_000n, term = pick.days * 86400;
    if (lane === "ethos") return finish(await g.steps({
      title: `Borrow ${money(six)} on your Ethos score`,
      intro: "Your wallet asks three times, one after the other. Keep this window open until the last step is done.",
      list: [...ethosSteps(id, d.ethos), { title: `Borrow ${money(six)} for ${day(pick.days)}`, body: `It arrives in your wallet ${M.fmt.short(wallet.address)}.`, run: async (c) => g.firstLoan(c, "", id, six, term, wallet.address) }],
    }), six, term);
    const V = lane === "seat" ? S.contracts.seatVault2 : S.contracts.stockVault3, T = lane === "seat" ? d.seat.token : w.row.token, name = lane === "seat" ? SYM() : w.row.symbol;
    const abi = lane === "seat" ? SEAT : STOCK, amt = `${tok(w.units, w.dec)} ${name}`;
    finish(await g.steps({
      title: `Lock ${amt}, borrow ${money(six)}`,
      intro: "Your wallet asks a few times, one after the other. Keep this window open until the last step is done.",
      list: [
        { title: `Approve ${amt}`, body: "Lets the vault take exactly this amount.", skip: async () => ((await g.allowance(T, V)) >= w.units ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.token(T, true), "approve", [V, w.units]) },
        g.operatorStep(id, V),
        { title: "Agree to the line (a signature, no gas)", body: "Lets the vault put its USDG behind your agent.", run: async (c) => { const v = new E.Contract(V, abi, g.reader()); const s = await g.signConsent(id, await v.sponsorId()); c.data.c = s.c; c.data.sig = s.sig; c.say("Signed."); } },
        { title: `Lock ${amt}`, body: lane === "seat" ? "It stays yours. Ask for it back once the loan is repaid; the wait is 7 days." : "They stay yours. Repay and close the line, and they come back.", run: async (c) => { const v = new E.Contract(V, abi, await g.connect()); await c.tx(v, lane === "seat" ? "open" : "deposit", lane === "seat" ? [id, w.units, w.line, c.data.c, c.data.sig] : [id, T, w.units, c.data.c, c.data.sig]); c.data.locked = true; } },
        { title: `Borrow ${money(six)} for ${day(pick.days)}`, body: `It arrives in your wallet ${M.fmt.short(wallet.address)}.`, run: async (c) => g.firstLoan(c, V, id, six, term, wallet.address) },
      ],
    }), six, term);
  };
  const finish = (r, six, term) => {
    if (r.data.loanId != null) { done({ amount6: six, owed6: r.data.owed, loanId: r.data.loanId, due: g.nowS() + term, lane }); return; }
    if (r.data.locked) { toast("The line is open. Borrow on it here."); location.hash = "#borrow"; setTimeout(() => ctx.refresh(), 1500); return; }
    if (r.data.receipts || r.data.failed) quick(el, ctx, id, { done, skip }); // read the wallet and the vaults again
  };
  draw();
}
