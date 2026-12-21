// Go mode, shared: the v2 addresses (window.SITE.v2, "" = not live yet), contract handles through the connected
// wallet, USDG amounts, times, the agent picker, the "not live yet" panel, refusals in words, and the step runner that
// lists every step before anything is signed, checks each transaction first (eth_call) and then sends it.
// It imports neither site.js nor chain.js: the host page's core is window.MIRAI (site.js on the site's pages,
// app-core.js in the app), so the same modules run inside /go and inside the bare /app shell.
import * as ethers from "/vendor/ethers.js";
import { ABI } from "/js/go-abi.js";
import { WORDS } from "/js/go-words.js";
import { usdgUnits, usdgText } from "/js/work-msg.js";
const M = window.MIRAI;
const { S, $, esc, wallet, modal, fmt, api } = M;

export const V2 = S.v2 || {};
export const live = (k) => Boolean(V2[k]);
export const ZERO = ethers.ZeroAddress;
export const lc = (a) => String(a || "").toLowerCase();
export const same = (a, b) => Boolean(a) && lc(a) === lc(b);
export { esc, fmt, api, ethers, usdgText };

// ── amounts and times
/** "12.5" → 12500000n, or throws Error("a USDG amount is written like 12.50 …"). */
export const toUnits = (s) => usdgUnits(String(s ?? "").trim());
/** Exact USDG from 6-decimal units, grouped: 100029859999n → "100,029.859999 USDG". */
export const usdg = (units) => { const [i, f] = usdgText(BigInt(units ?? 0)).split("."); return `${BigInt(i).toLocaleString("en-US")}.${f} USDG`; };
export const usdgN = (n) => `${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDG`;
const pad = (x) => String(x).padStart(2, "0");
/** A time on the viewer's own clock, e.g. 2026-12-07 14:00. */
export const when = (t) => { if (!t) return "—"; const d = new Date(Number(t) * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export const nowS = () => Math.floor(Date.now() / 1000);
export function rel(t) {
  const s = Number(t) - nowS(), a = Math.abs(s);
  const v = a < 3600 ? `${Math.max(1, Math.round(a / 60))} min` : a < 86400 * 2 ? `${Math.round(a / 3600)} h` : `${Math.round(a / 86400)} days`;
  return s >= 0 ? `in ${v}` : `${v} ago`;
}
export const days = (sec) => Math.round((Number(sec) / 86400) * 100) / 100;

// ── contracts (reads and writes go through the connected wallet; the page's CSP allows no other RPC)
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function decimals() view returns (uint8)", "function symbol() view returns (string)", "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)", "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)"];
const REG = ["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)", "function getApproved(uint256) view returns (address)", "function isApprovedForAll(address,address) view returns (bool)", "function approve(address,uint256)", "error ERC721InsufficientApproval(address operator, uint256 tokenId)", "error ERC721NonexistentToken(uint256 tokenId)", "error ERC721IncorrectOwner(address sender, uint256 tokenId, address owner)"];
const LENS = ["function quoteFee(uint256 agentId, uint256 amount, uint256 term) view returns (uint256 fee, uint256 premium)"];
let poolAbi = null;
const poolAbiP = () => (poolAbi ||= fetch("/abi/MiraiPool.json").then((r) => r.json()));
let errIface = null;
async function errors() {
  if (errIface) return errIface;
  const seen = new Set(), frags = [];
  const add = (list) => { for (const f of list) { try { const e = ethers.Fragment.from(f); if (e.type === "error") { const sig = e.format("sighash"); if (!seen.has(sig)) { seen.add(sig); frags.push(e); } } } catch {} } };
  add(await poolAbiP()); add(ERC20); add(REG); Object.values(ABI).forEach(add);
  for (const n of ["TreasurySponsor", "InviteBond", "StockVault", ...(S.contracts?.seatVault2 ? ["SeatVault2"] : []), ...(S.contracts?.stockVault3 ? ["StockVault3"] : [])]) { try { add(await (await fetch(`/abi/${n}.json`)).json()); } catch {} }
  return (errIface = new ethers.Interface(frags));
}
errors().catch(() => {});

let rp = null, rpFor = null;
export function reader() {
  if (!wallet.provider) throw new Error("Connect a wallet first");
  if (rpFor !== wallet.provider) { rp = new ethers.BrowserProvider(wallet.provider, Number(S.chainId)); rpFor = wallet.provider; }
  return rp;
}
/** The connected wallet's signer (asks to connect when needed). */
export async function connect() { await wallet.connect(); return new ethers.BrowserProvider(wallet.provider, Number(S.chainId)).getSigner(); }
const runner = async (write) => (write ? connect() : reader());
export async function v2(key, write = false) { if (!V2[key]) throw new Error("not live"); return new ethers.Contract(V2[key], ABI[key], await runner(write)); }
export async function pool(write = false) { return new ethers.Contract(S.contracts.pool, await poolAbiP(), await runner(write)); }
const DRAW = ["function draw(uint256 agentId, uint256 amount, uint32 term, address to, uint256 maxFee) returns (uint256 loanId)"];
/** The vaults whose lines lend only through draw(): they check the collateral's price at every loan. */
export const lineVaults = () => [S.contracts.seatVault2, S.contracts.stockVault3].filter(Boolean);
/** Where a loan on this agent's line is taken: { c, fn, args(…) the same for both, available, why }. */
export async function loanOn(id) {
  if (lineVaults().length) {
    const d = await api(`/api/draw?agent=${id}`);
    if (d.kind !== "pool") {
      if (!lineVaults().some((v) => same(v, d.to))) throw new Error("The server named an unknown vault. Nothing was sent.");
      return { kind: d.kind, fn: "draw", c: new ethers.Contract(d.to, DRAW, await connect()), available: BigInt(d.available), why: d.why };
    }
  }
  return { kind: "pool", fn: "borrow", c: await pool(true), available: null, why: "" };
}
/** A line under a tool that borrows on the pool itself (line keys, leases), when this agent's line lends only through its vault. */
export async function vaultNote(id, what) {
  if (!lineVaults().length) return "";
  const d = await api(`/api/draw?agent=${id}`).catch(() => null);
  return d && d.kind !== "pool" ? `<p class="go-why">Agent #${id}'s line lends only through its ${d.kind === "seat" ? "$MIRAI" : "stock"} vault, which checks the price at every loan. ${what} cannot borrow on it; its owner, or a wallet the owner made its operator, can.</p>` : "";
}
/** The steps' version of "borrow": sends it through the line's own contract and finds the loan's id. */
async function sendLoan(cx, c, fn, id, amount, term, to) {
  const [f, pr] = await (await lens()).quoteFee(id, amount, term);
  const rc = await cx.tx(c, fn, [id, amount, term, to, ((f + pr) * 101n) / 100n + 1n]);
  const ev = (await pool()).interface;
  for (const lg of rc.logs) { try { const e = ev.parseLog(lg); if (e?.name === "Borrowed") { cx.data.loanId = Number(e.args.loanId); cx.data.owed = amount + f + pr; } } catch {} }
  cx.say(cx.data.loanId != null ? `Loan #${cx.data.loanId} is open.` : "Borrowed.");
}
export async function takeLoan(cx, id, amount, term, to) {
  const at = await loanOn(id);
  if (at.available != null && at.available < amount) throw new Error(at.available > 0n ? `At most ${usdg(at.available)} can be drawn on this line right now.` : at.why || "This line lends nothing right now.");
  await sendLoan(cx, at.c, at.fn, id, amount, term, to);
}
/** The same on a line opened a moment ago in the same window: the vault is known ("" = the pool itself lends on it), and
 *  the wallet's own node may still be a block behind, so ask it for a few seconds before sending. */
export async function firstLoan(cx, vault, id, amount, term, to) {
  const v = vault ? new ethers.Contract(vault, [...DRAW, "function drawable(uint256 agentId) view returns (uint256 available, uint8 why, uint256 price)"], await connect()) : await pool(true);
  const left = vault ? () => v.drawable(id).then((r) => BigInt(r.available)) : () => v.lines(id).then((l) => (l.active ? BigInt(l.delegatedIn) - BigInt(l.principalOut) : 0n));
  cx.say("Reading the new line…");
  for (let i = 0; i < 12; i++) {
    if ((await left().catch(() => 0n)) >= amount) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await sendLoan(cx, v, vault ? "draw" : "borrow", id, amount, term, to);
}
/** The extra step the vaults need once per agent: they borrow for the agent, so its owner names them its operator. */
export function operatorStep(id, vault) {
  return {
    title: "Let the vault open loans for this agent",
    body: "The vault checks the price of what you lock at every loan, so loans on this line go through it. It can only lend on this line, to the address you give when you borrow.",
    skip: async () => ((await (await pool()).isAuthorized(id, vault)) ? "Already allowed." : false),
    run: async (c) => c.tx(await pool(true), "setOperator", [id, vault, true]),
  };
}
export async function registry(write = false) { return new ethers.Contract(S.contracts.registry, REG, await runner(write)); }
export async function token(addr, write = false) { return new ethers.Contract(addr, ERC20, await runner(write)); }
export async function usdgToken(write = false) { return token(S.contracts.usdg, write); }
export async function lens() { return new ethers.Contract(S.contracts.lens, LENS, reader()); }
export const me = () => lc(wallet.address);

// ── refusals in words
function revertData(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.info?.error?.data?.data, e?.error?.data?.data]) if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d)) return d;
  const m = /data="(0x[0-9a-f]+)"/i.exec(e?.message || "");
  return m ? m[1] : "";
}
export async function why(e) {
  if (e?.code === "ACTION_REJECTED" || e?.code === 4001 || /user rejected|denied|cancel/i.test(e?.shortMessage || e?.message || "")) return { cancelled: true, text: "Cancelled in the wallet. Nothing was sent." };
  let name = e?.revert?.name, args = e?.revert?.args || [];
  if (!name) { const d = revertData(e); if (d) { try { const p = (await errors()).parseError(d); if (p) { name = p.name; args = p.args; } } catch {} } }
  if (name && WORDS[name]) { try { return { text: WORDS[name](args), name }; } catch {} }
  if (name) return { text: `The contract refused it (${name}).`, name };
  // the wallet's own RPC did not answer (an ISP blocking the chain's RPC, a dead endpoint): say how to fix it
  const raw = `${e?.shortMessage || ""} ${e?.message || ""} ${e?.info?.error?.message || ""}`;
  if (!/revert/i.test(raw) && /could not coalesce|internal json-rpc|failed to fetch|network error|networkerror|request timed out|timeout|missing response|bad gateway|rpc endpoint|ERR_NAME|ENOTFOUND|-32603|-32002/i.test(raw))
    return { text: `Your wallet could not reach ${S.chainName}. In the wallet, edit the ${S.chainName} network and set its RPC URL to ${S.walletRpc || "https://robinhood-rpc.publicnode.com"}, then try again. Nothing was sent.` };
  const r = String(e?.shortMessage || e?.reason || e?.message || "It failed").replace(/^execution reverted:?\s*/i, "");
  return { text: r.length > 220 ? r.slice(0, 220) + "…" : r };
}

// ── the agent picker shared by the v2 tabs
/** `other`: also offer any agent id (for a declared agent wallet or a key holder, who don't own the agent). */
export function picker(ctx, { filter = () => true, label = "Agent", other = false } = {}) {
  const list = ctx.agents.filter(filter);
  const extra = ctx.agent && !list.some((a) => a.id === ctx.agent) && other ? `<option value="${ctx.agent}" selected>#${ctx.agent} · not owned by this wallet</option>` : "";
  if (!list.length && !extra && !other) return `<div class="empty"><b>No agent here yet</b>Agents your wallet owns show here. Create one on <a class="link" href="/start">Start</a>.</div>`;
  const sel = list.length || extra ? `<select class="input" id="goPick">${list.map((a) => `<option value="${a.id}" ${a.id === ctx.agent ? "selected" : ""}>#${a.id} · ${esc(a.name || "agent-" + a.id)}</option>`).join("")}${extra}</select>` : `<span class="note">No agent in this wallet.</span>`;
  const more = other ? `<span class="go-other"><label class="sr" for="goOther">Another agent id</label><input class="input mono" id="goOther" inputmode="numeric" placeholder="another agent id" style="height:38px;width:150px"><button class="btn sm ghost" type="button" id="goOtherGo">Open</button></span>` : "";
  return `<div class="go-pick"><label for="goPick">${esc(label)}</label>${sel}${more}</div>`;
}
export function bindPicker(root, ctx, tab) {
  const s = $("#goPick", root); if (s) s.onchange = () => ctx.go(tab, Number(s.value));
  const o = $("#goOtherGo", root); if (o) o.onclick = () => { const v = $("#goOther", root).value.trim(); if (/^\d{1,9}$/.test(v)) ctx.go(tab, Number(v)); };
}

/** The honest panel for a feature whose contract has no address on this chain yet. */
export function notLive(name, what, extra = "") {
  return `<div class="go-off notch"><span class="pill">not live yet</span><h3>${esc(name)}</h3><p>${what}</p>${extra}<p class="hint">It opens once its contract is deployed on ${esc(S.chainName || "Robinhood Chain")} and the address is published on the <a class="link" href="/protocol#addresses">Protocol</a> page. Until then nothing here reads or sends anything, and no figure is shown.</p></div>`;
}
export const needWallet = (what) => `<div class="empty"><b>Connect a wallet</b>${esc(what)}</div>`;

// ── the step runner
/**
 * Shows every step first, then runs them in order when the owner presses Start.
 * step: { title, body, run(ctx) → any, skip?(ctx) → string|false }. ctx.tx(contract, fn, args) checks with eth_call,
 * asks the wallet, waits for the block and returns the receipt; ctx.say(text) updates the step's line; ctx.data
 * carries values between steps. Resolves { ok, data } once the modal closes.
 */
export function steps({ title, intro = "", list, after = "" }) {
  return new Promise((resolve) => {
    const m = modal(`<h3>${esc(title)}</h3>${intro ? `<p class="note">${intro}</p>` : ""}
      <ol class="go-steps">${list.map((s, i) => `<li data-i="${i}"><span class="go-n">${i + 1}</span><div><b>${esc(s.title)}</b>${s.body ? `<p>${s.body}</p>` : ""}<p class="go-say" aria-live="polite"></p></div><span class="pill" data-st>waiting</span></li>`).join("")}</ol>
      <p class="hint">Each transaction is checked against the chain first and then shown in your wallet. Nothing moves until you confirm it there.${after ? " " + after : ""}</p>
      <div class="input-row"><button class="btn primary" type="button" data-go>Start: ${list.length} step${list.length === 1 ? "" : "s"}</button><button class="btn ghost" type="button" data-close>Cancel</button></div>`);
    m.querySelector(".modal-box").classList.add("go-modal");
    const data = {};
    let running = false, finished = false;
    const close = () => { m.remove(); resolve({ ok: finished, data }); };
    const li = (i) => m.querySelector(`li[data-i="${i}"]`);
    const set = (i, st, cls = "") => { const p = li(i).querySelector("[data-st]"); p.textContent = st; p.className = "pill " + cls; };
    const say = (i, t) => { li(i).querySelector(".go-say").textContent = t; };
    // Escape closes only while nothing runs, and always through close() so the caller hears about it
    m.addEventListener("keydown", (e) => { if (e.key !== "Escape") return; e.stopImmediatePropagation(); if (!running) close(); }, true);
    m.addEventListener("click", async (e) => {
      if (e.target.closest("[data-close]") || (e.target === m && !running)) return close();
      if (!e.target.closest("[data-go]") || running) return;
      if (finished) return close();
      running = true;
      const go = m.querySelector("[data-go]"), cancel = m.querySelector("[data-close]");
      go.disabled = true; cancel.disabled = true;
      let i = 0;
      try {
        for (; i < list.length; i++) {
          const s = list[i], k = i;
          li(k).classList.add("on");
          const ctx = {
            data, say: (t) => say(k, t),
            tx: async (c, fn, args = [], over = {}) => {
              set(k, "checking"); say(k, "Checking it against the chain…");
              try { await c[fn].staticCall(...args, over); } catch (err) { throw Object.assign(err, { stage: "check" }); }
              set(k, "confirm", "acc"); say(k, "Confirm it in your wallet.");
              const t = await c[fn](...args, over);
              set(k, "sent"); say(k, "Sent. Waiting for the block…");
              const rc = await t.wait();
              if (!rc || rc.status !== 1) throw new Error("The transaction failed on chain.");
              data.receipts = [...(data.receipts || []), rc];
              return rc;
            },
          };
          const skip = s.skip ? await s.skip(ctx) : false;
          if (skip) { set(k, "not needed"); say(k, skip); li(k).classList.replace("on", "done"); continue; }
          set(k, "working", "acc");
          await s.run(ctx);
          set(k, "done", "up"); if (/^(|Checking it against the chain…|Confirm it in your wallet\.|Sent\. Waiting for the block…)$/.test(li(k).querySelector(".go-say").textContent)) say(k, "Done.");
          li(k).classList.replace("on", "done");
        }
        finished = true;
        go.textContent = "Done"; go.disabled = false;
        cancel.hidden = true;
      } catch (err) {
        const w = await why(err);
        set(i, w.cancelled ? "cancelled" : "refused", "down");
        say(i, w.text);
        li(i).classList.add("bad");
        for (let j = i + 1; j < list.length; j++) set(j, "not sent");
        go.textContent = "Close"; go.disabled = false; finished = true; data.failed = true; data.error = w.text;
        cancel.hidden = true;
      } finally { running = false; }
    });
  });
}
/** A plain-words line under a form, for a refusal found before any signature. */
export function refuse(el, text) { if (el) { el.textContent = text; el.hidden = !text; } return false; }

// ── reads Go mode makes often
export async function allowance(tokenAddr, spender) { return (await token(tokenAddr)).allowance(wallet.address, spender); }
/** An approve step for exactly `amount` (skipped when the allowance already covers it). */
export function approveStep(tokenAddr, spender, amount, { title, body } = {}) {
  return {
    title: title || "Approve USDG",
    body: body || `Lets the contract take at most ${usdg(amount)} from your wallet, for the next step only.`,
    skip: async () => ((await allowance(tokenAddr, spender)) >= amount ? "Your approval already covers it." : false),
    run: async (ctx) => ctx.tx(await token(tokenAddr, true), "approve", [spender, amount]),
  };
}
/** The open loans of an agent from the pool indexer, ids rising (what IncomeRouter and the Desk need). */
export async function openLoans(agentId) {
  const r = await api(`/api/agent-record?agent=${agentId}`).catch(() => null);
  return (r?.loans || []).filter((l) => l.status === "open").sort((a, b) => a.id - b.id);
}
/** Due of a pool loan: principal + fee + premium, read from the pool. */
export async function dueOf(loanId) { const l = await (await pool()).loans(loanId); return { loan: l, due: BigInt(l.principal) + BigInt(l.fee) + BigInt(l.premium) }; }

/** The EIP-712 consent the pool takes from an agent's owner, for one backer (sponsorId). */
export async function signConsent(agentId, sponsorId) {
  const s = await connect();
  const owner = await s.getAddress();
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const blk = await reader().getBlock("latest");
  const c = { agentId: BigInt(agentId), sponsorId: BigInt(sponsorId), owner, maxPremiumBps: 0n, nonce, deadline: BigInt((blk?.timestamp || nowS()) + 3600) };
  const domain = { name: "MiraiPool", version: "1", chainId: Number(S.chainId), verifyingContract: S.contracts.pool };
  const types = { Consent: [{ name: "agentId", type: "uint256" }, { name: "sponsorId", type: "uint256" }, { name: "owner", type: "address" }, { name: "maxPremiumBps", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
  const sig = await s.signTypedData(domain, types, c);
  return { c, sig };
}
/** An agent's picture (server/names.mjs: its owner's pick, else the MIRAI cat its id chooses; the URL always answers
 *  with an image). M.picV[id] busts the cache right after a change. Without an agent id: a two-tone letter tile. */
export function avatar(id, name, size = 34) {
  const n = Number(id);
  if (id !== "" && id != null && Number.isSafeInteger(n) && n >= 0) {
    const v = (M.picV || {})[n];
    return `<img class="av av-img" src="/api/agent-picture/${n}${v ? `?v=${v}` : ""}" alt="" width="${size}" height="${size}" loading="lazy" decoding="async" data-agent-img="${n}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;flex:none;background:#151517">`;
  }
  const h = (Number(id) * 137.508) % 360;
  const ch = (name || "#").replace(/[^A-Za-z0-9]/g, "").charAt(0).toUpperCase() || "#";
  return `<span class="av" style="width:${size}px;height:${size}px;background:linear-gradient(135deg,hsl(${h} 70% 68%),hsl(${(h + 40) % 360} 62% 52%))">${esc(ch)}</span>`;
}
export const addrOk = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || "").trim());
export const shortA = (a) => fmt.short(a);
