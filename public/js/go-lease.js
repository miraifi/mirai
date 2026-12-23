// Go mode · Lease (AgentLease). An owner lists an agent for rent by the day (the identity waits in escrow); a renter
// pays the rent and an optional deposit up front and may borrow on the agent's line against that deposit; each day's
// rent goes to the owner once the day ends; either side can end early by the table in docs-v2-agent.md.
const M = window.MIRAI; const { api } = M;
import * as g from "/js/go-v2.js";
const { $, esc, wallet, S } = M;
const DAY = 86400;

const WHAT = `AgentLease lets an owner rent an agent out by the day. The agent's identity waits in escrow while it is listed; the renter pays the rent, and a deposit if it wants to borrow on the agent's line, into the lease. Each day's rent goes to the owner when the day ends, and either side can end the lease early on fixed rules. The renter is never made the agent's wallet or an operator.`;

const NO_DEPOSIT = "This listing asks for a deposit, so it can't be rented here for now.";

export async function render(el, ctx) {
  if (!g.live("agentLease")) { el.innerHTML = g.notLive("Lease", WHAT); return; }
  if (!wallet.connected) { el.innerHTML = g.needWallet("Connect a wallet to rent an agent, or to rent yours out."); return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b></div>`; return; }
  el.innerHTML = `<div class="empty"><b>Reading AgentLease…</b></div>`;
  let s;
  try { s = await readAll(ctx); } catch (e) { el.innerHTML = `<div class="empty"><b>AgentLease can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  el.innerHTML = view(ctx, s);
  bind(el, ctx, s);
}

async function readAll(ctx) {
  const al = await g.v2("agentLease");
  const [all, owed, haltedUntil] = await Promise.all([api("/api/v2/leases"), al.owed(wallet.address), al.haltedUntil()]);
  const items = all.items || [];
  const meA = wallet.address, now = g.nowS();
  // the wallet's own rows straight from the contract (the server's list can be a few seconds behind)
  for (const x of items.filter((x) => g.same(x.owner, meA) || g.same(x.lease?.renter, meA))) {
    try {
      const [l, s, cl, loans] = await Promise.all([al.listingOf(x.agentId), al.leaseOf(x.agentId), al.claimable(x.agentId), al.leaseLoansOf(x.agentId)]);
      if (l.owner === g.ZERO) { x.gone = true; continue; }
      x.claimable = Number(cl) / 1e6;
      x.lease = s.renter === g.ZERO ? null : { renter: s.renter, start: Number(s.start), days: Number(s.days_), end: Number(s.start) + Number(s.days_) * DAY, paidDays: Number(s.paidDays), dayPrice: Number(s.dayPrice) / 1e6, deposit: Number(s.deposit) / 1e6, openDue: Number(s.openDue) / 1e6, borrowCap: Number(s.borrowCap) / 1e6, loans: loans.map(Number) };
    } catch {}
  }
  for (let i = items.length - 1; i >= 0; i--) if (items[i].gone) items.splice(i, 1);
  const mineListed = items.filter((x) => g.same(x.owner, meA));
  const renting = items.filter((x) => x.lease && g.same(x.lease.renter, meA));
  const forRent = items.filter((x) => !x.lease && !g.same(x.owner, meA) && x.listing.expiry > now && (!x.listing.renter || g.same(x.listing.renter, meA)));
  // renter loans: what each one owes now (read from the pool)
  for (const x of renting) {
    x.loanRows = [];
    for (const id of x.lease.loans || []) { try { const { loan, due } = await g.dueOf(id); if (Number(loan.status) === 1) x.loanRows.push({ id, due, dueAt: Number(loan.dueAt) }); } catch {} }
  }
  return { items, mineListed, renting, forRent, owed: BigInt(owed), haltedUntil: Number(haltedUntil) };
}

function termsForm(prefix, t = null) {
  const v = (x, d) => esc(x ?? d);
  return `<div class="go-form">
    <div class="field"><label for="${prefix}Price">Price a day, USDG</label><input class="input mono" id="${prefix}Price" inputmode="decimal" value="${v(t ? t.dayPrice.toFixed(2) : null, "5")}"></div>
    <div class="field"><label for="${prefix}Min">Shortest lease, days</label><input class="input mono" id="${prefix}Min" inputmode="numeric" value="${v(t?.minDays, "1")}"></div>
    <div class="field"><label for="${prefix}Max">Longest lease, days (at most 90)</label><input class="input mono" id="${prefix}Max" inputmode="numeric" value="${v(t?.maxDays, "14")}"></div>
    <div class="field"><label for="${prefix}Stand">The offer stands for, days (at most 60)</label><input class="input mono" id="${prefix}Stand" inputmode="numeric" value="30"></div>
    <div class="field"><label for="${prefix}Who">Only for this renter (optional)</label><input class="input mono" id="${prefix}Who" placeholder="0x… or empty for anyone" value="${v(t?.renter, "")}"></div>
  </div>`;
}
function readTerms(prefix, why) {
  // No deposits from this page: AgentLease.rent() checks rent + deposit as one total, so an owner could turn a renter's
  // deposit into rent between the approval and the rental. The contract can't be changed.
  let price; const dep = 0n;
  try { price = g.toUnits($(`#${prefix}Price`).value); } catch (e) { return g.refuse(why, e.message); }
  const minD = Number($(`#${prefix}Min`).value), maxD = Number($(`#${prefix}Max`).value), stand = Number($(`#${prefix}Stand`).value), who = $(`#${prefix}Who`).value.trim();
  if (![minD, maxD, stand].every(Number.isInteger)) return g.refuse(why, "Days are whole numbers.");
  if (!(minD >= 1) || maxD < minD || maxD > 90) return g.refuse(why, "Leases run 1 to 90 days, the shortest no longer than the longest.");
  if (!(stand >= 1) || stand > 60) return g.refuse(why, "An offer stands 1 to 60 days.");
  if (price > 100_000_000_000n) return g.refuse(why, "At most 100,000 USDG a day.");
  if (who && !g.addrOk(who)) return g.refuse(why, "The named renter is a 0x address, or leave it empty.");
  if (who && g.same(who, wallet.address)) return g.refuse(why, "You can't name yourself as the renter.");
  if (!who && price * BigInt(minD) < 1_000_000n) return g.refuse(why, "An open offer must cost at least 1 USDG for its shortest lease (a named renter may get it free).");
  g.refuse(why, "");
  return { t: { dayPrice: price, minDays: minD, maxDays: maxD, expiry: BigInt(g.nowS() + stand * DAY), renter: who ? g.ethers.getAddress(who) : g.ZERO, borrowCap: dep }, price, dep, minD, maxD, stand, who };
}

function agentHead(x) { return `<a class="ag" href="/agent/${x.agentId}">${g.avatar(x.agentId, x.name)}<span><b>${esc(x.name || "agent-" + x.agentId)}</b><small>#${x.agentId} · owner ${g.shortA(x.owner)}</small></span></a>`; }

// each part in its own element, so a language file can hold every part once instead of every mix of them
const parts = (list, sep = "<span> · </span>") => list.filter(Boolean).map((t) => `<span>${t}</span>`).join(sep);

function view(ctx, s) {
  const halted = s.haltedUntil > g.nowS() ? `<p class="go-why">The guardian paused new listings, rentals and renter loans until ${g.when(s.haltedUntil)}. Ending a lease, collecting rent and withdrawing are never paused.</p>` : "";
  const listable = ctx.agents.filter((a) => !a.isSponsor);
  const listBox = `<div class="action-box notch"><h3>Rent out an agent</h3>
    ${listable.length ? `<div class="field"><label for="lsAgent">Agent</label><select class="input" id="lsAgent">${listable.map((a) => { const r = ctx.records[a.id]; const open = (r?.loans || []).filter((l) => l.status === "open").length; const no = a.defaulted ? " · has a default" : open ? ` · ${open} open loan${open === 1 ? "" : "s"}` : ""; return `<option value="${a.id}" ${no ? "disabled" : ""} ${a.id === ctx.agent && !no ? "selected" : ""}>#${a.id} · ${esc(a.name || "agent-" + a.id)}${no}</option>`; }).join("")}</select></div>
    ${termsForm("ls")}
    <p class="go-why" id="lsWhy" hidden></p>
    <div class="input-row"><button class="btn primary" type="button" data-ls="list">Review the steps</button></div>
    <p class="hint">The agent moves into AgentLease's escrow until you delist it, or end a lease early yourself. Meanwhile nobody can borrow on its line except a renter, through the lease and within its deposit.${g.lineVaults().length ? " A $MIRAI or stock line belongs to you, not to the agent: it lends nothing while the agent is in escrow." : ""} It needs no open loan, no default, and no declared wallet after the move (the registry clears it).</p>
    <p class="hint">Listings made here take no deposit, so a renter can't borrow on the line for now. The contract checks rent and deposit as one total, and an owner could turn a deposit into rent.</p>` : `<p class="note">No agent of yours to list.</p>`}</div>`;

  const mine = s.mineListed.length ? s.mineListed.map((x) => {
    const l = x.lease;
    return `<div class="go-row"><div>${agentHead(x)}<small>${parts(l ? [`Rented by ${g.shortA(l.renter)} until ${g.when(l.end)}`, g.rel(l.end), `days paid out: ${l.paidDays} of ${l.days}`, `${g.usdgN(x.claimable)} ready now`, ...(l.borrowCap ? [`deposit ${g.usdgN(l.deposit)}`, `renter loans owe ${g.usdgN(l.openDue)}`] : [])]
      : [`Listed at ${g.usdgN(x.listing.dayPrice)} a day, ${x.listing.minDays} to ${x.listing.maxDays} days`, x.listing.borrowCap && `deposit ${g.usdgN(x.listing.borrowCap)}`, x.listing.renter && `only for ${g.shortA(x.listing.renter)}`, `offer stands until ${g.when(x.listing.expiry)}`, x.listing.expiry <= g.nowS() && "expired"])}</small></div>
      <div class="input-row">${l ? `${x.claimable > 0 ? `<button class="btn sm" type="button" data-ls="claim" data-a="${x.agentId}">Collect ${g.usdgN(x.claimable)}</button>` : ""}<button class="btn sm ghost" type="button" data-ls="endOwner" data-a="${x.agentId}">End early</button>` : `<button class="btn sm" type="button" data-ls="edit" data-a="${x.agentId}">Change terms</button><button class="btn sm ghost" type="button" data-ls="delist" data-a="${x.agentId}">Delist</button>`}</div></div>
      <div class="go-edit" data-edit="${x.agentId}" hidden>${termsForm("ed" + x.agentId, x.listing)}<p class="go-why" id="ed${x.agentId}Why" hidden></p><div class="input-row"><button class="btn sm primary" type="button" data-ls="update" data-a="${x.agentId}">Review the new terms</button></div></div>`;
  }).join("") : `<p class="note">None of your agents is listed.</p>`;

  const offers = s.forRent.length ? s.forRent.map((x) => `<div class="go-row"><div>${agentHead(x)}<small>${parts([`${g.usdgN(x.listing.dayPrice)} a day, ${x.listing.minDays} to ${x.listing.maxDays} days`, x.listing.borrowCap ? `a ${g.usdgN(x.listing.borrowCap)} deposit lets you borrow on its line` : "no borrowing", x.listing.renter && "offered to you only", `offer stands until ${g.when(x.listing.expiry)}`])}</small></div>
    ${x.listing.borrowCap ? `<p class="hint">${NO_DEPOSIT}</p></div>` : `<div class="input-row"><label class="sr" for="rd${x.agentId}">Days</label><input class="input mono" id="rd${x.agentId}" inputmode="numeric" value="${x.listing.minDays}" style="height:34px;width:80px"><button class="btn sm primary" type="button" data-ls="rent" data-a="${x.agentId}">Rent</button></div></div>`}`).join("") : `<p class="note">No agent is offered for rent right now.</p>`;

  const renting = s.renting.length ? s.renting.map((x) => {
    const l = x.lease, left = l.end - g.nowS();
    return `<div class="go-row"><div>${agentHead(x)}<small>${parts([`Yours to run until ${g.when(l.end)}`, g.rel(l.end), l.deposit > 0 && `deposit ${g.usdgN(l.deposit)}`, l.borrowCap ? `renter loans owe ${g.usdgN(l.openDue)}` : "no borrowing"])}</small>
      ${x.loanRows.map((r) => `<small class="mono"><span>loan #${r.id} · owes ${g.usdg(r.due)} · due ${g.when(r.dueAt)}</span> <button class="btn sm ghost" type="button" data-ls="repayLoan" data-a="${x.agentId}" data-loan="${r.id}">Repay</button></small>`).join("")}</div>
      <div class="input-row">${l.borrowCap && left > DAY ? `<button class="btn sm" type="button" data-ls="borrowOpen" data-a="${x.agentId}">Borrow on it</button>` : ""}<button class="btn sm ghost" type="button" data-ls="endRenter" data-a="${x.agentId}">End early</button></div></div>
      <div class="go-edit" data-borrow="${x.agentId}" hidden><div class="go-form"><div class="field"><label for="lb${x.agentId}Amt">Amount, USDG</label><input class="input mono" id="lb${x.agentId}Amt" inputmode="decimal" placeholder="e.g. 20"></div><div class="field"><label for="lb${x.agentId}Days">Term, days (due before the lease ends)</label><input class="input mono" id="lb${x.agentId}Days" inputmode="numeric" value="1"></div></div><p class="go-why" id="lb${x.agentId}Why" hidden></p><div class="input-row"><button class="btn sm primary" type="button" data-ls="borrow" data-a="${x.agentId}">Review the loan</button></div></div>`;
  }).join("") : `<p class="note">You rent no agent right now.</p>`;

  const owed = s.owed > 0n ? `<p class="go-ok">The lease holds ${g.usdg(s.owed)} for you (a payment your address couldn't take at the time). <button class="btn sm" type="button" data-ls="withdraw">Withdraw it</button></p>` : "";
  return `${halted}${owed}<div class="go-grid">${listBox}<div class="action-box notch"><h3>Your agents on AgentLease</h3><div class="go-rows">${mine}</div></div></div>
    <section class="go-sec"><h3>Agents for rent</h3><div class="go-rows">${offers}</div><p class="hint">A listing is an offer, not an endorsement. Rent and deposit are paid into the lease up front; the renter is paid for the agent's work at its own address.</p></section>
    <section class="go-sec"><h3>Agents you rent</h3><div class="go-rows">${renting}</div></section>`;
}

function bind(el, ctx, s) {
  const find = (id) => s.items.find((x) => x.agentId === id);
  el.onclick = async (e) => {
    const b = e.target.closest("[data-ls]"); if (!b) return;
    const act = b.dataset.ls, id = Number(b.dataset.a), done = () => { setTimeout(() => render(el, ctx), 1200); setTimeout(() => render(el, ctx), 6500); setTimeout(() => ctx.refresh(), 2000); };
    if (act === "edit") { const d = el.querySelector(`[data-edit="${id}"]`); d.hidden = !d.hidden; return; }
    if (act === "borrowOpen") { const d = el.querySelector(`[data-borrow="${id}"]`); d.hidden = !d.hidden; return; }
    if (act === "list") {
      const aid = Number($("#lsAgent").value), why = $("#lsWhy"), f = readTerms("ls", why); if (!f) return;
      await g.steps({
        title: `Rent out agent #${aid}`,
        intro: `${g.usdg(f.price)} a day, ${f.minD} to ${f.maxD} days, ${f.who ? `only for ${g.shortA(f.who)}` : "for anyone"}, offer standing ${f.stand} days. ${f.dep > 0n ? `A renter posts ${g.usdg(f.dep)} and may borrow on the line against it; every renter loan is due by the lease's end.` : "The renter can't borrow on the line."}`,
        list: [
          { title: "Approve AgentLease to take the agent", body: "A registry approval for this one agent.", skip: async () => { const r = await g.registry(); const [ap, all] = await Promise.all([r.getApproved(aid), r.isApprovedForAll(wallet.address, g.V2.agentLease)]); return g.same(ap, g.V2.agentLease) || all ? "Already approved." : false; }, run: async (c) => c.tx(await g.registry(true), "approve", [g.V2.agentLease, aid]) },
          { title: "List it", body: "The agent moves into escrow and the offer goes up.", run: async (c) => c.tx(await g.v2("agentLease", true), "list", [aid, f.t]) },
        ],
      });
      return done();
    }
    if (act === "update") {
      const why = $(`#ed${id}Why`), f = readTerms("ed" + id, why); if (!f) return;
      await g.steps({ title: `New terms for agent #${id}`, list: [{ title: "Change the offer", body: `${g.usdg(f.price)} a day, ${f.minD} to ${f.maxD} days, standing ${f.stand} days.`, run: async (c) => c.tx(await g.v2("agentLease", true), "updateListing", [id, f.t]) }] });
      return done();
    }
    if (act === "delist") {
      await g.steps({ title: `Delist agent #${id}`, intro: "The agent comes back to your wallet and the offer closes.", list: [{ title: "Delist", run: async (c) => c.tx(await g.v2("agentLease", true), "delist", [id]) }] });
      return done();
    }
    if (act === "claim") {
      await g.steps({ title: `Collect rent for agent #${id}`, intro: "The rent of every day that has ended goes to the owner. Anyone may run this; it pays only the owner.", list: [{ title: "Collect", run: async (c) => c.tx(await g.v2("agentLease", true), "claimRent", [id]) }] });
      return done();
    }
    if (act === "endOwner" || act === "endRenter") {
      const x = find(id);
      const owner = act === "endOwner";
      await g.steps({
        title: `End the lease of agent #${id} early`,
        intro: owner ? "You get the rent of the days that have ended. The renter gets back the day under way, the days not used and any deposit not owed. The agent comes back to your wallet and the offer closes. Open renter loans are repaid from the deposit first." : "The owner gets the days that have ended and the day under way; you get back the other days and any deposit not owed. Open renter loans are repaid from the deposit first. The agent stays listed.",
        list: [{ title: "End the lease", body: x?.lease ? `Lease ends now instead of ${g.when(x.lease.end)}.` : "", run: async (c) => c.tx(await g.v2("agentLease", true), "endLease", [id]) }],
      });
      return done();
    }
    if (act === "rent") {
      const x = find(id), d = Number($(`#rd${id}`).value);
      if (!x) return;
      if (!Number.isInteger(d) || d < x.listing.minDays || d > x.listing.maxDays) return M.toast(`Pick ${x.listing.minDays} to ${x.listing.maxDays} days`);
      const al = await g.v2("agentLease");
      const [rentTotal, deposit] = await al.quote(id, d);
      if (BigInt(deposit) > 0n) return M.toast(NO_DEPOSIT);
      const total = BigInt(rentTotal);
      await g.steps({
        title: `Rent agent #${id} for ${d} day${d === 1 ? "" : "s"}`,
        intro: `You pay ${g.usdg(total)} of rent into the lease now. The lease ends ${g.when(g.nowS() + d * DAY)}. Ending early gives back the days not used, by the lease's rules.`,
        list: [
          g.approveStep(S.contracts.usdg, g.V2.agentLease, total, { title: `Approve ${g.usdg(total)} to AgentLease` }),
          { title: "Rent it", body: "The total can't rise above what you approved: a price change after this point makes the rental fail instead.", run: async (c) => c.tx(await g.v2("agentLease", true), "rent", [id, d, total]) },
        ],
      });
      return done();
    }
    if (act === "borrow") {
      const x = find(id), why = $(`#lb${id}Why`);
      let amt; try { amt = g.toUnits($(`#lb${id}Amt`).value); } catch (err) { return g.refuse(why, err.message); }
      const d = Number($(`#lb${id}Days`).value), term = BigInt(Math.round(d * DAY));
      if (!(d > 0)) return g.refuse(why, "Give a term in days.");
      if (g.nowS() + d * DAY > x.lease.end) return g.refuse(why, `Every renter loan must be due by the lease's end, ${g.when(x.lease.end)}.`);
      g.refuse(why, "");
      let fee = 0n; try { const [f, p] = await (await g.lens()).quoteFee(id, amt, term); fee = f + p; } catch {}
      await g.steps({
        title: `Borrow on agent #${id}'s line`,
        intro: `A renter loan through AgentLease: ${g.usdg(amt)} to your wallet for ${d} day${d === 1 ? "" : "s"}, fee about ${g.usdg(fee)}. What your renter loans owe can never pass your deposit; a loan you don't repay is repaid from the deposit from 6 hours before it is due.`,
        list: [{ title: `Borrow ${g.usdg(amt)}`, run: async (c) => c.tx(await g.v2("agentLease", true), "leaseBorrow", [id, amt, term, wallet.address, (fee * 101n) / 100n + 1n]) }],
      });
      return done();
    }
    if (act === "repayLoan") {
      const loanId = Number(b.dataset.loan);
      const { due } = await g.dueOf(loanId);
      await g.steps({
        title: `Repay renter loan #${loanId}`,
        intro: "Repaying it yourself frees its share of your deposit.",
        list: [g.approveStep(S.contracts.usdg, S.contracts.pool, due, { title: `Approve ${g.usdg(due)} to the pool` }), { title: `Repay ${g.usdg(due)}`, run: async (c) => c.tx(await g.pool(true), "repay", [loanId, id, due]) }],
      });
      return done();
    }
    if (act === "withdraw") {
      await g.steps({ title: "Withdraw what the lease holds for you", list: [{ title: "Withdraw", run: async (c) => c.tx(await g.v2("agentLease", true), "withdraw", [wallet.address]) }] });
      return done();
    }
  };
}
