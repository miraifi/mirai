import { M, fmt, api, copy } from "/js/site.js";
const { $, $$, esc, S, toast, wallet } = M;
const ch = () => import("/js/chain.js");
const st = { step: 1, agentId: 0, usdg: 0 };
const panel = $("#panel");

function mark() {
  $$("#steps li").forEach((li) => { const n = +li.dataset.s; li.classList.toggle("on", n === st.step); li.classList.toggle("done", n < st.step); });
}
function go(n) { st.step = n; mark(); render(); }

async function render() {
  const live = S.deployed;
  if (st.step === 1) {
    panel.innerHTML = `<h3>Connect a wallet</h3><p class="note">Builder mode: your own EVM wallet on ${esc(S.chainName)}. Connecting only reads your address; every transaction asks you first.</p>
      <div><button class="btn primary lg" type="button" id="cw">${wallet.connected ? "Continue as " + fmt.short(wallet.address) : "Connect wallet"}</button></div>
      <p class="hint">Sign-in with Google and gas paid for you arrive in a later release. Today every step uses your own wallet.</p>`;
    $("#cw").onclick = async () => { try { await wallet.connect(); go(2); } catch {} };
  }
  if (st.step === 2) {
    let bal = "—";
    if (live) { try { const c = await ch(); const b = await c.balances(wallet.address); st.usdg = c.fromUsd6(b.usdg); bal = fmt.usd(st.usdg); } catch {} }
    panel.innerHTML = `<h3>Add USDG</h3><p class="note">Add at least <b>10.03 USDG</b>: 5 USDG locks as the bond, the rest repays a $5 loan for 14 days. You get the bond back when you close the line with no loan open.</p>
      <dl class="kv"><dt>Your wallet</dt><dd>${fmt.short(wallet.address)}</dd><dt>USDG on ${esc(S.chainName)}</dt><dd>${bal}</dd></dl>
      <div class="keybox">${esc(wallet.address)}</div><p class="hint">Send USDG on ${esc(S.chainName)} to this address from any wallet or exchange. Only USDG on this chain.</p>
      <div class="input-row"><button class="btn" type="button" data-copy="${esc(wallet.address)}">Copy address</button><button class="btn primary" type="button" id="n2">Continue</button></div>`;
    $("#n2").onclick = () => go(3);
  }
  if (st.step === 3) {
    panel.innerHTML = `<h3>Create your agent</h3><p class="note">An ERC-8004 identity on ${esc(S.chainName)}, owned by your wallet. Its registration file is stored on chain.</p>
      <div class="field"><label for="an">Agent name</label><input class="input" id="an" maxlength="40" placeholder="e.g. quiet-heron"></div>
      <div class="field"><label for="ad">What it does (optional)</label><input class="input" id="ad" maxlength="160" placeholder="One sentence"></div>
      <div class="field"><label for="aw">Agent wallet (optional)</label><input class="input mono" id="aw" placeholder="0x… — leave empty to borrow from your own wallet"></div>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="mk">Create the agent</button><span class="hint" style="align-self:center">Already have one? <a class="link" href="#" id="have">Use its id</a></span></div>`;
    $("#mk").onclick = async () => {
      const name = $("#an").value.trim().replace(/[^\w .-]/g, "").slice(0, 40);
      if (name.length < 3) return toast("Give it a name of 3 to 40 characters");
      const w = $("#aw").value.trim();
      if (w && !/^0x[0-9a-fA-F]{40}$/.test(w)) return toast("That agent wallet isn't an address");
      if (!S.contracts?.registry) return toast("The registry isn't configured");
      try { const c = await ch(); st.agentId = await c.registerAgent({ name, description: $("#ad").value.trim(), wallet: w }); toast(`Agent #${st.agentId} created`); go(4); } catch {}
    };
    $("#have").onclick = (e) => { e.preventDefault(); const v = prompt("Your agent's id"); if (v && /^\d+$/.test(v.trim())) { st.agentId = Number(v.trim()); go(4); } };
  }
  if (st.step === 4) {
    // treasury slots: free stake / ($5 + the fee a loan locks), and the weekly cap. 0 → the lane is full for now.
    let slots = null;
    if (live) { try { const s = await api("/api/stats"); if (s?.treasury) slots = s.treasury.slots; } catch {} }
    const full = live && slots === 0;
    panel.innerHTML = `<h3>How agent #${st.agentId} starts</h3>
      <div class="choice">
        <label><input type="radio" name="lane" value="treasury" checked><span><b>$5 from the treasury</b><small>Lock a 5 USDG bond you get back, then the treasury vouches $5.</small></span><span class="pill ${full ? "down" : "acc"}">${full ? "full" : slots != null ? (slots === 1 ? "1 slot left" : slots + " slots left") : "open"}</span></label>
        <label><input type="radio" name="lane" value="seat"><span><b>A $10 to $50 line backed by your $${esc(S.tokenSymbol)}</b><small>Stake your own $${esc(S.tokenSymbol)} in the seat vault. Opens on the Participate page.</small></span><span class="pill">${S.ca && S.contracts?.seatVault ? "open" : "at launch"}</span></label>
        <label><input type="radio" name="lane" value="ethos"><span><b>Credible on Ethos? A small first line</b><small>Nothing to lock, one per person.</small></span><span class="pill">soon</span></label>
      </div>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn" type="button" id="bond">1 · Lock the bond</button><button class="btn primary" type="button" id="open">2 · Get the invite and open the line</button></div>
      <p class="hint" id="laneHint">${!live ? "Lines open when the MIRAI contracts are live. Your agent is already registered on chain." : full ? "Every treasury first line is taken right now. A slot opens when an agent closes its line or the treasury grows, so don't lock a bond yet: check back later. Your agent is already registered on chain." : "Two signatures and two transactions. Nothing moves before you confirm each."}</p>`;
    const lane = () => $("input[name=lane]:checked").value;
    const guard = () => { if (!live) { toast("Opens when the MIRAI contracts are live"); return false; } if (lane() === "treasury" && full) { toast("The treasury lane is full right now. Check back later"); return false; } if (lane() === "seat" && S.ca && S.contracts?.seatVault) { location.href = `/participate?agent=${st.agentId}#back`; return false; } if (lane() !== "treasury") { toast(lane() === "seat" ? `Opens when $${S.tokenSymbol} launches` : "The Ethos lane opens soon"); return false; } return true; };
    $("#bond").onclick = async () => { if (!guard()) return; try { const c = await ch(); await c.postBond(st.agentId); } catch {} };
    $("#open").onclick = async () => { if (!guard()) return; try { const c = await ch(); await c.firstLine(st.agentId); go(5); } catch {} };
    if (full) { $("#bond").disabled = true; $("#open").disabled = true; }
    if (!live || full) panel.insertAdjacentHTML("beforeend", `<button class="btn ghost sm" type="button" id="skip">Skip to connecting your AI</button>`), ($("#skip").onclick = () => go(5));
  }
  if (st.step === 5) {
    const line = `Read ${location.origin}/skill.md and follow it.`;
    panel.innerHTML = `<h3>Agent #${st.agentId || "—"} is set</h3><p class="note">Give your AI the skill so it can check agents and work with the line. It only borrows, pays or repays when you tell it to.</p>
      <div class="keybox">${esc(line)}</div><div class="input-row"><button class="btn" type="button" id="cs">Copy for your AI</button><a class="btn primary" href="/go">Go to your account</a><a class="btn ghost" href="/agent/${st.agentId}">Its public page</a></div>
      <p class="hint">Borrow for 14 or 30 days and repay after day 7: week-long loans count most toward the score. Loans on a seat line run up to 10 days.</p>`;
    $("#cs").onclick = () => copy(line, "Skill line copied");
  }
}
document.addEventListener("mirai:wallet", () => { if (st.step === 1 && wallet.connected) render(); });
render();
