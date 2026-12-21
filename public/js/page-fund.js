// The team's page to add its own USDG to the vaults behind agents' lines (/fund.html, not linked from anywhere). One
// button runs it all: swap ETH for the USDG that is missing, then approve and fund each vault. A stranger's wallet is
// refused, because fund() is a gift from the sender: that money can only go back to MIRAI's payout wallet.
import { M, api } from "/js/site.js";
import * as g from "/js/go-v2.js";
const { $, $$, esc, S, wallet, toast } = M;
const E = g.ethers, box = $("#fund");
const VIEW = ["function payout() view returns (address)", "function team() view returns (address)", "function sponsorId() view returns (uint256)", "function fund(uint256 assets)"];
const ENGINE = ["function distribute() returns (uint256,uint256,uint256)", "function unsplit() view returns (uint256)"];
const BUYER = ["function buy(uint256 amountIn, uint256 minOut) returns (uint256)", "function maxBuyNow() view returns (uint256)"];
const SEND = ["function transfer(address to, uint256 amount) returns (bool)"];
const DOLLAR = 1_000_000n;
const FREE = ["function free(uint256 sponsorId) view returns (uint256)"];
const GAS = E.parseEther("0.0004"); // kept back for the transactions
const SYM = "$" + (S.tokenSymbol || "MIRAI");
const VAULTS = [
  { k: "ethos", at: S.v2?.ethosLane, name: "Ethos lane", what: "10 USDG first lines, nothing locked" },
  { k: "seat", at: S.contracts?.seatVault2, name: `${SYM} vault`, what: `lines backed by staked ${SYM}` },
  { k: "stock", at: S.contracts?.stockVault3, name: "Stock vault", what: "lines backed by stock tokens" },
  { k: "engine", at: S.v2?.buyAndBack && S.v2?.revenueRouter, engine: true, name: "Fee engine", what: `split three ways; part of it buys and burns ${SYM}` },
].filter((v) => v.at);
const ask = new URLSearchParams(location.search), want = Object.fromEntries(VAULTS.map((v) => [v.k, /^\d{1,6}(\.\d{1,6})?$/.test(ask.get(v.k) || "") ? ask.get(v.k) : "0"])); // /fund.html?engine=4 fills one field
const six = (s) => { try { return String(s).trim() === "" ? 0n : g.toUnits(s); } catch { return null; } };
const eth = (v, d = 4) => `${Number(E.formatEther(v)).toFixed(d)} ETH`;
const see = (a, abi = VIEW) => new E.Contract(a, abi, g.reader());

async function look() {
  const p = g.reader(), usdg = await g.usdgToken();
  const [ethBal, usd, team, ...rest] = await Promise.all([
    p.getBalance(wallet.address), usdg.balanceOf(wallet.address),
    S.contracts.feeSplitter ? see(S.contracts.feeSplitter).team().catch(() => "") : "",
    ...VAULTS.map(async (v) => { if (v.engine) { const [w, max] = await Promise.all([see(v.at, ENGINE).unsplit(), see(S.v2.buyAndBack, BUYER).maxBuyNow()]); return { ...v, free: BigInt(w), max: BigInt(max) }; } const c = see(v.at), [pay, id] = await Promise.all([c.payout(), c.sponsorId()]); return { ...v, pay, free: BigInt(await see(S.contracts.pool, FREE).free(id)) }; }),
  ]);
  return { eth: BigInt(ethBal), usdg: BigInt(usd), ours: [team, ...rest.map((v) => v.pay || "")].some((a) => a && g.same(a, wallet.address)), vaults: rest };
}

// how much ETH buys `need` USDG now, with 1% to spare, and the quote for exactly that
async function quoteFor(need) {
  const ask = (wei) => api(`/api/swap/quote?${new URLSearchParams({ from: "ETH", amount: wei.toString(), address: wallet.address, slippage: "0.005" })}`);
  const probe = E.parseEther("0.01"), a = await ask(probe);
  if (!(BigInt(a.toAmountMin || 0) > 0n)) throw new Error("No swap price right now. Try again in a minute.");
  const wei = (((probe * need) / BigInt(a.toAmountMin)) * 101n) / 100n + 1n;
  const q = await ask(wei), t = q.transactionRequest || {};
  if (BigInt(q.toAmountMin || 0) < need) throw new Error("The price moved. Try again.");
  if (Number(t.chainId) !== Number(S.chainId) || BigInt(t.value || 0) !== wei || !g.addrOk(t.to)) throw new Error("The swap quote does not match what was asked. Nothing was sent.");
  return { wei, q, t };
}

const swapStep = (sw, total) => ({
  title: `Swap ${eth(sw.wei)} for at least ${g.usdg(sw.q.toAmountMin)}`,
  body: `Through ${esc(sw.q.via || "LI.FI")}. Below that the swap reverts and only the gas is spent.`,
  run: async (c) => {
    const s = await g.connect(), t = { to: sw.t.to, data: sw.t.data, value: sw.wei };
    c.say("Checking it against the chain…"); await s.call(t);
    c.say("Confirm it in your wallet.");
    const rc = await (await s.sendTransaction({ ...t, ...(sw.t.gasLimit ? { gasLimit: BigInt(sw.t.gasLimit) } : {}) })).wait();
    if (!rc || rc.status !== 1) throw new Error("The swap failed on chain.");
    const u = await g.usdgToken(); let have = 0n;
    for (let i = 0; i < 12 && have < total; i++) { have = BigInt(await u.balanceOf(wallet.address)); if (have < total) await new Promise((x) => setTimeout(x, 1000)); }
    if (have < total) throw new Error(`The wallet holds ${g.usdg(have)}, less than the ${g.usdg(total)} asked for. Close this and fund with what it holds.`);
    c.say(`Done: the wallet holds ${g.usdg(have)}.`);
  },
});
// The contract refuses a buy while the price runs ahead of its half-hour average. So this step waits: it asks the chain
// every few seconds whether the buy would pass, and brings up the wallet only when it would. Nothing is sent before that.
const heldBy = (e) => { const d = [e?.data, e?.info?.error?.data, e?.error?.data].find((x) => typeof x === "string") || ""; if (!d.startsWith("0x8b063d73")) return null; const [need, got] = E.AbiCoder.defaultAbiCoder().decode(["uint256", "uint256"], "0x" + d.slice(10)); return got > 0n ? Number(((need - got) * 1000n) / got) / 10 : 0; }; // V4TooLittleReceived(least, got)
const buyStep = {
  title: `Buy ${SYM} and burn it`, body: "At most what one buy may spend now. The contract refuses a price more than 2% above the pool's 30-minute average, on top of the pool's own 3% fee.",
  skip: async () => ((await see(S.v2.buyAndBack, BUYER).maxBuyNow()) < DOLLAR ? "Nothing to buy with yet: a buy needs 1 USDG in the buyer and an hour since the last one." : false),
  run: async (c) => {
    const at = S.v2.buyAndBack, eye = see(at, BUYER), title = document.title, end = Date.now() + 3 * 3600_000; let misses = 0;
    try {
      for (;;) {
        try {
          const max = await eye.maxBuyNow();
          if (max < DOLLAR) throw Object.assign(new Error("Somebody else just started this buy, so there is nothing left to buy with for the next hour."), { stop: true });
          await eye.buy.staticCall(max, 0n, { from: wallet.address });
          document.title = "Confirm in your wallet"; return await c.tx(new E.Contract(at, BUYER, await g.connect()), "buy", [max, 0n]);
        } catch (e) {
          const off = heldBy(e);
          if (off == null && (e.stop || e.stage === "check" || e.code === "ACTION_REJECTED" || e.code === "CALL_EXCEPTION" || ++misses > 5)) throw e;
          if (off != null) { misses = 0; c.say(`Waiting for the price: it is about ${off.toFixed(1)}% too high for this contract. Keep this page open. Your wallet asks as soon as it fits, and until then nothing is sent.`); }
        }
        document.title = "Waiting for the price"; if (Date.now() > end) throw new Error("The price stayed too high for three hours. Nothing was spent: the USDG stays in the buyer.");
        await new Promise((r) => setTimeout(r, 8000));
      }
    } finally { document.title = title; }
  },
};
// the fee engine: send the USDG, split it, and let its buyer spend what one buy may spend now
const engineSteps = (v) => [
  { title: `Send ${g.usdg(v.amt)} to the fee engine`, body: "It cannot be taken back: the contract only pays its three parts.", run: async (c) => c.tx(new E.Contract(S.contracts.usdg, SEND, await g.connect()), "transfer", [v.at, v.amt]) },
  { title: "Split it", body: "One part is staked by the treasury, one goes to the buyer, one to the pool's reserve.", skip: async () => ((await see(v.at, ENGINE).unsplit()) < DOLLAR ? "Already split." : false), run: async (c) => c.tx(new E.Contract(v.at, ENGINE, await g.connect()), "distribute", [], { gasLimit: 1_500_000n }) },
  buyStep,
];
const fundSteps = (v) => v.engine ? engineSteps(v) : [
  { title: `Approve ${g.usdg(v.amt)} for the ${v.name}`, body: "Exactly this amount, for this vault only.", skip: async () => ((await g.allowance(S.contracts.usdg, v.at)) >= v.amt ? "Your approval already covers it." : false), run: async (c) => c.tx(await g.usdgToken(true), "approve", [v.at, v.amt]) },
  { title: `Put ${g.usdg(v.amt)} in the ${v.name}`, body: "It backs lines right away.", run: async (c) => c.tx(new E.Contract(v.at, VIEW, await g.connect()), "fund", [v.amt]) },
];

let busy = false; // the window with the steps is open: a wallet event must not redraw the page under it
async function paint() {
  if (busy || !wallet.connected) return;
  box.innerHTML = `<p class="note">Reading the wallet and the vaults…</p>`;
  let d;
  try { d = await look(); } catch (e) {
    console.warn("[fund]", e);
    box.innerHTML = `<p class="go-why">The chain can't be read right now.</p><div class="input-row"><button class="btn" type="button" id="again">Try again</button></div>`;
    $("#again").onclick = paint; return;
  }
  if (!d.ours) {
    box.innerHTML = `<h3>This page is for the MIRAI team</h3><p class="note">Wallet ${g.shortA(wallet.address)} is not one of the team's wallets, so nothing can be sent from here. To put USDG to work and earn fees, use Lend.</p><div class="input-row"><a class="btn primary" href="/app#lend">Open Lend</a></div>`;
    return;
  }
  box.innerHTML = `<dl class="kv"><dt>Wallet</dt><dd class="mono">${g.shortA(wallet.address)}</dd><dt>It holds</dt><dd>${g.usdg(d.usdg)} and ${eth(d.eth)}</dd></dl>
    <div class="go-form" style="margin-top:14px">${d.vaults.map((v) => `<div class="field wide"><label for="f_${v.k}">${esc(v.name)}: ${esc(v.what)}. ${v.engine ? `Waiting there ${g.usdg(v.free)}` : `Free now ${g.usdg(v.free)}`}</label><input class="input mono" id="f_${v.k}" inputmode="decimal" value="${esc(want[v.k])}"></div>`).join("")}</div>
    <p class="note" id="sum" style="margin-top:12px"></p><p class="go-why" id="fWhy" hidden></p>
    <div class="input-row"><button class="btn primary" type="button" id="run">Fund</button>${d.vaults.some((v) => v.max >= DOLLAR) ? `<button class="btn" type="button" id="buy">Buy ${esc(SYM)} with the ${g.usdg(d.vaults.find((v) => v.engine).max)} waiting</button>` : ""}</div>`;
  const plan = () => {
    const list = d.vaults.map((v) => ({ ...v, amt: six($(`#f_${v.k}`).value) })), bad = list.find((v) => v.amt == null);
    const total = bad ? 0n : list.reduce((s, v) => s + v.amt, 0n), miss = total > d.usdg ? total - d.usdg : 0n;
    $("#sum").textContent = bad ? `Give the ${bad.name} an amount like 50, or 0.` : total === 0n ? "Nothing to send yet." : miss ? `${g.usdg(total)} in all. The wallet is short of ${g.usdg(miss)}, so the first step swaps some ETH for it.` : `${g.usdg(total)} in all, from the USDG in this wallet.`;
    $("#run").disabled = Boolean(bad) || total === 0n; $("#run").textContent = total ? `Fund ${g.usdg(total)}` : "Fund";
    return { list: list.filter((v) => v.amt), total, miss };
  };
  $$("input", box).forEach((i) => { i.oninput = () => { want[i.id.slice(2)] = i.value; plan(); }; });
  plan();
  if ($("#buy")) $("#buy").onclick = async () => { busy = true; await g.steps({ title: `Buy ${SYM} and burn it`, intro: "The USDG is already in the buyer.", list: [buyStep] }); busy = false; paint(); };
  $("#run").onclick = async () => {
    const { list, total, miss } = plan(); if (!total) return;
    g.refuse($("#fWhy"), "");
    let sw = null;
    if (miss) {
      $("#run").disabled = true; $("#run").textContent = "Asking for a price…";
      try { sw = await quoteFor(miss); } catch (e) { plan(); g.refuse($("#fWhy"), e.message); return; }
      plan();
      if (sw.wei + GAS > d.eth) { g.refuse($("#fWhy"), `That takes ${eth(sw.wei)}, more than this wallet holds with a little left for gas.`); return; }
    }
    busy = true;
    const r = await g.steps({
      title: `Fund ${g.usdg(total)}`, intro: "Your wallet asks for each step. Keep this window open until the last one is done.",
      list: [...(sw ? [swapStep(sw, total)] : []), ...list.flatMap(fundSteps)],
    });
    busy = false;
    if (r.ok && !r.data.failed) { toast("The vaults are funded"); for (const v of list) want[v.k] = "0"; }
    paint();
  };
}
$("#connect").onclick = () => wallet.connect().catch(() => {});
document.addEventListener("mirai:wallet", () => { if (wallet.connected) paint(); else if (!busy) location.reload(); });
if (wallet.connected) paint();
