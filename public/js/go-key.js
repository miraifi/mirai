// Go mode · Line keys (LineKey). The owner makes LineKey an operator of the agent on the pool, then gives one hot key
// (the holder) bounded draws: a cap per draw and per any 24 hours, listed recipients, allowed terms, a most fee and an
// expiry. Each draw is a loan of the agent, paid by the pool straight to a listed recipient.
const M = window.MIRAI;
import * as g from "/js/go-v2.js";
import { KEY_REASONS } from "/js/go-words.js";
const { $, esc, wallet, S } = M;
const { ethers } = g;
const DAY = 86400;

const WHAT = `LineKey gives an agent a bounded key to its credit line instead of a key that can draw all of it: one holder address, a cap per draw and per any 24 hours, a list of recipients the pool pays directly, the loan terms and the most fee allowed, and an expiry. The owner can revoke it at any time, and it stops by itself when the agent changes hands.`;

export async function render(el, ctx) {
  if (!g.live("lineKey")) { el.innerHTML = g.notLive("Line keys", WHAT); return; }
  if (!wallet.connected) { el.innerHTML = g.needWallet("Connect the wallet that owns the agent, or the key's holder, to use a line key."); return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b></div>`; return; }
  el.innerHTML = g.picker(ctx, { other: true }) + `<div id="lkBody"><div class="empty"><b>Reading LineKey…</b></div></div>`;
  g.bindPicker(el, ctx, "key");
  const id = ctx.agent;
  if (!id && id !== 0) return;
  let s;
  try { s = await readAll(id); } catch (e) { $("#lkBody", el).innerHTML = `<div class="empty"><b>LineKey can't be read right now</b>${esc((await g.why(e)).text)}</div>`; return; }
  $("#lkBody", el).innerHTML = (await g.vaultNote(id, "A line key")) + view(id, s);
  bind(el, ctx, id, s);
}

async function readAll(id) {
  const lk = await g.v2("lineKey"), reg = await g.registry(), pl = await g.pool();
  const [owner, wal, key, active, recips, win, maxNow, today] = await Promise.all([reg.ownerOf(id), reg.getAgentWallet(id).catch(() => g.ZERO), lk.keyOf(id), lk.isActive(id), lk.recipientsOf(id), lk.drawnInWindow(id), lk.maxDrawNow(id), lk.drawnToday(id)]);
  const operator = await pl.isOperator(id, owner, g.V2.lineKey);
  const allowed = [];
  for (const r of recips) if (await lk.isRecipient(id, r)) allowed.push(r);
  let line = null; try { line = await pl.lineOf(id); } catch {}
  return { owner, wal: wal === g.ZERO ? "" : wal, key, cfg: key.cfg, has: key.owner !== g.ZERO, active, allowed, win, maxNow, today, operator, line };
}

// each part in its own element, so a language file can hold every part once instead of every mix of them
const parts = (list, sep = "<span> · </span>") => list.filter(Boolean).map((t) => `<span>${t}</span>`).join(sep);

function status(s) {
  if (!s.has) return `<p class="note">No key is set for this agent.</p>`;
  const c = s.cfg, why = s.active ? "" : !g.same(s.key.owner, s.owner) ? "The agent changed hands after the key was set, so it stopped." : Number(c.expiry) <= g.nowS() ? "The key has expired." : "The key draws nothing right now.";
  return `<dl class="kv"><dt>State</dt><dd>${s.active ? "active" : "stopped"}</dd><dt>Holder</dt><dd>${g.shortA(c.holder)}</dd><dt>Most per draw</dt><dd>${g.usdg(c.perLoan)}</dd><dt>Most in any 24 hours</dt><dd>${g.usdg(c.perDay)}</dd><dt>Terms</dt><dd>${g.days(c.minTerm)} to ${g.days(c.maxTerm)} days</dd><dt>Most fee per draw</dt><dd>${(Number(c.maxFeeBps) / 100).toLocaleString("en-US")}% of the amount</dd><dt>Expires</dt><dd>${g.when(Number(c.expiry))}</dd><dt>Drawn in the last 24 hours</dt><dd>${parts([g.usdg(s.win.sum), `draws: ${Number(s.win.count)}`])}</dd><dt>Can draw now</dt><dd>${g.usdg(s.maxNow)}</dd><dt>Drawn today</dt><dd>${g.usdg(s.today)}</dd></dl>
    ${why ? `<p class="go-why">${why}</p>` : ""}`;
}

function view(id, s) {
  const mine = g.same(s.owner, wallet.address), holder = s.has && s.active && g.same(s.cfg.holder, wallet.address);
  const c = s.has ? s.cfg : null;
  const v = (x, d) => esc(x ?? d);
  const recipients = s.allowed.length ? `<div class="go-rows">${s.allowed.map((r) => `<div class="go-row"><div><span class="mono">${esc(r)}</span></div><div class="input-row">${mine && s.active ? `<button class="btn sm ghost" type="button" data-lk="unlist" data-r="${esc(r)}">Remove</button>` : ""}</div></div>`).join("")}</div>` : `<p class="note">No recipient is listed.</p>`;
  const cfgForm = mine ? `<div class="action-box notch"><h3>${s.has && s.active ? "Change the key" : "Set up a key"}</h3>
    <p class="note">The holder must be a separate key the agent holds: not your address, not the agent's declared wallet, not an operator you already set. Each draw is a loan of agent #${id}, paid by the pool straight to a listed recipient.</p>
    <div class="go-form">
      <div class="field wide"><label for="lkHolder">Holder (the agent's hot key)</label><input class="input mono" id="lkHolder" placeholder="0x…" value="${v(c?.holder, "")}"></div>
      <div class="field"><label for="lkPer">Most per draw, USDG</label><input class="input mono" id="lkPer" inputmode="decimal" value="${v(c ? g.usdgText(c.perLoan) : null, "25")}"></div>
      <div class="field"><label for="lkDay">Most in any 24 hours, USDG</label><input class="input mono" id="lkDay" inputmode="decimal" value="${v(c ? g.usdgText(c.perDay) : null, "60")}"></div>
      <div class="field"><label for="lkMin">Shortest term, days</label><input class="input mono" id="lkMin" inputmode="numeric" value="${v(c ? g.days(c.minTerm) : null, "1")}"></div>
      <div class="field"><label for="lkMax">Longest term, days</label><input class="input mono" id="lkMax" inputmode="numeric" value="${v(c ? g.days(c.maxTerm) : null, "7")}"></div>
      <div class="field"><label for="lkFee">Most fee per draw, % of the amount</label><input class="input mono" id="lkFee" inputmode="decimal" value="${v(c ? Number(c.maxFeeBps) / 100 : null, "1")}"></div>
      <div class="field"><label for="lkExp">Expires in, days (at most 365)</label><input class="input mono" id="lkExp" inputmode="numeric" value="30"></div>
      <div class="field wide"><label for="lkTo">Recipients the pool may pay, one address a line (at most 32)</label><textarea class="input" id="lkTo" rows="3" placeholder="0x…">${esc(s.allowed.join("\n"))}</textarea></div>
    </div>
    <p class="go-why" id="lkWhy" hidden></p>
    <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" data-lk="set">Review the steps</button>${s.has && (s.active || s.operator) ? `<button class="btn ghost" type="button" data-lk="revoke">Revoke the key</button>` : s.operator ? `<button class="btn ghost" type="button" data-lk="revoke">Remove LineKey as operator</button>` : ""}</div>
  </div>` : `<div class="action-box notch"><h3>Set up a key</h3><p class="note">Only the agent's owner ${g.shortA(s.owner)} sets or changes its key.</p></div>`;
  const drawBox = holder ? `<div class="action-box notch"><h3>Draw with the key</h3><p class="note">You are this key's holder. A draw is a loan of agent #${id}: the pool pays the recipient directly, within the key's caps.</p>
    <div class="go-form">
      <div class="field"><label for="drAmt">Amount, USDG</label><input class="input mono" id="drAmt" inputmode="decimal" placeholder="e.g. 20"></div>
      <div class="field"><label for="drTerm">Term, days</label><input class="input mono" id="drTerm" inputmode="numeric" value="${g.days(s.cfg.minTerm)}"></div>
      <div class="field wide"><label for="drTo">Recipient</label><select class="input" id="drTo">${s.allowed.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join("")}</select></div>
      <div class="field wide"><label for="drRef">Reference (an invoice or job; optional, paid once per recipient)</label><input class="input" id="drRef" maxlength="120" placeholder="e.g. invoice-1042"></div>
    </div>
    <p class="go-why" id="drWhy" hidden></p>
    <div class="input-row"><button class="btn primary" type="button" data-lk="draw">Review the draw</button></div></div>` : "";
  const opLine = `<p class="hint">${parts([`LineKey is ${s.operator ? "" : "not "}an operator of agent #${id} on the pool`, s.line && `line ${g.usdg(s.line.line)}, ${g.usdg(s.line.available)} free`])}</p>`;
  return `<div class="go-grid"><div class="action-box notch"><h3>Agent #${id}'s line key</h3>${status(s)}${opLine}<span class="k">Recipients</span>${recipients}</div>${cfgForm}${drawBox}</div>
    <p class="hint" style="margin-top:14px">LineKey has had no outside audit yet: keep the caps small. It only draws; repaying stays with the agent (Repay on time, the income box, or by hand).</p>`;
}

function readForm(s, why) {
  const holder = $("#lkHolder").value.trim();
  if (!g.addrOk(holder)) return g.refuse(why, "The holder is a 0x address.");
  if (g.same(holder, s.owner)) return g.refuse(why, "The holder can't be the owner's own address: the owner can already borrow without the key.");
  if (s.wal && g.same(holder, s.wal)) return g.refuse(why, "The holder can't be the agent's declared wallet: that wallet can already borrow without the key.");
  let perLoan, perDay;
  try { perLoan = g.toUnits($("#lkPer").value); perDay = g.toUnits($("#lkDay").value); } catch (e) { return g.refuse(why, e.message); }
  if (perLoan <= 0n || perDay < perLoan) return g.refuse(why, "The most per draw must be above 0 and no more than the 24-hour cap.");
  if (perDay > 1_000_000_000_000n) return g.refuse(why, "The 24-hour cap is at most 1,000,000 USDG.");
  const minD = Number($("#lkMin").value), maxD = Number($("#lkMax").value), fee = Number($("#lkFee").value), exp = Number($("#lkExp").value);
  if (!(minD >= 1) || !(maxD >= minD) || maxD > 365) return g.refuse(why, "Terms: at least 1 day, the shortest no longer than the longest, at most 365 days.");
  if (!(fee > 0) || fee > 100) return g.refuse(why, "The most fee is above 0% and at most 100%.");
  if (!(exp >= 1) || exp > 365 || !Number.isInteger(exp)) return g.refuse(why, "The key expires in 1 to 365 whole days.");
  const allow = [...new Set($("#lkTo").value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
  const badR = allow.find((x) => !g.addrOk(x));
  if (badR) return g.refuse(why, `${badR} isn't an address.`);
  if (allow.some((x) => g.same(x, S.contracts.pool) || g.same(x, g.V2.lineKey) || g.same(x, g.ZERO))) return g.refuse(why, "A recipient can't be the pool, LineKey or the zero address.");
  if (allow.length > 32) return g.refuse(why, "At most 32 recipients.");
  if (!allow.length) return g.refuse(why, "List at least one recipient: the key pays nobody else.");
  g.refuse(why, "");
  const bps = Math.round(fee * 100);
  return { cfg: { holder: ethers.getAddress(holder), expiry: BigInt(g.nowS() + exp * DAY), minTerm: BigInt(Math.round(minD * DAY)), maxTerm: BigInt(Math.round(maxD * DAY)), maxFeeBps: BigInt(bps), perLoan, perDay }, allow: allow.map((x) => ethers.getAddress(x)), minD, maxD, fee, exp };
}

function bind(el, ctx, id, s) {
  el.onclick = async (e) => {
    const b = e.target.closest("[data-lk]"); if (!b) return;
    const act = b.dataset.lk, done = () => setTimeout(() => render(el, ctx), 400);
    if (act === "set") {
      const why = $("#lkWhy"), f = readForm(s, why); if (!f) return;
      try { if (await (await g.pool()).isOperator(id, s.owner, f.cfg.holder)) return g.refuse(why, "That holder is already an operator you set on the pool, so it can borrow without the key. Name another key, or remove that operator first."); } catch {}
      const removed = s.active ? s.allowed.filter((r) => !f.allow.some((x) => g.same(x, r))) : [];
      await g.steps({
        title: `A line key for agent #${id}`,
        intro: `The holder ${g.shortA(f.cfg.holder)} may then draw up to ${g.usdg(f.cfg.perLoan)} at a time and ${g.usdg(f.cfg.perDay)} in any 24 hours, for ${f.minD} to ${f.maxD} days, fee at most ${f.fee}%, paid only to listed recipients (${f.allow.length} now), until ${g.when(Number(f.cfg.expiry))}. Each draw is a loan of the agent; the key stops when the agent changes hands.`,
        list: [
          { title: "Make LineKey an operator of the agent on the pool", body: "The pool then lets LineKey borrow for this agent, and LineKey only draws within the key's rules. The approval lapses by itself if the agent changes hands.", skip: async () => ((await (await g.pool()).isOperator(id, s.owner, g.V2.lineKey)) ? "LineKey is already an operator of this agent." : false), run: async (c) => c.tx(await g.pool(true), "setOperator", [id, g.V2.lineKey, true]) },
          { title: s.has && s.active ? "Change the key" : "Set the key", body: s.has && s.active ? "Same window: changing the holder or the caps never frees room already used in the last 24 hours." : "A new key starts with no draws and only the recipients listed here.", run: async (c) => c.tx(await g.v2("lineKey", true), "configure", [id, f.cfg, f.allow]) },
          ...removed.map((r) => ({ title: `Remove ${g.shortA(r)} from the recipients`, run: async (c) => c.tx(await g.v2("lineKey", true), "setRecipient", [id, r, false]) })),
        ],
      });
      return done();
    }
    if (act === "revoke") {
      await g.steps({
        title: `Revoke agent #${id}'s line key`,
        intro: "The key stops drawing at once. Loans it already drew stay open until repaid.",
        list: [
          { title: "Revoke the key", skip: async () => (s.has && (await (await g.v2("lineKey")).keyOf(id)).owner !== g.ZERO ? false : "There is no key to revoke."), run: async (c) => c.tx(await g.v2("lineKey", true), "revoke", [id]) },
          { title: "Remove LineKey as an operator on the pool", body: "So nothing can borrow through it until you set a key again.", skip: async () => ((await (await g.pool()).isOperator(id, s.owner, g.V2.lineKey)) ? false : "LineKey is not an operator of this agent."), run: async (c) => c.tx(await g.pool(true), "setOperator", [id, g.V2.lineKey, false]) },
        ],
      });
      return done();
    }
    if (act === "unlist") {
      const r = b.dataset.r;
      await g.steps({ title: `Remove a recipient`, intro: `${r} can no longer be paid by agent #${id}'s key.`, list: [{ title: "Remove it", run: async (c) => c.tx(await g.v2("lineKey", true), "setRecipient", [id, r, false]) }] });
      return done();
    }
    if (act === "draw") {
      const why = $("#drWhy");
      let amt; try { amt = g.toUnits($("#drAmt").value); } catch (err) { return g.refuse(why, err.message); }
      const d = Number($("#drTerm").value), to = $("#drTo").value, refText = $("#drRef").value.trim();
      if (!(d > 0)) return g.refuse(why, "Give a term in days.");
      if (!to) return g.refuse(why, "The key lists no recipient.");
      const term = BigInt(Math.round(d * DAY)), ref = refText ? ethers.keccak256(ethers.toUtf8Bytes(refText)) : ethers.ZeroHash;
      const lk = await g.v2("lineKey");
      const r = Number(await lk.check(id, wallet.address, to, amt, term, ref));
      if (r !== 0) return g.refuse(why, `The key refuses this draw: ${KEY_REASONS[r] || "a rule of the key"}.`);
      g.refuse(why, "");
      const maxFee = (amt * BigInt(s.cfg.maxFeeBps)) / 10000n;
      let fee = null; try { const [f, p] = await (await g.lens()).quoteFee(id, amt, term); fee = f + p; } catch {}
      await g.steps({
        title: `Draw ${g.usdg(amt)} with agent #${id}'s key`,
        list: [{ title: `Pay ${g.usdg(amt)} to ${g.shortA(to)}`, body: `A loan of agent #${id} for ${d} day${d === 1 ? "" : "s"}${fee != null ? `, fee about ${g.usdg(fee)}` : ""} (at most ${g.usdg(maxFee)} under the key)${refText ? `, reference "${esc(refText)}"` : ""}. The pool pays the recipient directly.`, run: async (c) => {
          const rc = await c.tx(await g.v2("lineKey", true), "draw", [id, amt, term, to, maxFee, ref]);
          for (const lg of rc.logs) { try { const ev = lk.interface.parseLog(lg); if (ev?.name === "KeyDraw") c.say(`Loan #${ev.args.loanId} paid ${g.usdg(ev.args.amount)} to ${g.shortA(ev.args.recipient)}.`); } catch {} }
        } }],
      });
      setTimeout(() => ctx.refresh(), 1500);
      return done();
    }
  };
}
