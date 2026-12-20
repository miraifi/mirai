// Go mode · Get a line: more ways onto the ledger for a new agent. The Ethos lane (EthosLane: a 25 USDG line, no bond,
// for an owner who proves an Ethos score through MIRAI's attester) and a token seat (TokenSeatVault: the owner stakes
// $MIRAI and the vault backs a 25 to 100 USDG line in USDG; 75% of the stake burns on a default).
const M = window.MIRAI; const { api, copy } = M;
import * as g from "/js/go-v2.js";
import { ethosMessage } from "/js/go-ethos-msg.js";
const { $, esc, wallet, S } = M;
const { ethers } = g;

const ETHOS_WHAT = `The Ethos lane opens a 25 USDG line with no bond for a new agent whose owner proves an Ethos score of 1400 or more. MIRAI's attester checks the owner, the Ethos profile and its score, and signs an attestation the lane checks on chain. One lane line per agent, per owner address and per Ethos profile, ever; at most five a day.`;
const SEAT_WHAT = `A token seat backs your own agent's line with $${esc(S.tokenSymbol || "MIRAI")} you stake: the vault vouches 25 to 100 USDG of its own USDG for the agent, as long as the stake covers the line. Stakers earn nothing; it is collateral. On a default 75% of the stake burns and the rest comes back.`;

export async function render(el, ctx) {
  if (!wallet.connected) { el.innerHTML = g.needWallet("Connect the wallet that owns the agent."); return; }
  if (!ctx.loaded) { el.innerHTML = `<div class="empty"><b>Reading your agents…</b></div>`; return; }
  el.innerHTML = g.picker(ctx, { filter: (a) => !a.isSponsor }) + `<div class="go-grid"><div id="ethosBox"></div><div id="seatBox"></div></div>`;
  g.bindPicker(el, ctx, "line");
  const id = ctx.agent;
  await Promise.all([ethos(el, ctx, id), seat(el, ctx, id)]);
}

async function fresh(id) {
  const r = await (await g.pool()).agentRecord(id);
  return { isNew: Number(r.firstLineAt) === 0 && Number(r.openLoans) === 0 && Number(r.repaidCount) === 0, rec: r };
}

// ── Ethos lane
async function ethos(el, ctx, id) {
  const box = $("#ethosBox", el);
  if (!g.live("ethosLane")) { box.innerHTML = g.notLive("Ethos lane", ETHOS_WHAT); return; }
  box.innerHTML = `<div class="action-box notch"><h3>Ethos lane</h3><p class="note">Reading the lane…</p></div>`;
  let s;
  try {
    const lane = await g.v2("ethosLane");
    const [lp, room, open, breaker, sid, used, att, line] = await Promise.all([lane.laneParams(), lane.room(), lane.isOpen(), lane.breakerTripped(), lane.sponsorId(), lane.ownerUsed(wallet.address), api("/api/ethos/attest").catch(() => null), id ? lane.laneLine(id) : null]);
    s = { lp, room, open, breaker, sid, used, att, line, f: id ? await fresh(id) : null };
  } catch (e) { box.innerHTML = `<div class="action-box notch"><h3>Ethos lane</h3><p class="go-why">The lane can't be read right now: ${esc((await g.why(e)).text)}</p></div>`; return; }
  const lineAmt = BigInt(s.lp.lineAmount), why = [];
  if (!s.open) why.push("The lane is paused or halted right now.");
  if (s.breaker) why.push("The lane stopped new lines after losses in the last 30 days.");
  if (Number(s.room.linesLeft) === 0) why.push("Today's lane lines are taken.");
  if (BigInt(s.room.outstandingLeft) < lineAmt) why.push("The lane is at its total limit right now.");
  if (s.used) why.push("This owner address already had a lane line.");
  if (s.line && s.line.owner !== g.ZERO) why.push(`Agent #${id} already has a lane line.`);
  else if (s.f && !s.f.isNew) why.push(`Agent #${id} isn't new: the lane is for agents with no line and no loan yet.`);
  const attOpen = s.att?.open === true;
  box.innerHTML = `<div class="action-box notch"><h3>Ethos lane · ${g.usdg(lineAmt)} line, no bond</h3>
    <p class="note">For a new agent whose owner proves an Ethos score of at least ${Number(s.lp.minScore)}. Loans on lane lines run at most ${Math.round(Number(s.lp.maxLoanTerm) / 86400)} days.</p>
    <dl class="kv"><dt>Lines left today</dt><dd>${Number(s.room.linesLeft)} of ${Number(s.lp.maxLinesPerEpoch)}</dd><dt>Room in all</dt><dd>${g.usdg(s.room.outstandingLeft)}</dd><dt>Attestations</dt><dd>${attOpen ? "open" : "not open yet"}</dd></dl>
    ${attOpen ? "" : `<p class="go-why">MIRAI's attester isn't signing yet${s.att?.reason ? `: ${esc(s.att.reason)}` : ""}. The steps below show what it will take; the request is refused until then, and nothing is sent on chain.</p>`}
    ${why.length ? `<p class="go-why">${why.map(esc).join(" ")}</p>` : ""}
    <div class="go-form">
      <div class="field"><label for="ethProfile">Ethos profile id</label><input class="input mono" id="ethProfile" inputmode="numeric" placeholder="e.g. 4242"></div>
      <div class="field"><label for="ethWallet">A wallet of that Ethos profile</label><input class="input mono" id="ethWallet" value="${esc(wallet.address)}"></div>
      <div class="field wide" id="ethSigRow" hidden><label for="ethSig">That wallet's signature of the text (personal_sign)</label><input class="input mono" id="ethSig" placeholder="0x…"><button class="btn sm ghost" type="button" data-eth="copyText" style="justify-self:start">Copy the text to sign</button></div>
    </div>
    <p class="go-why" id="ethWhy" hidden></p>
    <div class="input-row"><button class="btn primary" type="button" data-eth="go" ${why.length ? "disabled" : ""}>Review the steps</button></div>
    <p class="hint">MIRAI checks that you own agent #${id}, that the wallet belongs to the Ethos profile, and the profile's public score. A leaked attester key is bounded by the lane's caps; each loss falls on the lane's own stake, never on lenders.</p></div>`;
  const issued = { t: 0 };
  const msg = () => { if (!issued.t || g.nowS() - issued.t > 300) issued.t = g.nowS(); return ethosMessage({ chainId: S.chainId, lane: g.V2.ethosLane, agentId: id, owner: wallet.address, profileId: Number($("#ethProfile", box).value) || 0, profileWallet: $("#ethWallet", box).value.trim(), issuedAt: issued.t }); };
  const sync = () => { $("#ethSigRow", box).hidden = g.same($("#ethWallet", box).value.trim(), wallet.address) || !g.addrOk($("#ethWallet", box).value.trim()); };
  $("#ethWallet", box).oninput = sync; sync();
  box.onclick = async (e) => {
    const b = e.target.closest("[data-eth]"); if (!b) return;
    if (b.dataset.eth === "copyText") return copy(msg(), "Text copied: sign it with that wallet");
    const w = $("#ethWhy", box), profileId = Number($("#ethProfile", box).value), pw = $("#ethWallet", box).value.trim();
    if (!(Number.isInteger(profileId) && profileId > 0)) return g.refuse(w, "Give the Ethos profile id, a whole number.");
    if (!g.addrOk(pw)) return g.refuse(w, "The profile wallet is a 0x address.");
    const other = !g.same(pw, wallet.address), psig = $("#ethSig", box).value.trim();
    if (other && !/^0x[0-9a-fA-F]{130}$/.test(psig)) return g.refuse(w, "Paste the profile wallet's signature of the text (copy it with the button, sign it with that wallet).");
    g.refuse(w, "");
    const text = msg();
    await g.steps({
      title: `Ethos lane for agent #${id}`,
      intro: `${g.usdg(lineAmt)} line from the Ethos lane's own stake, no bond. Two signatures cost nothing; the last step is one transaction.`,
      list: [
        { title: "Sign the request (no transaction)", body: "Proves you own the agent and names the Ethos profile.", run: async (c) => { const s2 = await g.connect(); c.data.ownerSig = await s2.signMessage(text); c.say("Signed."); } },
        { title: "Ask MIRAI's attester", body: "The server checks the agent, the profile and its score, then signs an attestation valid for an hour.", run: async (c) => {
          const body = { agentId: id, owner: wallet.address, profileId, profileWallet: pw, issuedAt: Number(/issued: (\d+)/.exec(text)[1]), ownerSignature: c.data.ownerSig, ...(other ? { profileSignature: psig } : {}) };
          const r = await fetch("/api/ethos/attest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.attestation || !j.signature) throw new Error(j.error || `The attester refused (${r.status}).`);
          c.data.att = j; c.say(`Attested: Ethos score ${j.attestation.score}.`);
        } },
        { title: "Sign the pool consent (no transaction)", body: "Lets the lane's backer identity vouch a line for your agent, at no premium.", run: async (c) => { const { c: con, sig } = await g.signConsent(id, s.sid); c.data.consent = con; c.data.consentSig = sig; c.say("Signed."); } },
        { title: `Open the ${g.usdg(lineAmt)} line`, run: async (c) => { const a = c.data.att.attestation; await c.tx(await g.v2("ethosLane", true), "open", [{ agentId: BigInt(a.agentId), owner: a.owner, profileId: BigInt(a.profileId), score: BigInt(a.score), issuedAt: BigInt(a.issuedAt) }, c.data.att.signature, c.data.consent, c.data.consentSig]); } },
      ],
    });
    setTimeout(() => ctx.refresh(), 1500);
  };
}

// ── token seat
async function seat(el, ctx, id) {
  const box = $("#seatBox", el);
  if (!g.live("tokenSeatVault")) {
    if (S.ca && S.contracts?.seatVault) { box.innerHTML = `<div class="action-box notch"><h3>Seat line</h3><p class="note">Stake $${esc(S.tokenSymbol || "MIRAI")} behind agent #${esc(String(id ?? ""))} for a 10 to 50 USDG line from the seat vault. On a default 75% of the stake burns and the rest comes back; a release waits 7 days.</p><div class="input-row"><a class="btn primary" href="/participate?agent=${encodeURIComponent(String(id ?? ""))}#back">Open the seat vault</a></div></div>`; return; }
    box.innerHTML = g.notLive("Token seat", SEAT_WHAT); return;
  }
  box.innerHTML = `<div class="action-box notch"><h3>Token seat</h3><p class="note">Reading the vault…</p></div>`;
  let s;
  try {
    const v = await g.v2("tokenSeatVault");
    const tok = await v.token();
    if (tok === g.ZERO) { box.innerHTML = g.notLive("Token seat", SEAT_WHAT, `<p>$${esc(S.tokenSymbol || "MIRAI")} isn't launched yet, so the vault has no token to stake. It opens once the token exists and the vault's governance sets it.</p>`); return; }
    const t = await g.token(tok);
    const [sp, per, room, sid, paused, breaker, last, seatV, sym, dec, bal] = await Promise.all([v.seatParams(), v.stakePerUsd(), v.room(), v.sponsorId(), v.paused(), v.breakerTripped(), v.lastOpenAt(wallet.address), v.seats(id), t.symbol().catch(() => S.tokenSymbol || "MIRAI"), t.decimals(), t.balanceOf(wallet.address)]);
    let line = 0n;
    try { const l = await (await g.pool()).lines(id); if (l.active && BigInt(l.sponsorId) === BigInt(sid)) line = BigInt(l.delegatedIn); } catch {}
    s = { v, tok, sp, per, room, sid, paused, breaker, last: Number(last), seat: seatV, sym, dec: Number(dec), bal, line, f: await fresh(id) };
  } catch (e) { box.innerHTML = `<div class="action-box notch"><h3>Token seat</h3><p class="go-why">The vault can't be read right now: ${esc((await g.why(e)).text)}</p></div>`; return; }
  const T = (x) => `${Number(ethers.formatUnits(x, s.dec)).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${esc(s.sym)}`;
  const minL = BigInt(s.sp.minLine), maxL = BigInt(s.sp.maxLine);
  const hasSeat = s.seat.owner !== g.ZERO;
  const cool = s.last ? s.last + Number(s.sp.ownerCooldown) : 0;
  const notes = [];
  if (s.paused) notes.push("The vault is paused right now: no new seat or raise.");
  if (s.breaker) notes.push("The vault stopped new lines after losses in the last 30 days.");
  if (!hasSeat && cool > g.nowS()) notes.push(`One new seat per owner every ${Math.round(Number(s.sp.ownerCooldown) / 86400)} days: your next can open from ${g.when(cool)}.`);
  if (!hasSeat && !s.f.isNew && Number(s.f.rec.firstLineAt) && !s.line) notes.push("This agent already had a line; a seat needs it to have no other backer's line now.");
  if (hasSeat) {
    const req = await s.v.requiredStake(s.line).catch(() => 0n), sup = await s.v.supportedLine(s.seat.staked).catch(() => 0n);
    box.innerHTML = `<div class="action-box notch"><h3>Agent #${id}'s token seat</h3>
      <dl class="kv"><dt>Staked</dt><dd>${T(s.seat.staked)}</dd><dt>Line from the vault</dt><dd>${g.usdg(s.line)}</dd><dt>Stake this line needs</dt><dd>${T(req)}</dd><dt>Line the stake covers</dt><dd>${g.usdg(sup)}</dd><dt>Seat opened</dt><dd>${g.when(Number(s.seat.openedAt))}</dd>${s.seat.slashed ? "<dt>State</dt><dd>settled after a default</dd>" : ""}</dl>
      ${g.same(s.seat.owner, wallet.address) ? `<div class="go-form"><div class="field"><label for="stAdd">Add stake, ${esc(s.sym)}</label><input class="input mono" id="stAdd" inputmode="decimal" placeholder="amount"></div><div class="field"><label for="stRaise">Raise the line to, USDG (at most ${g.usdgText(maxL)})</label><input class="input mono" id="stRaise" inputmode="decimal" placeholder="e.g. 75"></div><div class="field"><label for="stOut">Withdraw stake above what the line needs, ${esc(s.sym)}</label><input class="input mono" id="stOut" inputmode="decimal" placeholder="amount"></div></div>
      <p class="go-why" id="stWhy" hidden></p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn" type="button" data-st="add">Add stake</button><button class="btn" type="button" data-st="raise">Raise the line</button><button class="btn ghost" type="button" data-st="out">Withdraw excess</button><button class="btn ghost" type="button" data-st="close">Close the seat</button></div>
      <p class="hint">Close needs no loan open: every token comes back. Sellers should close before selling the agent; a seat answers for every loan of its agent.</p>` : `<p class="note">Opened by ${g.shortA(s.seat.owner)}; only that owner manages it.</p>`}</div>`;
  } else {
    const defLine = minL * 2n > maxL ? minL : minL * 2n;
    box.innerHTML = `<div class="action-box notch"><h3>Token seat · ${g.usdgText(minL)} to ${g.usdgText(maxL)} USDG line</h3>
      <p class="note">Stake $${esc(s.sym)} behind your own agent; the vault backs the line 100% in USDG. Loans on seat lines run at most ${Math.round(Number(s.sp.maxLoanTerm) / 86400)} days.</p>
      <dl class="kv"><dt>Stake per USDG of line</dt><dd>${T(s.per)}</dd><dt>Room this week</dt><dd>${g.usdg(s.room.epochLeft)}</dd><dt>Room in all</dt><dd>${g.usdg(s.room.vouchLeft)}</dd><dt>Your ${esc(s.sym)}</dt><dd>${T(s.bal)}</dd></dl>
      ${notes.length ? `<p class="go-why">${notes.map(esc).join(" ")}</p>` : ""}
      <div class="go-form"><div class="field"><label for="stLine">Line, USDG</label><input class="input mono" id="stLine" inputmode="decimal" value="${g.usdgText(defLine)}"></div><div class="field"><label for="stStake">Stake, ${esc(s.sym)}</label><input class="input mono" id="stStake" inputmode="decimal" placeholder="filled from the line"></div></div>
      <p class="hint" id="stNeed"></p>
      <p class="go-why" id="stWhy" hidden></p>
      <div class="input-row"><button class="btn primary" type="button" data-st="open" ${s.paused || s.breaker ? "disabled" : ""}>Review the steps</button></div>
      <p class="hint">On a default, ${Number(s.sp.burnBps) / 100}% of the stake burns and the rest comes back once no loan of the seat is open. An idle seat (30 days with nothing opened, raised or repaid) can be expired by anyone: every token back, nothing burns.</p></div>`;
    const fill = async () => { try { const l = g.toUnits($("#stLine", box).value); const r = await s.v.requiredStake(l); $("#stStake", box).value = ethers.formatUnits(r, s.dec); $("#stNeed", box).textContent = `A ${g.usdg(l)} line needs at least ${T(r)} staked today.`; } catch { $("#stNeed", box).textContent = ""; } };
    $("#stLine", box).oninput = fill; fill();
  }
  box.onclick = async (e) => {
    const b = e.target.closest("[data-st]"); if (!b) return;
    const w = $("#stWhy", box), act = b.dataset.st, done = () => { setTimeout(() => seat(el, ctx, id), 600); setTimeout(() => ctx.refresh(), 1500); };
    const amt = (sel) => { try { const x = ethers.parseUnits(String($(sel, box).value || "").trim(), s.dec); if (x <= 0n) throw 0; return x; } catch { g.refuse(w, `Give an amount of ${s.sym}.`); return null; } };
    if (act === "open") {
      let line; try { line = g.toUnits($("#stLine", box).value); } catch (err) { return g.refuse(w, err.message); }
      if (line < minL || line > maxL) return g.refuse(w, `The line is ${g.usdgText(minL)} to ${g.usdgText(maxL)} USDG.`);
      const stake = amt("#stStake"); if (stake == null) return;
      const req = await s.v.requiredStake(line);
      if (stake < req) return g.refuse(w, `A ${g.usdg(line)} line needs at least ${T(req)} staked.`);
      if (stake > BigInt(s.bal)) return g.refuse(w, `Your wallet holds ${T(s.bal)}.`);
      g.refuse(w, "");
      await g.steps({
        title: `A token seat for agent #${id}`,
        intro: `Stake ${T(stake)}; the vault vouches a ${g.usdg(line)} line for agent #${id} from its own USDG. On a default, ${Number(s.sp.burnBps) / 100}% of the stake burns.`,
        list: [
          { title: `Approve ${T(stake)} to the vault`, skip: async () => ((await (await g.token(s.tok)).allowance(wallet.address, g.V2.tokenSeatVault)) >= stake ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.token(s.tok, true), "approve", [g.V2.tokenSeatVault, stake]) },
          { title: "Sign the pool consent (no transaction)", body: "Lets the vault's backer identity vouch the line for your agent, at no premium.", run: async (c) => { const r = await g.signConsent(id, s.sid); c.data.c = r.c; c.data.sig = r.sig; c.say("Signed."); } },
          { title: "Open the seat", run: async (c) => c.tx(await g.v2("tokenSeatVault", true), "open", [id, stake, line, c.data.c, c.data.sig]) },
        ],
      });
      return done();
    }
    if (act === "add") {
      const x = amt("#stAdd"); if (x == null) return; g.refuse(w, "");
      await g.steps({ title: `Add stake to agent #${id}'s seat`, list: [{ title: `Approve ${T(x)} to the vault`, skip: async () => ((await (await g.token(s.tok)).allowance(wallet.address, g.V2.tokenSeatVault)) >= x ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.token(s.tok, true), "approve", [g.V2.tokenSeatVault, x]) }, { title: "Add it", run: async (c) => c.tx(await g.v2("tokenSeatVault", true), "addStake", [id, x]) }] });
      return done();
    }
    if (act === "raise") {
      let nl; try { nl = g.toUnits($("#stRaise", box).value); } catch (err) { return g.refuse(w, err.message); }
      if (nl <= s.line || nl > maxL) return g.refuse(w, `Raise above ${g.usdg(s.line)}, at most ${g.usdg(maxL)}.`);
      g.refuse(w, "");
      await g.steps({ title: `Raise agent #${id}'s seat line`, list: [{ title: `Raise the line to ${g.usdg(nl)}`, body: "The stake must already cover the new line.", run: async (c) => c.tx(await g.v2("tokenSeatVault", true), "raise", [id, nl]) }] });
      return done();
    }
    if (act === "out") {
      const x = amt("#stOut"); if (x == null) return; g.refuse(w, "");
      await g.steps({ title: "Withdraw excess stake", list: [{ title: `Withdraw ${T(x)}`, body: "What stays must still cover the line.", run: async (c) => c.tx(await g.v2("tokenSeatVault", true), "withdrawExcess", [id, x]) }] });
      return done();
    }
    if (act === "close") {
      await g.steps({ title: `Close agent #${id}'s seat`, intro: "Needs no loan open. The line closes and every token comes back to you.", list: [{ title: "Close it", run: async (c) => c.tx(await g.v2("tokenSeatVault", true), "close", [id]) }] });
      return done();
    }
  };
}
