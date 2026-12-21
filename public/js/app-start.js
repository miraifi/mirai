// The app's Start section: create an ERC-8004 agent, lock something and borrow, without leaving the app. Four steps:
// connect, create the agent, lock and borrow (app-quick.js: one screen, one window), connect your AI. Where the vaults
// that check every loan are not set, the third step lists the ways to open a line instead.
import * as g from "/js/go-v2.js";
import { starterBox } from "/js/app-funds.js";
import * as desk from "/js/go-desk.js";
import { quick, quickOn, needs } from "/js/app-quick.js";
const M = window.MIRAI;
const { $, esc, S, wallet, api, copy } = M;
const st = { step: 1, agentId: 0, loan: null };
const REG = ["function register(string agentURI) returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"];
const BAL = ["function balanceOf(address) view returns (uint256)"];
const STEPS = ["Connect", "Create your agent", quickOn() ? "Lock and borrow" : "Open its line", "Connect your AI"];
const A = ["quiet", "amber", "brisk", "calm", "lucky", "north", "silver", "steady"], N = ["heron", "crane", "otter", "falcon", "lynx", "maple", "comet", "harbor"];
const any = (l) => l[Math.floor(Math.random() * l.length)], aName = `${any(A)}-${any(N)}`; // a name to start from; the owner can type over it
const usd = (v) => `${(Math.floor(Number(v || 0) * 100) / 100).toFixed(2)} USDG`;

export async function render(main, ctx, parts) {
  const id = parts.find((p) => /^\d{1,9}$/.test(p));
  if (id) { st.agentId = Number(id); st.step = Math.max(st.step, 3); }
  if (!wallet.connected) st.step = 1;
  else if (st.step === 1) st.step = st.agentId ? 3 : 2;
  main.innerHTML = `<div class="app-wiz"><ol class="app-steps">${STEPS.map((t, i) => `<li class="${i + 1 === st.step ? "on" : i + 1 < st.step ? "done" : ""}"><b>${i + 1}</b>${t}</li>`).join("")}</ol><div class="action-box" id="wiz"></div></div>`;
  await step($("#wiz"), ctx, main);
}
const go = (n, main, ctx) => { st.step = n; render(main, ctx, []); };

// What this wallet could open a line with, in USDG: the seat vault's own price and cover for $MIRAI, and each stock
// token's Chainlink price and loan-to-value. An estimate to order the choices; the vaults decide on chain.
async function doors() {
  const [seat, stocks, vault] = await Promise.all([
    S.ca && S.contracts?.seatVault2 ? api("/api/seat2").catch(() => null) : S.ca && S.contracts?.seatVault ? api("/api/seat").catch(() => null) : null,
    S.contracts?.stockVault3 || S.contracts?.stockVault ? api("/api/stocks").catch(() => null) : null,
    S.contracts?.stockVault3 ? api("/api/stock3").catch(() => null) : null,
  ]);
  const bal = async (t) => BigInt(await new g.ethers.Contract(t, BAL, g.reader()).balanceOf(wallet.address));
  const out = { seat: null, stock: null, noSeat: Boolean(seat && Number(seat.free) < Number(seat.minLine)), noStock: Boolean(vault && Number(vault.free) < 5e6) }; // a vault with no USDG free opens no line
  if (seat?.price?.lending) { // the vault that checks every loan: USDG units times 1e12 per token
    const cover = seat.cover / 10000, value = Number((await bal(seat.token)) * BigInt(seat.price.lending) / 10n ** BigInt(seat.decimals)) / 1e18;
    const min = Number(seat.minLine) / 1e6, step = Number(seat.lineStep) / 1e6;
    const line = Math.floor(Math.min(value / cover, ...[seat.line1, seat.free, seat.room.open].map((x) => Number(x) / 1e6)) / step) * step;
    if (value > 0 || seat.price.live) out.seat = { value, cover, min, line: seat.price.live && !seat.breaker && line >= min ? line : 0 };
  } else if (seat?.price) {
    const old = seat.now - seat.price.at > seat.maxAge;
    const cover = (seat.price.vol || old ? seat.cover.stress : seat.cover.base) / 10000;
    const value = Number(((await bal(S.ca)) * BigInt(seat.price.px)) / 10n ** BigInt(seat.decimals)) / 1e6;
    const min = Number(seat.minLine) / 1e6;
    const line = Math.min(value / cover, Number(seat.line1) / 1e6, Number(seat.free) / 1e6);
    out.seat = { value, cover, min, line: line >= min ? line : 0 };
  }
  if (stocks?.live) {
    const open = (stocks.rows || []).filter((r) => r.status === "open");
    const held = await Promise.all(open.map((r) => bal(r.token).catch(() => 0n)));
    let best = 0;
    const names = [];
    open.forEach((r, i) => {
      const v = (Number(held[i]) / 10 ** (r.decimals || 18)) * r.price * (r.ltv / 100);
      if (v >= 5) { names.push(r.symbol); best = Math.max(best, v); }
    });
    out.stock = { line: out.noStock ? 0 : Math.min(best, stocks.maxLine || 500, vault ? Math.floor(Number(vault.free) / 5e6) * 5 : 500), names };
  }
  return out;
}

async function step(el, ctx, main) {
  if (st.step === 1) {
    el.innerHTML = `<h3>Connect a wallet</h3><p class="note">Your own EVM wallet on ${esc(S.chainName)}. Connecting only reads your address; every transaction asks you first.</p><div class="input-row"><button class="btn primary" type="button" id="cw">Connect wallet</button></div><div id="needs"></div>`;
    if (quickOn()) needs().then((html) => { const box = $("#needs", el); if (box) box.innerHTML = `<h3>What you need for a first loan</h3>${html}`; }).catch(() => {});
    $("#cw", el).onclick = async () => { try { await wallet.connect(); go(st.agentId ? 3 : 2, main, ctx); } catch {} };
    return;
  }
  if (st.step === 2) {
    const own = ctx.agents.filter((a) => !a.isSponsor && !a.line && !a.defaulted);
    el.innerHTML = `<h3>Create your agent</h3><p class="note">An ERC-8004 identity on ${esc(S.chainName)}, owned by your wallet. Its registration file is stored on chain.</p>
      <div class="go-form"><div class="field"><label for="an">Agent name</label><input class="input" id="an" maxlength="40" value="${aName}"></div><div class="field"><label for="ad">What it does (optional)</label><input class="input" id="ad" maxlength="160" placeholder="One sentence"></div><div class="field wide"><label for="aw">Agent wallet (optional)</label><input class="input mono" id="aw" placeholder="0x… · leave empty to borrow from your own wallet"></div></div>
      <p class="go-why" id="anWhy" hidden></p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="mk">Review the steps</button></div>
      ${own.length ? `<p class="hint">Or continue with one you have: ${own.slice(0, 8).map((a) => `<a class="link" href="#start/${a.id}">#${a.id} ${esc(a.name || "")}</a>`).join(", ")}</p>` : ""}<div id="starter"></div>`;
    starterBox($("#starter", el), ctx, () => go(2, main, ctx));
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
      if (r.data.id != null) { desk.remember(r.data.id); st.agentId = r.data.id; ctx.refresh(); go(3, main, ctx); }
    };
    return;
  }
  if (st.step === 3) {
    const id = st.agentId, sym = esc(S.tokenSymbol || "MIRAI"), ethos = Boolean((S.v2 || {}).ethosLane);
    if (quickOn()) return quick(el, ctx, id, { skip: () => go(4, main, ctx), done: (loan) => { st.loan = { ...loan, id }; go(4, main, ctx); setTimeout(() => ctx.refresh(), 2500); } });
    el.innerHTML = `<h3>Open a line for agent #${id}</h3><p class="note" id="doorNote">Reading what your wallet holds…</p>`;
    const d = await doors().catch((e) => { console.warn("[start]", e); return null; });
    if (st.step !== 3 || !$("#doorNote", el)) return; // the owner moved on while the wallet was read
    const seat = d?.seat, stock = d?.stock, dry = " This vault has no free USDG right now; lines open here again as it is funded.";
    const list = [
      { k: "seat", on: Boolean(S.ca && (S.contracts?.seatVault2 || S.contracts?.seatVault)), dry: d?.noSeat, up: seat?.line || 0, title: `Stake your $${sym}, keep the tokens`, button: `Stake $${sym}`,
        text: seat?.line ? `This wallet holds about ${usd(seat.value)} of $${sym}. Lock some of it behind your own agent and borrow USDG without selling. It unlocks after you repay and a 7-day wait. On a default the vault keeps at least 75% of the stake.`
          : seat ? `Lock it behind your own agent and borrow USDG without selling. A ${usd(seat.min)} line takes about ${usd(seat.min * seat.cover)} of $${sym}; this wallet holds about ${usd(seat.value)}.`
          : "Lock it behind your own agent and borrow USDG without selling.",
        open: () => { location.href = `/participate?agent=${id}#back`; } },
      { k: "stock", on: Boolean(S.contracts?.stockVault3 || S.contracts?.stockVault), dry: d?.noStock, up: stock?.line || 0, title: "Lock stock tokens, keep the shares", button: "Lock stock tokens",
        text: `${stock?.line ? `This wallet holds ${esc(stock.names.join(", "))}. ` : ""}Lock Robinhood stock tokens and borrow 25 to 70% of their value. They come back when you repay and close the line. Not available to persons of the US, the UK, Canada, Switzerland or restricted countries.`,
        open: () => { location.hash = "#borrow"; } },
      { k: "ethos", on: ethos, up: 0, title: "Show your Ethos score", button: "Open it in Back",
        text: "A good enough Ethos score opens one small first line with nothing to lock.",
        open: () => { location.hash = `#back/${id}`; } },
      { k: "back", on: Boolean(S.deployed), up: 0, title: "A backer's USDG", button: "Open Back",
        text: "You or someone else stakes USDG behind the agent and earns a quarter of the fees it pays.",
        open: () => { location.hash = `#back/${id}`; } },
    ].sort((x, y) => y.on - x.on || Boolean(x.dry) - Boolean(y.dry) || y.up - x.up);
    const first = list.find((x) => x.on);
    const lead = !d ? "Your wallet's tokens can't be read right now, so every way is listed." : list[0].up ? "What fits this wallet best is listed first." : "Pick what you have. You borrow USDG and sell nothing.";
    el.innerHTML = `<h3>Open a line for agent #${id}</h3><p class="note">${lead}</p>
      <div class="choice">${list.map((x) => `<label><input type="radio" name="lane" value="${x.k}"${x === first ? " checked" : ""}${x.on ? "" : " disabled"}><span><b>${x.title}</b><small>${x.text}${x.on && x.dry ? dry : ""}</small></span><span class="pill${x.on && x.up ? " acc" : ""}">${!x.on ? "not open yet" : x.dry ? "being funded" : x.up ? `up to ${usd(x.up)}` : "open"}</span></label>`).join("")}</div>
      <p class="hint">A loan costs 1% per 30 days, paid in USDG. Keep a little USDG for that fee and a little ETH for gas.</p>
      <div class="input-row" style="flex-wrap:wrap"><button class="btn primary" type="button" id="lane"${first ? "" : " disabled"}>${first ? first.button : "Not open yet"}</button><button class="btn ghost" type="button" id="skip">Skip to connecting your AI</button></div>`;
    const picked = () => list.find((x) => x.k === $("input[name=lane]:checked", el)?.value);
    el.onchange = () => { const x = picked(); if (x) $("#lane", el).textContent = x.button; };
    $("#skip", el).onclick = () => go(4, main, ctx);
    $("#lane", el).onclick = () => picked()?.open();
    return;
  }
  const line = `Read ${location.origin}/skill.md and follow it.`;
  const loan = st.loan?.id === st.agentId ? st.loan : null;
  el.innerHTML = `${loan ? `<h3>${g.usdg(loan.amount6)} is in your wallet</h3><p class="note">Loan #${loan.loanId} is open. Repay ${g.usdg(loan.owed6)} by ${g.when(loan.due)}, or earlier for the same fee. <a class="link" href="#repay">Open Repay</a></p>` : `<h3>Agent #${st.agentId || "—"} is set</h3>`}<p class="note">Give your AI the skill so it can check agents and work with the line. It only borrows, pays or repays when you tell it to.</p>
    <div class="keybox">${esc(line)}</div><div class="input-row" style="flex-wrap:wrap"><button class="btn" type="button" id="cs">Copy for your AI</button><a class="btn primary" href="#overview">Go to Overview</a>${(S.v2 || {}).autoRepay ? `<a class="btn ghost" href="#settings/repay/${st.agentId}">Set up Repay on time</a>` : ""}</div>
    <p class="hint">Borrow for 14 or 30 days and repay after day 7: week-long loans count most toward the score. Loans on a $${esc(S.tokenSymbol || "MIRAI")} line run up to 10 days.</p>`;
  $("#cs", el).onclick = () => copy(line, "Skill line copied");
}
