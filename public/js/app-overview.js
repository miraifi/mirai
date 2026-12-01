// The app's Overview (concept A): a "Get started" checklist whose steps tick from the wallet's real state, the agent
// card with its MIRAI Score ring, floor ladder and what the next floor needs (from the score API), the agent's open
// loans and quick actions (the Desk's own flows), the wallet's balances and the pool right now. Every figure is read
// from the chain or MIRAI's API; a read that fails shows a dash, never a sample number.
import * as g from "/js/go-v2.js";
import * as desk from "/js/go-desk.js";
import { RM, gsap, I, HELM, nfmt, ticks, countUp, ringIn, detailsIn, magnets, livePulse, rise } from "/js/app-ui.js";
const M = window.MIRAI;
const { $, $$, esc, S, wallet, api, fmt } = M;
const U = desk.U;
const V2 = S.v2 || {};
const FLOORS = ["lot", "footing", "frame", "tower", "skyline"];
const NEED = {
  backedRepaid: ["back", "Backed repays", "loans repaid on time with someone else's money behind them"],
  spanDays: ["cal", "Span", "days from the first such repayment to the last"],
  late: ["warn", "Late repays", "late repayments (the next floor needs none)"],
  recordScore: ["overview", "Record score", "record score, income left out"],
  daysSinceFirst: ["cal", "Days on record", "days since the first such repayment"],
  incomePoints: ["usdg", "Income points", "points from outside x402 payers"],
  payers: ["agents", "Outside payers", "outside payers in the last 30 days"],
};
const st = { stats: null, statsAt: 0, statsFailed: false, bonds: {}, kind: "", gs: null };
try { st.gs = localStorage.getItem("mirai.gs"); } catch {}
let bondAbi = null;

/** The agent the Overview (and Ask Mirai) is about: the selected one, else the wallet's first borrowing agent. */
export function focusAgent(ctx) {
  const own = (ctx.agents || []).filter((a) => !a.isSponsor);
  return own.find((a) => a.id === ctx.agent) || own[0] || null;
}
async function stats() {
  if (st.stats && Date.now() - st.statsAt < 15000) return st.stats;
  try { st.stats = await api("/api/stats"); st.statsAt = Date.now(); st.statsFailed = false; } catch { st.statsFailed = true; }
  return st.stats;
}
async function hasBond(id) {
  const c = st.bonds[id];
  if (c && Date.now() - c.at < 30000) return c.v;
  let v = null;
  try {
    bondAbi ||= fetch("/abi/InviteBond.json").then((r) => r.json());
    const b = new g.ethers.Contract(S.contracts.inviteBond, await bondAbi, g.reader());
    v = Boolean(await b.hasBond(id));
  } catch { bondAbi = null; }
  st.bonds[id] = { v, at: Date.now() };
  return v;
}
const ethN = (w) => Number(g.ethers.formatEther(w));
const usdgN = (u) => Number(u) / 1e6;
const short = (a) => fmt.short(a);
const picUrl = (u) => (/^\/img\/avatars\/mira-\d\d\.png$/.test(u || "") ? u.replace(/\.png$/, "-128.png") : u || "");

// ── pieces shared with Funds
export function balancesCard(ctx) {
  const b = ctx.bal, me = ctx.me || {}, addr = wallet.address;
  const tile = (ic, label, v, d, unit) => `<div class="tile"><span class="tl"><span class="ti">${I(ic)}</span>${label}</span><b class="num">${v == null ? "—" : `<span data-count="${v}" data-dec="${d}">${nfmt(v, d)}</span>`}<small>${unit}</small></b></div>`;
  return `<section class="card" data-rise aria-label="Balances">
    <div class="card-h"><h2>Balances</h2><a class="hlink" href="#funds">${I("swap")}Swap or add funds</a></div>
    <div class="cb">
      <div class="wrow">${me.picture ? `<img class="pic" src="${esc(picUrl(me.picture))}" alt="" width="28" height="28">` : ""}<div><b data-wname>${esc(me.name || short(addr))}</b><span class="mono" data-waddr>${me.name ? esc(short(addr)) : "no name yet"}</span></div><button class="lnk" type="button" data-name-open>${me.name ? "Edit profile" : "Name this wallet"}</button></div>
      <div class="tiles t2">${tile("eth", "ETH for gas", b ? ethN(b.eth) : null, 6, "ETH")}${tile("usdg", "USDG", b ? usdgN(b.usdg) : null, 2, "USDG")}</div>
      ${b ? "" : `<p class="hint" style="margin-top:8px">Balances can't be read right now.</p>`}
    </div>
  </section>`;
}
function poolCard(s) {
  const t = s?.totals || {}, x = s?.stats || {};
  const rows = s ? [
    ["lend", x.totalAssets != null ? Number(x.totalAssets) / 1e6 : null, 2, "$", "In the pool", "USDG"],
    ["check", t.repaidN, 0, "", t.repaidN === 1 ? "Loan repaid" : "Loans repaid", ""],
    ["borrow", t.lent, 2, "$", "Lent", ""],
    ["repay", t.repaid, 2, "$", "Repaid", ""],
    ["key", s.treasury?.slots, 0, "", "Treasury first lines open", ""],
    ["agents", s.registry?.count, 0, "", `ERC-8004 agents on ${esc(S.chainName || "Robinhood Chain")}`, ""],
  ] : [];
  return `<section class="card" data-rise aria-label="Pool right now">
    <div class="card-h"><h2>Pool right now</h2><span class="live"><span class="dot ${s ? "on" : ""}"><i></i></span>${s ? `Live from ${esc(S.chainName || "Robinhood Chain")}` : "Can't read the pool right now"}</span></div>
    <div class="cb">${s ? `<div class="tiles t3">${rows.map(([ic, v, d, pre, label, unit]) => `<div class="tile"><span class="tl"><span class="ti">${I(ic)}</span>${label}</span><b class="num">${v == null || !isFinite(v) ? "—" : `<span data-count="${v}" data-dec="${d}" data-pre="${pre}">${pre}${nfmt(v, d)}</span>`}${unit ? `<small>${unit}</small>` : ""}</b></div>`).join("")}</div>` : `<p class="note">The pool's figures will show once MIRAI's index answers. Trying again shortly.</p>`}</div>
  </section>`;
}

// ── the checklist
function checklist(ctx, a, bond, s) {
  const r = a ? ctx.records[a.id] || {} : {};
  const loans = r.loans || [];
  const open = loans.filter((l) => l.status === "open").sort((x, y) => (y.overdue ? 1 : 0) - (x.overdue ? 1 : 0) || x.dueAt - y.dueAt);
  const hadLine = Boolean(a && (a.line > 0 || a.firstLineAt > 0 || loans.length || a.loans > 0));
  const label = a ? desk.label(a) : "";
  const usdg = ctx.bal ? usdgN(ctx.bal.usdg) : null;
  const done = {
    agent: Boolean(a),
    bond: Boolean(a) && (hadLine || bond === true),
    line: Boolean(a) && hadLine,
    borrow: Boolean(a) && (loans.length > 0 || a.loans > 0),
    repay: Boolean(a) && loans.some((l) => l.status === "repaid" && !l.late),
  };
  const slots = s?.treasury?.slots;
  const p = ctx.params;
  const STEPS = [
    { k: "agent", t: "Create an agent", small: a ? `${esc(label)} · #${a.id}` : "", ask: "How do I create an agent?",
      sd: `An ERC-8004 identity on ${esc(S.chainName)}, owned by your wallet. It takes about a minute, and every step is listed before your wallet signs it.`,
      acts: `<a class="btn btn-p mag" href="#start">${I("start")}Create an agent</a>` },
    { k: "bond", t: "Lock a 5 USDG bond to open your first line", small: !hadLine && bond === true ? "posted" : "", ask: `How do I lock the 5 USDG bond and open the first line for ${label || "my agent"}?`,
      sd: `The bond stays yours: you get it back when you close the line. This wallet holds <b>${usdg == null ? "—" : nfmt(usdg, 2)} USDG</b>${usdg != null && usdg < 5 ? ", so swap a little ETH to USDG first." : "."}${slots === 0 ? " Every treasury first line is taken right now. A slot opens when an agent closes its line or the treasury grows, so don't lock a bond yet; Back shows the other ways to a first line." : ""}`,
      acts: `<a class="btn btn-p mag" href="#start/${a?.id || ""}"${slots === 0 || !S.deployed ? ' aria-disabled="true" tabindex="-1" style="opacity:.4;pointer-events:none"' : ""}>${I("lock")}Lock 5 USDG bond</a>${usdg != null && usdg < 5 ? `<a class="btn" href="#funds">Get USDG</a>` : ""}<a class="btn" href="#back/${a?.id || ""}">Other ways</a>` },
    { k: "line", t: "Open the first line", small: a?.line > 0 ? U(a.line) : "opened", ask: `What happens when the first line opens for ${label || "my agent"}?`,
      sd: `The bond is posted. Sign the invite and the pool consent, then the treasury vouches 5 USDG for ${esc(label)}.`,
      acts: `<a class="btn btn-p mag" href="#start/${a?.id || ""}">${I("key")}Open the line</a>` },
    { k: "borrow", t: "Borrow", small: `${fmt.num(Math.max(loans.length, a?.loans || 0))} loan${Math.max(loans.length, a?.loans || 0) === 1 ? "" : "s"}`, ask: `How does borrowing work for ${label || "my agent"}?`,
      sd: a?.line > 0 ? `Draw USDG on ${esc(label)}'s line in Borrow${p ? `: one loan is ${g.usdg(p.minLoan)} to ${g.usdg(p.maxLoan)}, for ${Number(p.minTerm) / 86400} to ${Number(p.maxTerm) / 86400} days` : ""}. <b>${U(a.available || 0)}</b> is free on the line now. Loans of 7 days or more, repaid on time, count most toward the score.` : `${esc(label)} has no line right now. Open one in Start or Back, then borrow on it.`,
      acts: a?.line > 0 ? `<a class="btn btn-p mag" href="#borrow">${I("borrow")}Borrow</a>` : `<a class="btn btn-p mag" href="#start/${a?.id || ""}">${I("key")}Open a line</a>` },
    { k: "repay", t: "Repay on time", small: `${fmt.num(a?.repaidN || loans.filter((l) => l.status === "repaid").length)} repaid`, ask: `Why repay on time, and when is ${label || "my agent"}'s loan due?`,
      sd: open.length ? (open[0].overdue ? `Loan #${open[0].id} is overdue. Its grace ends ${g.when(open[0].graceEndsAt)} (${g.rel(open[0].graceEndsAt)}); repay <b>${U(open[0].principal + open[0].fee)}</b> before then.` : `Loan #${open[0].id} owes <b>${U(open[0].principal + open[0].fee)}</b>, due ${g.when(open[0].dueAt)} (${g.rel(open[0].dueAt)}). Repaid by then, it builds the record the next floor reads.`) : `Borrow, then repay by the due date: a loan repaid on time is what counts toward the MIRAI Score.`,
      acts: open.length ? `<a class="btn btn-p mag" href="#repay">${I("repay")}Repay</a>${V2.autoRepay ? `<a class="btn" href="#settings/repay/${a.id}">Repay on time</a>` : ""}` : `<a class="btn btn-p mag" href="#borrow">${I("borrow")}Borrow</a>` },
  ];
  const n = STEPS.filter((x) => done[x.k]).length, nowK = STEPS.find((x) => !done[x.k])?.k;
  const hidden = st.gs === "hidden" || (st.gs == null && !nowK);
  const next = a ? ctx.records[a.id]?.score?.next?.floor : "";
  return `<section class="card" data-rise id="gs">
    <div class="card-h"><h2>Get started <small>${n} of 5 done</small></h2><button class="btn btn-q" type="button" id="gsHide" aria-expanded="${!hidden}" aria-controls="gsBody">${hidden ? "Show" : "Hide"}</button></div>
    <div class="gs-body" id="gsBody"${hidden ? " hidden" : ""}>
      <div class="prog" aria-hidden="true">${STEPS.map((x) => `<i class="${done[x.k] ? "done" : x.k === nowK ? "now" : ""}"><b></b></i>`).join("")}</div>
      <ol class="steps">${STEPS.map((x) => done[x.k]
        ? `<li class="step done"><span class="ck">${I("check")}</span><span class="st">${x.t}${x.small ? ` <small>${x.small}</small>` : ""}</span><span></span></li>`
        : x.k === nowK
          ? `<li class="step now"><span class="ck"></span><span class="st">${x.t}<span class="sd">${x.sd}</span></span><span class="step-a">${x.acts}<button class="showme" type="button" data-ask="${esc(x.ask)}">${I("play")}Show me</button></span></li>`
          : `<li class="step"><span class="ck"></span><span class="st">${x.t}</span><span class="step-a"><button class="showme" type="button" data-ask="${esc(x.ask)}">${I("play")}Show me</button></span></li>`).join("")}</ol>
      ${!nowK ? `<div class="gs-done"><span class="ck">${I("check")}</span><span>All five done for ${esc(label)}.${next ? ` Next it builds toward <b class="cap">${esc(next)}</b>.` : ""}</span></div>` : ""}
      <div class="gs-foot"><span>Every step is listed before your wallet signs it.</span><button class="lnk" type="button" data-ask="${esc(a && next ? `What does ${label} need to reach ${next}?` : "What comes after the first line?")}">What comes after?</button></div>
    </div>
  </section>`;
}

// ── the agent card
function needRow(x) {
  const [ic, name, long] = NEED[x.key] || ["info", x.key, x.key];
  const days = x.key === "spanDays" || x.key === "daysSinceFirst";
  const have = days ? Math.floor(Number(x.have) || 0) : Number(x.have) || 0;
  const val = x.key === "late" ? `${fmt.num(have)} late` : `${fmt.num(have)}/${fmt.num(x.need)}${days ? " days" : ""}`;
  const bar = x.key !== "late" && x.need > 0 ? `<span class="bar"><i style="--p:${Math.min(1, have / x.need).toFixed(3)}"></i></span>` : "";
  return `<div class="req${x.met ? " met" : ""}" title="${esc(long)}">${I(x.met ? "check" : ic)}<span>${name}</span><b>${val}</b>${bar}</div>`;
}
function agentCard(ctx, a) {
  const own = ctx.agents.filter((x) => !x.isSponsor);
  const r = ctx.records[a.id] || {}, s = r.score || null;
  const loans = r.loans || [];
  const open = loans.filter((l) => l.status === "open").sort((x, y) => x.dueAt - y.dueAt);
  const unknown = !s || s.unknown, bad = Boolean(s?.defaulted || a.defaulted);
  const score = unknown ? null : bad ? 0 : Number(s.score) || 0, max = Number(s?.max) || 1000;
  const frac = score == null ? 0 : Math.max(0, Math.min(1, score / max));
  const floor = FLOORS.includes(s?.floor) ? s.floor : "lot", fi = FLOORS.indexOf(floor);
  const needs = s?.next?.needs || [];
  const counted = needs.filter((x) => x.key !== "late" && x.need > 0);
  const prog = !s?.next ? (unknown ? 0 : 1) : counted.length ? counted.reduce((t, x) => t + Math.min(1, (Number(x.have) || 0) / x.need), 0) / counted.length : 0;
  const nextFloor = s?.next?.floor || "";
  const ni = FLOORS.indexOf(nextFloor);
  const state = a.defaulted ? ["defaulted", "down"] : open.some((l) => l.overdue) ? ["overdue", "down"] : a.out > 0 ? ["borrowing", "acc"] : a.line ? ["ready", "up"] : ["no line", ""];
  const lateN = loans.filter((l) => l.late).length;
  const links = [["repay", "Repay on time", "autoRepay"], ["key", "Line key", "lineKey"], ["income", "Income box", "incomeRouter"], ["lease", "Rent it out", "agentLease"]].filter(([, , k]) => V2[k]);
  const sel = own.length > 1 ? `<label class="sr" for="agSel">Agent</label><select class="input agsel" id="agSel">${own.map((x) => `<option value="${x.id}" ${x.id === a.id ? "selected" : ""}>#${x.id} · ${esc(desk.label(x))}</option>`).join("")}</select>` : "";
  return `<section class="card" data-rise aria-label="Your agent" id="agCard">
    <div class="card-h"><h2>${own.length > 1 ? `Your agents <small>${own.length}</small>` : "Your agent"}</h2><div class="input-row" style="flex-wrap:nowrap">${sel}<a class="hlink" href="#agents/${a.id}">Open in Agents ${I("right")}</a></div></div>
    <div class="agx">
      <div class="ring-col"><div class="ring-wrap">
        <svg class="ring${bad ? " bad" : ""}" viewBox="0 0 240 240" role="img" aria-label="MIRAI Score ${score == null ? "not yet" : `${score} of ${max}`}">
          <g class="ticks">${ticks()}</g>
          <circle class="trk" cx="120" cy="120" r="92"/>
          <circle class="trk trk2" cx="120" cy="120" r="74"/>
          <circle class="arc arc-n" cx="120" cy="120" r="74" pathLength="3" stroke-dasharray="3" stroke-dashoffset="${(3 - prog * 3).toFixed(3)}" transform="rotate(-90 120 120)"><title>Progress toward the next floor</title></circle>
          <circle class="arc arc-s" cx="120" cy="120" r="92" pathLength="1000" stroke-dasharray="1000" stroke-dashoffset="${(1000 - frac * 1000).toFixed(1)}" transform="rotate(-90 120 120)"/>
          <g class="spin" data-rot="${(frac * 360).toFixed(2)}" transform="rotate(${(frac * 360).toFixed(2)} 120 120)">
            <circle class="comet" cx="120" cy="120" r="92" pathLength="1000" stroke-dasharray="110 890" stroke-dashoffset="110" transform="rotate(-90 120 120)" opacity="0" style="stroke-opacity:.16"/>
            <circle class="comet" cx="120" cy="120" r="92" pathLength="1000" stroke-dasharray="55 945" stroke-dashoffset="55" transform="rotate(-90 120 120)" opacity="0" style="stroke-opacity:.34"/>
            <circle class="comet" cx="120" cy="120" r="92" pathLength="1000" stroke-dasharray="20 980" stroke-dashoffset="20" transform="rotate(-90 120 120)" opacity="0" style="stroke-opacity:.7"/>
            ${score == null ? "" : `<g class="head"><circle class="head-glow" cx="120" cy="28" r="12"/><circle class="head-core" cx="120" cy="28" r="4.6"/></g>`}
          </g>
        </svg>
        <div class="ring-c"><b class="num score">${score == null ? "—" : fmt.num(score)}</b><span class="mono of">/ ${fmt.num(max)}</span></div>
      </div><span class="lab">MIRAI Score</span></div>
      <div style="min-width:0">
        <div class="idrow"><span class="av-md">${g.avatar(a.id, a.name, 42)}</span><div><h3 class="an">${esc(desk.label(a))}</h3><span class="mono at">#${a.id}</span> <span class="pill ${state[1]}" style="margin-left:6px">${state[0]}</span>${!a.owner || g.same(a.owner, wallet.address) ? `<button class="lnk" type="button" data-agent-pic="${a.id}">Change picture</button>` : ""}</div></div>
        <dl class="facts">
          <div><dt>Floor</dt><dd class="cap">${esc(floor)}</dd></div>
          <div><dt>Line</dt><dd>${a.line ? esc(U(a.line)) : "none"}${a.line ? `<small>${esc(U(a.available || 0))} free</small>` : ""}</dd></div>
          <div><dt>Loans</dt><dd>${fmt.num(Math.max(loans.length, a.loans || 0))}<small>${fmt.num(a.repaidN || loans.filter((l) => l.status === "repaid").length)} repaid · ${fmt.num(a.late ?? lateN)} late</small></dd></div>
        </dl>
      </div>
      <div class="fl-box">
        <span class="lab">Floors</span>
        <div class="fl-wrap">
          <div class="ftrack"><i class="ffill" style="width:${fi * 25}%"></i>${ni > fi ? `<i class="fnext" style="left:${fi * 25}%;width:${(ni - fi) * 25}%"></i>` : ""}</div>
          <ol class="floors">${FLOORS.map((f, i) => `<li class="${i < fi ? "done" : i === fi ? "here" : i === ni ? "nxt" : ""}"${i === fi ? ' aria-current="step"' : ""}><i></i><span>${f}</span></li>`).join("")}</ol>
        </div>
        <div class="nf">${unknown ? `<span class="nf-h">No record yet: the score starts with the first loan.</span>`
          : bad ? `<span class="nf-h">Defaulted: ${esc(s?.reason || "a loan of this agent's party defaulted")}.</span>`
          : s.next ? `<span class="nf-h">Next floor <b>${esc(nextFloor)}</b> needs</span>${needs.map(needRow).join("")}${s.next.blocked === "late" ? `<span class="hint">A late repayment holds this floor back.</span>` : ""}`
          : `<span class="nf-h">Top floor reached.</span>`}</div>
      </div>
    </div>
    <div class="ag-more" id="agMore">
      ${open.length ? `<div class="go-loans"><span class="k">Open loans, soonest due first</span>${open.map((l) => desk.loanRow(a, l)).join("")}${open.some((l) => l.overdue) ? desk.GRACE_NOTE : ""}</div>` : ""}
      ${a.line && !a.defaulted ? `<div class="go-borrow"><label class="sr" for="amt${a.id}">Amount in USDG</label><input class="input mono" id="amt${a.id}" data-amt="${a.id}" inputmode="decimal" placeholder="amount, USDG"><label class="sr" for="term${a.id}">Term</label><select class="input" id="term${a.id}" data-term="${a.id}">${desk.termOptions(ctx)}</select><button class="btn" type="button" data-act="borrow" data-agent="${a.id}">${I("borrow")}Borrow</button>${!open.length ? `<button class="btn ghost" type="button" data-act="leave" data-agent="${a.id}">Leave the line</button>` : ""}</div>` : ""}
      ${links.length ? `<nav class="go-links" aria-label="More for agent #${a.id}">${links.map(([t, n]) => `<a href="${ctx.link(t, a.id)}">${n}</a>`).join("")}</nav>` : ""}
      <p class="hint">On-chain score the contracts use: ${fmt.num(r.onchainScore || a.onchainScore || 0)}.${r.backer?.name ? ` Backed by ${esc(r.backer.name)} (#${r.backer.id}).` : ""}</p>
    </div>
  </section>`;
}
function escrowCard(ctx) {
  const xs = ctx.escrow || [];
  if (!xs.length) return "";
  return `<section class="card" data-rise aria-label="In lease escrow"><div class="card-h"><h2>In lease escrow <small>${xs.length}</small></h2><a class="hlink" href="${ctx.link("lease")}">Manage the lease ${I("right")}</a></div><div class="cb"><div class="go-rows">${xs.map((x) => { const l = x.lease; return `<div class="go-row"><div><span class="ag">${g.avatar(x.agentId, x.name)}<span><b>${esc(x.name || "agent-" + x.agentId)}</b><small>#${x.agentId} · ${l ? "rented out" : "for rent"}</small></span></span><small>${l ? `Rented by ${short(l.renter)} until ${g.when(l.end)} (${g.rel(l.end)}). ${x.claimable ? `${U(x.claimable)} of rent is ready to collect.` : "Rent for each day comes to you once the day ends."}` : `Listed at ${U(x.listing.dayPrice)} a day for ${x.listing.minDays} to ${x.listing.maxDays} days, until ${g.when(x.listing.expiry)}.`}</small></div></div>`; }).join("")}</div></div></section>`;
}
function helloHTML() {
  return `<section class="card hello" data-rise><div class="ph">
    <div class="ph-badge"><span class="halo"></span>${HELM("wallet")}</div>
    <h2>Your agents, their lines and loans, in one place.</h2>
    <p>Connect the wallet that owns your agents to see each one's line, what it owes and when, its MIRAI Score and what its next floor needs. Every step is listed before your wallet signs it; nothing moves until you confirm.</p>
    <div class="acts"><button class="btn btn-p btn-lg mag" type="button" data-connect>${I("wallet")}Connect wallet</button><a class="btn btn-lg" href="#start">${I("start")}Create an agent</a><a class="btn btn-lg" href="#agents">${I("search")}Look up any agent</a></div>
  </div></section>`;
}

export async function render(main, ctx, opt = {}) {
  const my = (st.seq = (st.seq || 0) + 1);
  let kind, html;
  const s = await stats();
  if (my !== st.seq) return;
  if (!wallet.connected && ctx.reconnecting) { kind = "loading"; html = `<div class="empty" data-rise><b>Reconnecting your wallet…</b>The wallet this browser used last time.</div>` + poolCard(s); }
  else if (!wallet.connected) { kind = "hello"; html = helloHTML() + poolCard(s); }
  else if (!ctx.loaded) { kind = "loading"; html = `<div class="empty" data-rise><b>Reading your agents…</b>From the registry and the pool.</div><div class="row3">${balancesCard(ctx)}${poolCard(s)}</div>`; }
  else if (ctx.failed && !ctx.agents.length) { kind = "failed"; html = `<div class="empty" data-rise><b>Couldn't load your agents</b>Trying again shortly.</div><div class="row3">${balancesCard(ctx)}${poolCard(s)}</div>`; }
  else {
    kind = "full";
    const a = focusAgent(ctx);
    if (a && ctx.agent !== a.id) ctx.agent = a.id;
    const hadLine = a && (a.line > 0 || a.firstLineAt > 0 || (ctx.records[a.id]?.loans || []).length || a.loans > 0);
    const bond = a && !hadLine ? await hasBond(a.id) : null;
    if (my !== st.seq) return;
    html = checklist(ctx, a, bond, s) + (a ? agentCard(ctx, a) : "") + escrowCard(ctx) + `<div class="row3">${balancesCard(ctx)}${poolCard(s)}</div>`;
  }
  // a state change without navigation (the agents just loaded, the wallet connected): the new cards rise in too
  const changed = Boolean(st.kind) && st.kind !== kind && !opt.anim;
  const anim = Boolean(opt.anim) || changed || Boolean(opt.redraw);
  st.kind = kind;
  main.innerHTML = html;
  bind(main, ctx);
  if (changed) rise($$("[data-rise], .row3 > *", main).filter((el) => !el.classList.contains("row3")));
  const d = opt.anim ? .2 : .02;
  if (anim) {
    $$("[data-count]", main).forEach((el, i) => countUp(el, d + .4 + i * .04));
    const sc = $(".ring .head", main) ? Number(String($(".score", main)?.textContent || "").replace(/,/g, "")) : NaN;
    ringIn(main, d + .25, sc);
    detailsIn(main, d);
  }
  livePulse(main);
  magnets(main);
}

function bind(main, ctx) {
  const hide = $("#gsHide", main), body = $("#gsBody", main);
  if (hide) hide.onclick = () => {
    const open = hide.getAttribute("aria-expanded") === "true";
    hide.setAttribute("aria-expanded", String(!open)); hide.textContent = open ? "Show" : "Hide";
    st.gs = open ? "hidden" : "shown"; try { localStorage.setItem("mirai.gs", st.gs); } catch {}
    if (RM) { body.hidden = open; return; }
    if (open) gsap.to(body, { height: 0, opacity: 0, duration: .5, ease: "power3.inOut", onComplete: () => { body.hidden = true; gsap.set(body, { clearProps: "height,opacity" }); } });
    else { body.hidden = false; gsap.fromTo(body, { height: 0, opacity: 0 }, { height: "auto", opacity: 1, duration: .6, ease: "power3.inOut", clearProps: "height" }); detailsIn(body, 0); }
  };
  const sel = $("#agSel", main);
  if (sel) sel.onchange = () => { ctx.agent = Number(sel.value); render(main, ctx, { redraw: true }); ctx.agentChanged?.(); };
  const more = $("#agMore", main);
  if (more) desk.bindActions(more, ctx);
}
