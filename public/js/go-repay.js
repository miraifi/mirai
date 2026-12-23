// Go mode · Repay on time (AutoRepay v2). Two plans per agent: the owner's (pays only loans the owner marks with
// cover) and the declared agent wallet's (pays the agent's loans under its current owner). A keeper repays a loan in
// full in the hours before it is due, from the plan's payer; the payer's approval and budget bound every run.
const M = window.MIRAI;
import * as g from "/js/go-v2.js";
import { REPAY_STATUS } from "/js/go-words.js";
const { $, esc, wallet, S } = M;
const OWNER = 0, WALLET = 1;

const WHAT = `AutoRepay repays an agent's loans in the hours before they are due, from USDG the agent's owner, or the agent's own declared wallet, set aside for it. Each plan has a cap per loan and a budget; a run pays the whole amount due or nothing, and AutoRepay holds nothing between runs.`;
const WILL = `<ul><li>An owner plan repays only the loans the owner marks, so a loan a leaked agent key took is never paid from the owner's wallet.</li><li>A wallet plan repays from the agent's declared wallet, never when that wallet is the owner's own address.</li><li>Plans stop by themselves when the agent changes hands.</li></ul>`;

export async function render(el, ctx) {
  if (!g.live("autoRepay")) { el.innerHTML = g.notLive("Repay on time", WHAT, WILL); return; }
  if (!wallet.connected) { el.innerHTML = g.needWallet("Connect the wallet that owns the agent, or the agent's declared wallet, to set a plan."); return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b></div>`; return; }
  el.innerHTML = g.picker(ctx, { other: true }) + `<div id="rpBody"><div class="empty"><b>Reading AutoRepay…</b></div></div>`;
  g.bindPicker(el, ctx, "repay");
  const id = ctx.agent;
  if (!id && id !== 0) return;
  const body = $("#rpBody", el);
  let s;
  try { s = await readAll(id); } catch (e) { body.innerHTML = `<div class="empty"><b>AutoRepay can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  body.innerHTML = view(id, s);
  bind(el, ctx, id, s);
}

async function readAll(id) {
  const ar = await g.v2("autoRepay"), reg = await g.registry(), pl = await g.pool();
  const [owner, wal, ownerPlan, walletPlan, ep, win, haltedUntil, allowance, bal] = await Promise.all([
    reg.ownerOf(id), reg.getAgentWallet(id).catch(() => g.ZERO), ar.planOf(id, OWNER), ar.planOf(id, WALLET), ar.epochsOf(id), ar.window(), ar.haltedUntil(),
    g.allowance(S.contracts.usdg, g.V2.autoRepay), (await g.usdgToken()).balanceOf(wallet.address),
  ]);
  const loans = await g.openLoans(id);
  const rows = await Promise.all(loans.map(async (l) => {
    const [q, cov, ln, opens] = await Promise.all([ar.check(l.id), ar.coveredIn(l.id), pl.loans(l.id), ar.opensAt(l.id)]);
    return { ...l, q, covered: Number(cov) !== 0 && Number(cov) === Number(ep.ownerEpoch), borrowerOwner: ln.borrowerOwner, due: BigInt(ln.principal) + BigInt(ln.fee) + BigInt(ln.premium), opens: Number(opens) };
  }));
  const alive = (p, kind) => p.on && g.same(p.owner, owner) && Number(p.epoch) === Number(kind === OWNER ? ep.ownerEpoch : ep.pairEpoch) && (kind === OWNER || (g.same(p.funder, wal) && !g.same(wal, owner)));
  return { owner, wal: wal === g.ZERO ? "" : wal, ownerPlan, walletPlan, ownerAlive: alive(ownerPlan, OWNER), walletAlive: alive(walletPlan, WALLET), ep, win: Number(win), haltedUntil: Number(haltedUntil), allowance, bal, rows };
}

function planLine(p, alive) {
  if (!p.on) return `<p class="note">Off.</p>`;
  const left = BigInt(p.budget) - BigInt(p.spent);
  return `<dl class="kv"><dt>State</dt><dd>${alive ? "on" : "stopped"}</dd><dt>Most per loan</dt><dd>${g.usdg(p.capPerLoan)}</dd><dt>Budget</dt><dd>${g.usdg(p.budget)}</dd><dt>Spent</dt><dd>${g.usdg(p.spent)}</dd><dt>Left</dt><dd>${g.usdg(left)}</dd><dt>Also in the grace period</dt><dd>${p.late ? "yes" : "no"}</dd><dt>Paid from</dt><dd>${g.shortA(p.funder)}</dd></dl>${alive ? "" : `<p class="go-why">This plan no longer pays: the agent changed hands, or its declared wallet changed, after it was set. Set it again to turn it back on.</p>`}`;
}
function form(kind, p, s) {
  const cap = p.on ? g.usdgText(p.capPerLoan) : "", bud = p.on ? g.usdgText(p.budget) : "";
  const k = kind === OWNER ? "o" : "w";
  return `<div class="go-form">
    <div class="field"><label for="${k}Cap">Most per loan, USDG</label><input class="input mono" id="${k}Cap" inputmode="decimal" value="${esc(cap)}" placeholder="e.g. 52"></div>
    <div class="field"><label for="${k}Bud">Budget in all, USDG</label><input class="input mono" id="${k}Bud" inputmode="decimal" value="${esc(bud)}" placeholder="e.g. 200"></div>
    <label class="go-check wide"><input type="checkbox" id="${k}Late" ${p.on && p.late ? "checked" : ""}> Also repay in the pool's grace period. The loan then counts as late, but it doesn't default.</label>
  </div>
  ${p.on ? `<label class="go-check"><input type="checkbox" id="${k}Zero"> When turning off, also set this wallet's approval to AutoRepay back to 0. That stops every plan this wallet pays for, on every agent.</label>` : ""}
  <p class="go-why" id="${k}Why" hidden></p>
  <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" data-rp="set" data-kind="${kind}">${p.on ? "Change the plan" : "Turn on"}</button>${p.on ? `<button class="btn ghost" type="button" data-rp="off" data-kind="${kind}">Turn off</button>` : ""}</div>`;
}

// each part in its own element, so a language file can hold every part once instead of every mix of them
const parts = (list, sep = "<span> · </span>") => list.filter(Boolean).map((t) => `<span>${t}</span>`).join(sep);

function view(id, s) {
  const mine = g.same(s.owner, wallet.address), isWallet = s.wal && g.same(s.wal, wallet.address);
  const halted = s.haltedUntil > g.nowS() ? `<p class="go-why">The guardian paused automatic repayments until ${g.when(s.haltedUntil)}. Repay by hand on the Desk meanwhile; it always works.</p>` : "";
  const ownerBox = `<div class="action-box notch"><h3>From the owner's wallet</h3>
    <p class="note">Repays only the loans you mark, in the last ${Math.round(s.win / 3600)} hours before each is due. Go mode marks each loan you take on the Desk right after the borrow; mark older ones below.</p>
    ${planLine(s.ownerPlan, s.ownerAlive)}
    ${mine ? form(OWNER, s.ownerPlan, s) + `<p class="hint">Your USDG: ${g.usdg(s.bal)} · your approval to AutoRepay: ${g.usdg(s.allowance)}. A run takes the full amount due from this wallet, so keep both above the plan's cap.</p>` : `<p class="hint">Only the agent's owner ${g.shortA(s.owner)} sets this plan.</p>`}
  </div>`;
  let walletInner;
  if (!s.wal) walletInner = `<p class="note">This agent declares no agent wallet in the ERC-8004 registry, so there is no wallet plan to set. Declare one there first (the agent's own key, never the owner's address).</p>`;
  else if (g.same(s.wal, s.owner)) walletInner = `<p class="go-why">The declared wallet is the owner's own address. AutoRepay refuses a wallet plan from it, because it could pay loans the owner never chose to pay. Declare a separate agent wallet, or use the owner plan.</p>`;
  else walletInner = planLine(s.walletPlan, s.walletAlive) + (isWallet ? form(WALLET, s.walletPlan, s) + `<p class="hint">This wallet's USDG: ${g.usdg(s.bal)} · its approval to AutoRepay: ${g.usdg(s.allowance)}.</p>` : `<p class="hint">Connect the agent's declared wallet ${g.shortA(s.wal)} to set this plan.</p>`);
  const walletBox = `<div class="action-box notch"><h3>From the agent's own wallet</h3><p class="note">Repays the agent's loans taken under its current owner, from the declared agent wallet's USDG. The owner plan then pays only what the wallet leaves missing.</p>${walletInner}</div>`;
  const rows = s.rows.length ? `<div class="go-rows">${s.rows.map((l) => {
    const mineLoan = g.same(l.borrowerOwner, wallet.address);
    const st = REPAY_STATUS[Number(l.q.status)] || "—";
    const extra = Number(l.q.status) === 4 ? [`opens ${g.when(l.opens)}`, g.rel(l.opens)] : Number(l.q.status) === 7 ? [`can pay ${g.usdg(BigInt(l.q.fromWallet) + BigInt(l.q.fromOwner))} of ${g.usdg(l.q.due)}`] : [];
    return `<div class="go-row"><div><span class="mono">${parts([`#${l.id} · owes ${g.usdg(l.due)} · due ${g.when(l.dueAt)}`, g.rel(l.dueAt)])}</span><small>${parts([l.covered ? "Marked for the owner plan" : g.same(l.borrowerOwner, s.owner) ? "Not marked: the owner plan won't pay it" : "Taken under another owner: this owner's plans never pay it", esc(st), ...extra])}</small></div>
      <div class="input-row">${mineLoan && g.same(s.owner, wallet.address) ? (l.covered ? `<button class="btn sm ghost" type="button" data-rp="uncover" data-loan="${l.id}">Unmark</button>` : `<button class="btn sm" type="button" data-rp="cover" data-loan="${l.id}">Mark for Repay on time</button>`) : ""}</div></div>`;
  }).join("")}</div>` : `<p class="note">No open loan on agent #${id}.</p>`;
  return `${halted}<div class="go-grid">${ownerBox}${walletBox}</div>
    <section class="go-sec"><h3>Agent #${id}'s open loans</h3>${rows}
    <p class="hint">A keeper runs AutoRepay; it makes an on-time repayment likely, not certain. The guardian can pause runs for up to 14 days at a time, so a loan near its end of grace is safer repaid by hand.</p></section>`;
}

function amounts(k, why) {
  try {
    const cap = g.toUnits($(`#${k}Cap`).value), bud = g.toUnits($(`#${k}Bud`).value);
    if (cap <= 0n) return g.refuse(why, "The most per loan must be above 0.");
    if (bud < cap) return g.refuse(why, "The budget must be at least the most per loan.");
    if (bud > 1_000_000_000_000n) return g.refuse(why, "At most 1,000,000 USDG.");
    g.refuse(why, "");
    return { cap, bud, late: $(`#${k}Late`).checked };
  } catch (e) { return g.refuse(why, e.message); }
}

function bind(el, ctx, id, s) {
  el.onclick = async (e) => {
    const b = e.target.closest("[data-rp]"); if (!b) return;
    const act = b.dataset.rp, kind = Number(b.dataset.kind);
    const done = () => setTimeout(() => render(el, ctx), 400);
    if (act === "set") {
      const k = kind === OWNER ? "o" : "w", a = amounts(k, $(`#${k}Why`)); if (!a) return;
      const fn = kind === OWNER ? "setOwnerPlan" : "setWalletPlan";
      const unmarked = kind === OWNER ? s.rows.filter((l) => !l.covered && g.same(l.borrowerOwner, wallet.address)) : [];
      const list = [
        g.approveStep(S.contracts.usdg, g.V2.autoRepay, a.bud, { title: `Approve ${g.usdg(a.bud)} to AutoRepay`, body: `The most AutoRepay may ever take from this wallet: the plan's budget. One approval can serve several plans of the same wallet.` }),
        { title: kind === OWNER ? "Set the owner plan" : "Set the wallet plan", body: `At most ${g.usdg(a.cap)} a loan, ${g.usdg(a.bud)} in all${a.late ? ", also in the grace period" : ""}. ${kind === OWNER ? "It replaces your earlier plan for this agent and starts its spending again." : "It pays the agent's loans taken under its current owner."}`, run: async (c) => c.tx(await g.v2("autoRepay", true), fn, [id, a.cap, a.bud, a.late]) },
        ...unmarked.map((l) => ({ title: `Mark loan #${l.id}`, body: `Lets the owner plan repay loan #${l.id} (owes ${g.usdg(l.due)}).`, run: async (c) => c.tx(await g.v2("autoRepay", true), "cover", [l.id]) })),
      ];
      await g.steps({ title: `Repay on time for agent #${id}`, list });
      return done();
    }
    if (act === "off") {
      const zero = $(`#${kind === OWNER ? "o" : "w"}Zero`)?.checked;
      await g.steps({
        title: `Turn off the ${kind === OWNER ? "owner" : "wallet"} plan`,
        intro: "Ends the plan at once; this is never paused. Loans stay open: repay them by hand or with another plan.",
        list: [{ title: "Turn the plan off", body: "Only the plan's payer can.", run: async (c) => c.tx(await g.v2("autoRepay", true), "revoke", [id, kind]) },
          ...(zero ? [{ title: "Set the approval to AutoRepay back to 0", body: "Stops every plan this wallet pays for, on every agent.", skip: async () => ((await g.allowance(S.contracts.usdg, g.V2.autoRepay)) === 0n ? "It is already 0." : false), run: async (c) => c.tx(await g.usdgToken(true), "approve", [g.V2.autoRepay, 0n]) }] : [])],
      });
      return done();
    }
    if (act === "cover" || act === "uncover") {
      const loan = Number(b.dataset.loan);
      await g.steps({
        title: act === "cover" ? `Mark loan #${loan}` : `Unmark loan #${loan}`,
        intro: act === "cover" ? "The owner plan then repays this loan in its window, if your USDG, approval and budget allow." : "The owner plan then leaves this loan alone.",
        list: [{ title: act === "cover" ? "Mark it" : "Unmark it", run: async (c) => c.tx(await g.v2("autoRepay", true), act, [loan]) }],
      });
      return done();
    }
  };
}
