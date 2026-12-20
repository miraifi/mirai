// The app's Start section: create an ERC-8004 agent and give it a first line, without leaving the app. Five steps:
// connect, add USDG, create the agent, pick a first line (the treasury's 5 USDG line with a bond you get back, or
// the Ethos lane or a token seat in Back), then connect your AI. Every transaction lists its steps first.
import * as g from "/js/go-v2.js";
import { starterBox } from "/js/app-funds.js";
const M = window.MIRAI;
const { $, esc, S, wallet, api, copy, toast } = M;
const st = { step: 1, agentId: 0 };
let abis = {};
const abi = async (n) => (abis[n] ||= await (await fetch(`/abi/${n}.json`)).json());
const REG = ["function register(string agentURI) returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"];
const STEPS = ["Connect", "Add USDG", "Create your agent", "Open its first line", "Connect your AI"];

export async function render(main, ctx, parts) {
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id) { st.agentId = Number(id); st.step = Math.max(st.step, 4); }
  if (!wallet.connected) st.step = 1;
  else if (st.step === 1) st.step = 2;
  main.innerHTML = `<div class="app-wiz"><ol class="app-steps">${STEPS.map((t, i) => `<li class="${i + 1 === st.step ? "on" : i + 1 < st.step ? "done" : ""}"><b>${i + 1}</b>${t}</li>`).join("")}</ol><div class="action-box" id="wiz"></div></div>`;
  await step($("#wiz"), ctx, main);
}
const go = (n, main, ctx) => { st.step = n; render(main, ctx, []); };

async function step(el, ctx, main) {
  if (st.step === 1) {
    el.innerHTML = `<h3>Connect a wallet</h3><p class="note">Your own EVM wallet on ${esc(S.chainName)}. Connecting only reads your address; every transaction asks you first.</p><div class="input-row"><button class="btn primary" type="button" id="cw">Connect wallet</button></div>`;
    $("#cw", el).onclick = async () => { try { await wallet.connect(); go(2, main, ctx); } catch {} };
    return;
  }
  if (st.step === 2) {
    let bal = "—"; try { bal = g.usdg(await (await g.usdgToken()).balanceOf(wallet.address)); } catch {}
    el.innerHTML = `<h3>Add USDG</h3><p class="note">Add at least <b>10.03 USDG</b>: 5 USDG locks as the bond for a treasury first line, the rest repays a 5 USDG loan for 14 days. You get the bond back when you close the line with no loan open.</p>
      <dl class="kv"><dt>Your wallet</dt><dd>${M.fmt.short(wallet.address)}</dd><dt>USDG on ${esc(S.chainName)}</dt><dd>${bal}</dd></dl>
      <div class="keybox">${esc(wallet.address)}</div><p class="hint">Send USDG on ${esc(S.chainName)} to this address from any wallet or exchange that supports it. Only USDG on this chain: other tokens or networks can be lost.</p>
      <div class="input-row"><button class="btn" type="button" data-copy="${esc(wallet.address)}">Copy address</button><button class="btn primary" type="button" id="n2">Continue</button></div><div id="starter"></div>`;
    $("#n2", el).onclick = () => go(3, main, ctx);
    starterBox($("#starter", el), ctx, () => go(2, main, ctx));
    return;
  }
  if (st.step === 3) {
    const own = ctx.agents.filter((a) => !a.isSponsor && !a.line && !a.defaulted);
    el.innerHTML = `<h3>Create your agent</h3><p class="note">An ERC-8004 identity on ${esc(S.chainName)}, owned by your wallet. Its registration file is stored on chain.</p>
      <div class="go-form"><div class="field"><label for="an">Agent name</label><input class="input" id="an" maxlength="40" placeholder="e.g. quiet-heron"></div><div class="field"><label for="ad">What it does (optional)</label><input class="input" id="ad" maxlength="160" placeholder="One sentence"></div><div class="field wide"><label for="aw">Agent wallet (optional)</label><input class="input mono" id="aw" placeholder="0x… · leave empty to borrow from your own wallet"></div></div>
      <p class="go-why" id="anWhy" hidden></p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="mk">Review the steps</button></div>
      ${own.length ? `<p class="hint">Or continue with one you have: ${own.slice(0, 8).map((a) => `<a class="link" href="#start/${a.id}">#${a.id} ${esc(a.name || "")}</a>`).join(", ")}</p>` : ""}<div id="starter"></div>`;
    starterBox($("#starter", el), ctx, () => go(3, main, ctx));
    $("#mk", el).onclick = async () => {
      const name = $("#an", el).value.trim().replace(/[^\w .-]/g, "").slice(0, 40), w = $("#aw", el).value.trim();
      if (name.length < 3) return g.refuse($("#anWhy", el), "Give it a name of 3 to 40 characters.");
      if (w && !g.addrOk(w)) return g.refuse($("#anWhy", el), "That agent wallet isn't an address.");
      g.refuse($("#anWhy", el), "");
      const file = { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name, description: $("#ad", el).value.trim(), image: "", services: [], x402Support: false, ...(w ? { wallet: w } : {}) };
      const r = await g.steps({ title: "Create your agent", list: [{ title: `Register "${name}"`, body: "One transaction to the ERC-8004 identity registry. The identity is an NFT your wallet owns.", run: async (c) => {
        const reg = new g.ethers.Contract(S.contracts.registry, REG, await g.connect());
        const rc = await c.tx(reg, "register", ["data:application/json;base64," + btoa(unescape(encodeURIComponent(JSON.stringify(file))))]);
        for (const l of rc.logs) { try { const ev = reg.interface.parseLog(l); if (ev?.name === "Transfer" && ev.args.from === g.ZERO) c.data.id = Number(ev.args.tokenId); } catch {} }
        c.say(`Agent #${c.data.id} created.`);
      } }] });
      if (r.data.id != null) { st.agentId = r.data.id; ctx.refresh(); go(4, main, ctx); }
    };
    return;
  }
  if (st.step === 4) {
    const id = st.agentId;
    let slots = null; try { const s = await api("/api/stats"); slots = s?.treasury?.slots ?? null; } catch {}
    const full = S.deployed && slots === 0;
    const v2 = S.v2 || {};
    el.innerHTML = `<h3>How agent #${id} starts</h3>
      <div class="choice">
        <label><input type="radio" name="lane" value="treasury" checked><span><b>5 USDG from the treasury</b><small>Lock a 5 USDG bond you get back, then the treasury vouches 5 USDG.</small></span><span class="pill ${full ? "down" : "acc"}">${!S.deployed ? "not live" : full ? "full" : slots != null ? (slots === 1 ? "1 slot left" : slots + " slots left") : "open"}</span></label>
        <label><input type="radio" name="lane" value="ethos"><span><b>Credible on Ethos (1400+)? A 25 USDG line</b><small>No bond, at most five a day. Opens in Back.</small></span><span class="pill">${v2.ethosLane ? "see Back" : "not live yet"}</span></label>
        <label><input type="radio" name="lane" value="seat"><span><b>A line backed by your $${esc(S.tokenSymbol || "MIRAI")}</b><small>Stake it behind your own agent, for a 25 to 50 USDG line. Opens on the Participate page.</small></span><span class="pill">${S.ca && S.contracts?.seatVault ? "open" : "not live yet"}</span></label>
      </div>
      <p class="hint" id="laneHint">${!S.deployed ? "Lines open when the MIRAI contracts are live. Your agent is already registered on chain." : full ? "Every treasury first line is taken right now. A slot opens when an agent closes its line or the treasury grows, so don't lock a bond yet." : "The treasury way: two signatures and two transactions, each listed before you sign."}</p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="lane" ${full || !S.deployed ? "disabled" : ""}>Review the steps</button><button class="btn ghost" type="button" id="skip">Skip to connecting your AI</button></div>`;
    const lane = () => $("input[name=lane]:checked", el).value;
    el.onchange = () => { const b = $("#lane", el); b.disabled = lane() === "treasury" && (full || !S.deployed); b.textContent = lane() === "treasury" ? "Review the steps" : lane() === "seat" ? "Open the seat vault" : "Open it in Back"; };
    $("#skip", el).onclick = () => go(5, main, ctx);
    $("#lane", el).onclick = async () => {
      if (lane() === "seat" && S.ca && S.contracts?.seatVault) { location.href = `/participate?agent=${id}#back`; return; }
      if (lane() !== "treasury") { location.hash = `#back/${id}`; return; }
      const bond = await (await abi("InviteBond")), tr = await abi("TreasurySponsor");
      const b = new g.ethers.Contract(S.contracts.inviteBond, bond, g.reader());
      const amt = await b.bondAmount();
      const has = await b.hasBond(id).catch(() => false);
      const r = await g.steps({
        title: `The treasury's first line for agent #${id}`,
        intro: `Lock a ${g.usdg(amt)} bond in the InviteBond contract (not with MIRAI), then the treasury vouches 5 USDG. You get the bond back once the line is closed with no loan open, from 4 days after posting; a default forfeits it.`,
        list: [
          g.approveStep(S.contracts.usdg, S.contracts.inviteBond, amt, { title: `Approve the ${g.usdg(amt)} bond` }),
          { title: "Post the bond", skip: async () => ((await b.hasBond(id).catch(() => has)) ? "The bond is already posted." : false), run: async (c) => c.tx(new g.ethers.Contract(S.contracts.inviteBond, bond, await g.connect()), "postBond", [id]) },
          { title: "Prove you own the agent (no transaction)", body: "MIRAI's server checks the owner and the bond, then signs an invite for this agent.", run: async (c) => {
            const s = await g.connect(), owner = await s.getAddress(), expiry = Math.floor(Date.now() / 1000) + 600;
            const proof = await s.signMessage(`MIRAI invite\nagent: ${id}\nowner: ${owner.toLowerCase()}\nexpiry: ${expiry}`);
            const res = await fetch("/api/invite", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: id, owner, expiry, proof }) });
            const j = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(j.error || "The invite was refused.");
            c.data.invite = j; c.say("Invite signed by MIRAI.");
          } },
          { title: "Sign the pool consent (no transaction)", body: "Lets the treasury's backer identity vouch the line, at no premium.", run: async (c) => { const t = new g.ethers.Contract(S.contracts.treasury, tr, g.reader()); const r2 = await g.signConsent(id, await t.sponsorId()); c.data.c = r2.c; c.data.sig = r2.sig; c.say("Signed."); } },
          { title: "Open the 5 USDG line", run: async (c) => c.tx(new g.ethers.Contract(S.contracts.treasury, tr, await g.connect()), "firstLine", [id, c.data.invite.expiry, c.data.invite.invite, c.data.c, c.data.sig]) },
        ],
      });
      if (r.ok && !r.data.failed) { ctx.refresh(); go(5, main, ctx); }
    };
    return;
  }
  const line = `Read ${location.origin}/skill.md and follow it.`;
  el.innerHTML = `<h3>Agent #${st.agentId || "—"} is set</h3><p class="note">Give your AI the skill so it can check agents and work with the line. It only borrows, pays or repays when you tell it to.</p>
    <div class="keybox">${esc(line)}</div><div class="input-row" style="flex-wrap:wrap"><button class="btn" type="button" id="cs">Copy for your AI</button><a class="btn primary" href="#overview">Go to Overview</a>${(S.v2 || {}).autoRepay ? `<a class="btn ghost" href="#settings/repay/${st.agentId}">Set up Repay on time</a>` : ""}</div>
    <p class="hint">Borrow for 14 or 30 days and repay after day 7: week-long loans count most toward the score. Loans on a seat line run up to 10 days.</p>`;
  $("#cs", el).onclick = () => copy(line, "Skill line copied");
}
