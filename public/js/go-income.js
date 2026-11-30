// Go mode · Income box (IncomeRouter + IncomeBox). Each agent has an income address known before it exists (CREATE2);
// the agent publishes it as its x402 payTo. Under the owner's plan a share of new income is set aside for the agent's
// loans taken under that owner and repays them; the rest goes to the payout address. Anyone may poke.
const M = window.MIRAI; const { copy } = M;
import * as g from "/js/go-v2.js";
const { $, esc, wallet } = M;

const WHAT = `IncomeRouter gives each agent an income address of its own (an IncomeBox), to publish as its x402 payTo. Under the owner's plan, a share of what arrives repays the agent's loans in the hours before they are due, and the rest goes to the owner's payout address. The box obeys only the router, has no owner and takes no signature, so nothing can move what it holds except those rules.`;

export async function render(el, ctx) {
  if (!g.live("incomeRouter")) { el.innerHTML = g.notLive("Income box", WHAT); return; }
  if (!wallet.connected) { el.innerHTML = g.needWallet("Connect the wallet that owns the agent to set up its income box."); return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b></div>`; return; }
  el.innerHTML = g.picker(ctx, { other: true }) + `<div id="irBody"><div class="empty"><b>Reading IncomeRouter…</b></div></div>`;
  g.bindPicker(el, ctx, "income");
  const id = ctx.agent;
  if (!id && id !== 0) return;
  let s;
  try { s = await readAll(id); } catch (e) { $("#irBody", el).innerHTML = `<div class="empty"><b>IncomeRouter can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  $("#irBody", el).innerHTML = view(id, s);
  bind(el, ctx, id, s);
}

async function readAll(id) {
  const ir = await g.v2("incomeRouter"), reg = await g.registry(), pl = await g.pool();
  const [sum, owner, win, haltedUntil, rec, mineAside] = await Promise.all([ir.summary(id), reg.ownerOf(id), ir.window(), ir.haltedUntil(), pl.agentRecord(id), ir.setAsideOf(id, wallet.address)]);
  const loans = await g.openLoans(id);
  return { sum, owner, win: Number(win), haltedUntil: Number(haltedUntil), openOnChain: Number(rec.openLoans), loans, mineAside };
}

function view(id, s) {
  const v = s.sum, p = v.plan, mine = g.same(s.owner, wallet.address);
  const planOn = v.planOn && g.same(v.owner, s.owner);
  const halted = s.haltedUntil > g.nowS() ? `<p class="go-why">The guardian paused the router's repayments until ${g.when(s.haltedUntil)}. Income still arrives in the box and waits.</p>` : "";
  const lag = s.loans.length !== s.openOnChain ? `<p class="go-why">MIRAI's index shows ${s.loans.length} open loan${s.loans.length === 1 ? "" : "s"}, the pool counts ${s.openOnChain}. A poke needs the full list, so wait a few seconds and refresh.</p>` : "";
  const box = `<div class="action-box notch"><h3>Agent #${id}'s income address</h3>
    <div class="go-addr"><div class="keybox" id="irBox">${esc(v.box)}</div><button class="btn" type="button" data-ir="copy">Copy</button></div>
    <p class="note">Publish this as the agent's x402 <span class="mono">payTo</span> (in its registration file and its payment answers). It is fixed for agent #${id} and works before it exists: payments can land there now, and the first poke deploys it.</p>
    <dl class="kv"><dt>Box deployed</dt><dd>${v.deployed ? "yes" : "not yet"}</dd><dt>In the box</dt><dd>${g.usdg(v.balance)}</dd><dt>Not split yet</dt><dd>${g.usdg(v.unswept)}</dd><dt>Set aside for loans</dt><dd>${g.usdg(v.setAsideTotal)}</dd>${BigInt(s.mineAside) > 0n ? `<dt>Set aside under you</dt><dd>${g.usdg(s.mineAside)}</dd>` : ""}</dl>
    <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" data-ir="poke">Poke: split and repay</button><button class="btn ghost" type="button" data-ir="settle">Settle what is set aside under you</button></div>
    <p class="hint">Anyone may poke. It splits new income under the current owner's plan, repays loans whose window is open (earliest due first) from what was set aside, and releases anything set aside beyond what open loans still need.</p></div>`;
  const plan = `<div class="action-box notch"><h3>The owner's plan</h3>
    ${planOn ? `<dl class="kv"><dt>State</dt><dd>on</dd><dt>Share for loans</dt><dd>${Number(p.shareBps) / 100}%</dd><dt>Rest goes to</dt><dd>${g.shortA(p.payout)}</dd><dt>Loans up to</dt><dd>${g.usdg(p.capPerLoan)} each</dd><dt>Repays</dt><dd>${p.early ? "as soon as a loan is covered" : `in the last ${Math.round(s.win / 3600)} hours before due`}</dd></dl>` : `<p class="note">${v.plan.payout && v.plan.payout !== g.ZERO && g.same(v.owner, s.owner) ? "Off: new income waits in the box until the plan is on again." : "No plan yet: income waits in the box until the owner enrolls."}</p>`}
    ${mine ? `<div class="go-form">
      <div class="field"><label for="irShare">Share for loans, %</label><input class="input mono" id="irShare" inputmode="decimal" value="${planOn ? Number(p.shareBps) / 100 : 50}"></div>
      <div class="field"><label for="irCap">Loans up to, USDG each</label><input class="input mono" id="irCap" inputmode="decimal" value="${planOn ? esc(g.usdgText(p.capPerLoan)) : "200"}"></div>
      <div class="field wide"><label for="irPay">The rest goes to (payout)</label><input class="input mono" id="irPay" value="${esc(planOn ? p.payout : wallet.address)}"></div>
      <label class="go-check wide"><input type="checkbox" id="irEarly" ${planOn && p.early ? "checked" : ""}> Repay a loan as soon as it is covered (after its first hour), not only in the hours before it is due.</label>
    </div>
    <p class="go-why" id="irWhy" hidden></p>
    <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" data-ir="enroll">${planOn ? "Change the plan" : "Turn on"}</button>${planOn ? `<button class="btn ghost" type="button" data-ir="payout">Only change the payout</button><button class="btn ghost" type="button" data-ir="leave">Turn off</button>` : ""}</div>` : `<p class="hint">Only the agent's owner ${g.shortA(s.owner)} sets the plan.</p>`}
    <p class="hint">Money set aside belongs to the owner it was set aside for: after a change of hands it still repays that owner's loans only, then goes to that owner's payout.</p></div>`;
  return `${halted}${lag}<div class="go-grid">${box}${plan}</div>`;
}

function readPlan(why) {
  const share = Number($("#irShare").value), payout = $("#irPay").value.trim();
  if (!(share >= 0 && share <= 100)) return g.refuse(why, "The share is from 0% to 100%.");
  let cap; try { cap = g.toUnits($("#irCap").value); } catch (e) { return g.refuse(why, e.message); }
  if (cap <= 0n || cap > 1_000_000_000_000n) return g.refuse(why, "Loans up to: above 0, at most 1,000,000 USDG.");
  if (!g.addrOk(payout)) return g.refuse(why, "The payout is a 0x address.");
  g.refuse(why, "");
  return { bps: BigInt(Math.round(share * 100)), cap, payout: g.ethers.getAddress(payout), early: $("#irEarly").checked, share };
}

function bind(el, ctx, id, s) {
  el.onclick = async (e) => {
    const b = e.target.closest("[data-ir]"); if (!b) return;
    const act = b.dataset.ir, done = () => { setTimeout(() => render(el, ctx), 400); setTimeout(() => ctx.refresh(), 1500); };
    if (act === "copy") return copy(s.sum.box, "Income address copied");
    if (act === "enroll" || act === "payout") {
      const why = $("#irWhy"), f = readPlan(why); if (!f) return;
      if (g.same(f.payout, s.sum.box)) return g.refuse(why, "The payout can't be the agent's own box.");
      const list = act === "payout"
        ? [{ title: "Change the payout", body: `What the plan doesn't set aside goes to ${g.shortA(f.payout)} from now on.`, run: async (c) => c.tx(await g.v2("incomeRouter", true), "setPayout", [id, f.payout]) }]
        : [{ title: s.sum.planOn ? "Change the plan" : "Turn the plan on", body: `${f.share}% of new income is set aside for agent #${id}'s loans taken under you, each owing at most ${g.usdg(f.cap)}; the rest goes to ${g.shortA(f.payout)}. ${f.early ? "A loan is repaid as soon as it is covered." : "Loans are repaid in the hours before they are due."}`, run: async (c) => c.tx(await g.v2("incomeRouter", true), "enroll", [id, f.bps, f.payout, f.cap, f.early]) }];
      await g.steps({ title: `Income box plan for agent #${id}`, list });
      return done();
    }
    if (act === "leave") {
      await g.steps({ title: "Turn the income plan off", intro: "What is already set aside still repays its loans; new income waits in the box until you turn the plan on again.", list: [{ title: "Turn it off", run: async (c) => c.tx(await g.v2("incomeRouter", true), "leave", [id]) }] });
      return done();
    }
    if (act === "poke" || act === "settle") {
      const loans = await g.openLoans(id), onChain = Number((await (await g.pool()).agentRecord(id)).openLoans);
      if (loans.length !== onChain) return M.toast(`The index shows ${loans.length} open loans, the pool ${onChain}. Wait a few seconds and try again.`);
      const ids = loans.map((l) => BigInt(l.id));
      await g.steps({
        title: act === "poke" ? `Poke agent #${id}'s income box` : `Settle what is set aside under you`,
        intro: act === "poke" ? `Splits new income, repays open-window loans earliest due first, and releases any surplus to the payout. The pool's ${ids.length} open loan${ids.length === 1 ? "" : "s"} of this agent ${ids.length ? `(${loans.map((l) => "#" + l.id).join(", ")}) go` : "go"} with it, so none can be left out.` : "Repays your open-window loans from what was set aside under you, then releases the rest to your payout. Works for a former owner too.",
        list: [{ title: act === "poke" ? "Poke" : "Settle", run: async (c) => {
          const ir = await g.v2("incomeRouter", true);
          const rc = act === "poke" ? await c.tx(ir, "poke", [id, ids]) : await c.tx(ir, "settle", [id, wallet.address, ids]);
          const out = [];
          for (const lg of rc.logs) { try { const ev = ir.interface.parseLog(lg); if (ev?.name === "Poked") out.push(`${g.usdg(ev.args.arrived)} arrived, ${g.usdg(ev.args.setAside)} set aside, ${g.usdg(ev.args.forwarded)} to the payout, ${g.usdg(ev.args.released)} released`); if (ev?.name === "IncomeRepaid") out.push(`loan #${ev.args.loanId} repaid (${g.usdg(ev.args.due)})`); if (ev?.name === "Released" && act === "settle") out.push(`${g.usdg(ev.args.amount)} released`); } catch {} }
          c.say(out.length ? out.join("; ") + "." : "Done: nothing to split or repay right now.");
        } }],
      });
      return done();
    }
  };
}
