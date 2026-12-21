// Browser side of every transaction. Uses the connected EIP-6963 wallet through ethers; ABIs come from /abi/*.json.
// Each action simulates first (staticCall) so a revert shows its reason before the wallet pops up.
import * as ethers from "/vendor/ethers.js";
import { M, toast, wallet } from "/js/site.js";
const S = M.S;
const C = S.contracts || {};
const REG = ["function register(string agentURI) returns (uint256)", "function ownerOf(uint256) view returns (address)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"];
const abis = {};
async function abi(name) { if (!abis[name]) abis[name] = await (await fetch(`/abi/${name}.json`)).json(); return abis[name]; }
export const live = () => Boolean(S.deployed && C.pool);
export const usd6 = (n) => ethers.parseUnits(String(n || 0), 6);
export const fromUsd6 = (v) => Number(ethers.formatUnits(v || 0n, 6));

let provider = null, signer = null;
export async function connect() {
  await wallet.connect();
  provider = new ethers.BrowserProvider(wallet.provider, Number(S.chainId));
  signer = await provider.getSigner();
  return signer;
}
export async function read(addr, abiOrName) { const a = typeof abiOrName === "string" ? await abi(abiOrName) : abiOrName; return new ethers.Contract(addr, a, provider || (await connect(), provider)); }
async function write(addr, abiOrName) { await connect(); const a = typeof abiOrName === "string" ? await abi(abiOrName) : abiOrName; return new ethers.Contract(addr, a, signer); }

function reason(e) {
  const m = e?.shortMessage || e?.reason || e?.info?.error?.message || e?.message || "Transaction failed";
  if (e?.code === "ACTION_REJECTED" || /user rejected|denied/i.test(m)) return "Cancelled in the wallet";
  return m.replace(/^execution reverted:?\s*/i, "").slice(0, 160);
}
async function send(label, c, fn, args) {
  try {
    await c[fn].staticCall(...args);
  } catch (e) { const r = reason(e); toast(`${label}: ${r}`); throw new Error(r); }
  toast(`${label}: confirm in your wallet`);
  try {
    const tx = await c[fn](...args);
    toast(`${label}: sent, waiting for the block…`);
    const rc = await tx.wait();
    toast(`${label}: done`);
    return rc;
  } catch (e) { const r = reason(e); toast(`${label}: ${r}`); throw new Error(r); }
}
async function ensureAllowance(token, spender, amount, label = "Approve") {
  const t = await write(token, ERC20);
  const me = await signer.getAddress();
  const cur = await t.allowance(me, spender);
  if (cur >= amount) return;
  await send(label, t, "approve", [spender, amount]);
}
export async function balances(addr) {
  const out = { usdg: 0n, eth: 0n };
  try { await connect(); out.eth = await provider.getBalance(addr); if (C.usdg) out.usdg = await (await read(C.usdg, ERC20)).balanceOf(addr); } catch {}
  return out;
}

// ── identity ──
export async function registerAgent({ name, description, wallet: agentWallet }) {
  await connect();
  const me = await signer.getAddress();
  const file = { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name, description: description || "", image: "", services: [], x402Support: false, ...(agentWallet ? { wallet: agentWallet } : {}) };
  const uri = "data:application/json;base64," + btoa(unescape(encodeURIComponent(JSON.stringify(file))));
  const reg = await write(C.registry, REG);
  const rc = await send("Create agent", reg, "register", [uri]);
  const iface = new ethers.Interface(REG);
  for (const l of rc.logs) { try { const ev = iface.parseLog(l); if (ev?.name === "Transfer" && ev.args.from === ethers.ZeroAddress && ev.args.to.toLowerCase() === me.toLowerCase()) return Number(ev.args.tokenId); } catch {} }
  throw new Error("Agent created, but its id wasn't found in the receipt");
}

// ── consent (EIP-712, signed by the agent's owner) ──
export async function signConsent(agentId, sponsorId, maxPremiumBps = 0) {
  await connect();
  const owner = await signer.getAddress();
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 86400);
  const c = { agentId: BigInt(agentId), sponsorId: BigInt(sponsorId), owner, maxPremiumBps: BigInt(maxPremiumBps), nonce, deadline };
  const domain = { name: "MiraiPool", version: "1", chainId: Number(S.chainId), verifyingContract: C.pool };
  const types = { Consent: [{ name: "agentId", type: "uint256" }, { name: "sponsorId", type: "uint256" }, { name: "owner", type: "address" }, { name: "maxPremiumBps", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
  toast("Sign the consent in your wallet (no transaction)");
  const sig = await signer.signTypedData(domain, types, c);
  return { c, sig };
}

// ── bond + treasury first line ──
export async function bondInfo(agentId) {
  const b = await read(C.inviteBond, "InviteBond");
  const [has, bond] = await Promise.all([b.hasBond(agentId), b.bondOf(agentId)]);
  return { has, bond };
}
export async function postBond(agentId) {
  const b = await write(C.inviteBond, "InviteBond");
  const amt = await b.bondAmount();
  await ensureAllowance(C.usdg, C.inviteBond, amt, "Approve the 5 USDG bond");
  return send("Post bond", b, "postBond", [agentId]);
}
export async function withdrawBond(agentId) { return send("Withdraw bond", await write(C.inviteBond, "InviteBond"), "withdrawBond", [agentId]); }
export async function leave(agentId) { return send("Leave the line", await write(C.pool, "MiraiPool"), "leave", [agentId]); }
export async function firstLine(agentId) {
  await connect();
  const owner = await signer.getAddress();
  const expiry = Math.floor(Date.now() / 1000) + 600;
  const msg = `MIRAI invite\nagent: ${agentId}\nowner: ${owner.toLowerCase()}\nexpiry: ${expiry}`;
  toast("Sign to prove you own the agent (no transaction)");
  const proof = await signer.signMessage(msg);
  const r = await fetch("/api/invite", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: Number(agentId), owner, expiry, proof }) });
  const j = await r.json();
  if (!r.ok) { toast(j.error || "Invite refused"); throw new Error(j.error || "invite"); }
  const tr = await write(C.treasury, "TreasurySponsor");
  const sponsorId = await tr.sponsorId();
  const { c, sig } = await signConsent(agentId, sponsorId, 0);
  return send("Open the $5 line", tr, "firstLine", [agentId, j.expiry, j.invite, c, sig]);
}

// ── lenders ──
export async function deposit(amount) {
  const p = await write(C.pool, "MiraiPool");
  const a = usd6(amount);
  await ensureAllowance(C.usdg, C.pool, a, "Approve USDG");
  const me = await signer.getAddress();
  const shares = await p.convertToShares(a);
  return send("Deposit", p, "deposit", [a, me, (shares * 99n) / 100n]);
}
export async function withdraw(amount) {
  const p = await write(C.pool, "MiraiPool");
  const me = await signer.getAddress();
  const shares = await p.convertToShares(usd6(amount));
  const have = await p.sharesOf(me);
  const s = shares > have ? have : shares;
  return send("Withdraw", p, "withdraw", [s, me, 0n]);
}
export async function position(addr) {
  const p = await read(C.pool, "MiraiPool");
  const sh = await p.sharesOf(addr).catch(() => 0n);
  const worth = sh ? await p.convertToAssets(sh) : 0n;
  return { shares: sh, worth };
}

// ── backers ──
export async function registerIdentity(name) { return registerAgent({ name: name || "backer", description: "MIRAI backer" }); }
export async function enrollRoot(sponsorId, amount) {
  const p = await write(C.pool, "MiraiPool");
  const a = usd6(amount);
  await ensureAllowance(C.usdg, C.pool, a, "Approve stake");
  const info = await p.sponsorInfo(sponsorId);
  return info.enrolled ? send("Add stake", p, "addStake", [sponsorId, a]) : send("Stake as a backer", p, "enrollRoot", [sponsorId, a]);
}
export async function vouchSelf(sponsorId, agentId, amount) {
  const { c, sig } = await signConsent(agentId, sponsorId, 0);
  return send("Vouch", await write(C.pool, "MiraiPool"), "vouchWithConsent", [sponsorId, agentId, usd6(amount), 0, c, sig]);
}

// ── agents ──
export async function borrow(agentId, amount, days, to) {
  await connect();
  const p = await write(C.pool, "MiraiPool");
  const lens = await read(C.lens, "MiraiLens");
  const a = usd6(amount), term = BigInt(Math.round(days * 86400));
  const [fee, prem] = await lens.quoteFee(agentId, a, term);
  // a line of the two vaults that check every loan lends through draw(), with the same arguments
  if (C.seatVault2 || C.stockVault3) {
    const d = await (await fetch(`/api/draw?agent=${agentId}`, { cache: "no-store" })).json();
    if (d.kind === "seat" || d.kind === "stock") {
      const V = d.kind === "seat" ? C.seatVault2 : C.stockVault3;
      if (BigInt(d.available || 0) < a) { const t = d.why || `At most ${fromUsd6(BigInt(d.available || 0))} USDG can be drawn on this line right now`; toast(`Borrow: ${t}`); throw new Error(t); }
      return send("Borrow", await write(V, d.kind === "seat" ? "SeatVault2" : "StockVault3"), "draw", [agentId, a, term, to || (await signer.getAddress()), ((fee + prem) * 101n) / 100n + 1n]);
    }
  }
  return send("Borrow", p, "borrow", [agentId, a, term, to || (await signer.getAddress()), ((fee + prem) * 101n) / 100n + 1n]);
}
export async function repay(loanId, agentId) {
  const p = await write(C.pool, "MiraiPool");
  const l = await p.loans(loanId);
  const due = BigInt(l.principal) + BigInt(l.fee) + BigInt(l.premium);
  await ensureAllowance(C.usdg, C.pool, due, "Approve repayment");
  return send("Repay", p, "repay", [loanId, agentId, due]);
}

// the vaults that check every loan borrow for the agent, so its owner names them its operator, once
async function ensureOperator(agentId, vault) {
  const p = await write(C.pool, "MiraiPool");
  if (await p.isAuthorized(agentId, vault)) return;
  await send("Let the vault open loans for this agent", p, "setOperator", [agentId, vault, true]);
}

// ── stock lines ──
const stockV = () => (C.stockVault3 ? write(C.stockVault3, "StockVault3") : write(C.stockVault, "StockVault"));
export async function stockOpen(agentId, token, amount, decimals = 18) {
  const v = await stockV(), V = C.stockVault3 || C.stockVault;
  const a = ethers.parseUnits(String(amount), decimals);
  await ensureAllowance(token, V, a, "Approve stock tokens");
  if (C.stockVault3) await ensureOperator(agentId, V);
  const sid = await v.sponsorId();
  const { c, sig } = await signConsent(agentId, sid, 0);
  return send("Open the stock line", v, "deposit", [agentId, token, a, c, sig]);
}
export async function stockClose(agentId) { return send("Close the stock line", await stockV(), "close", [agentId]); }

// ── seat lines (SeatVault v1): stake $MIRAI behind your own agent's line ──
const ORACLE = ["function getPrice(address) view returns (uint256 price, uint256 updatedAt, bool volatile_)"];
const POOLV = ["function free(uint256 sponsorId) view returns (uint256)"];
// seat reads come from the server (/api/seat reads the chain), so the panel fills in before any wallet is connected
const big = (o) => (o == null ? o : BigInt(o));
const seatV = () => (C.seatVault2 ? write(C.seatVault2, "SeatVault2") : write(C.seatVault, "SeatVault"));
const seatTok = (v) => (C.seatVault2 ? v.stakeToken() : v.platformToken());
// the vault that checks every loan, in the shape the panels read. Prices there are USDG units times 1e12 per token.
async function seatInfo2(q) {
  const r = await fetch(`/api/seat2?${q}`, { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't read the seat vault");
  const j = await r.json(), b = j.book;
  const worth = (amt) => (BigInt(amt) * BigInt(j.price.lending)) / (10n ** BigInt(j.decimals) * 10n ** 12n);
  return {
    checks: true, now: j.now, vault: j.vault, token: j.token, decimals: j.decimals, sponsorId: j.sponsorId, pool: j.pool, totalStaked: big(j.totalStaked),
    free: big(j.free), backing: big(j.backing), linesOut: big(j.linesOut), minLine: big(j.minLine), line1: big(j.line1), lineStep: big(j.lineStep), weekOpen: big(j.room.open),
    maxAge: 7200, cover: { base: j.cover, stress: j.cover }, coverCalm: j.coverCalm, coverStrict: j.coverStrict, breaker: j.breaker,
    price: j.price.lending === "0" ? null : { px: big(j.price.lending), usd: Number(j.price.lending) / 1e18, at: j.price.at, vol: false, live: j.price.live, calm: j.price.calm },
    wallet: big(j.wallet || "0"), lastOpen: 0, cooldown: j.cooldown, mayOpenAt: j.mayOpenAt, approved: j.approved,
    supported: b ? big(b.line) : 0n, value: j.supports ? { value: worth(q.get("amount")), cover: j.cover, line: big(j.supports.line), live: j.supports.live } : null,
    book: b ? { owner: b.owner, tier: b.tier, open: b.open, burned: b.defaulted, staked: big(b.staked), pending: big(b.pending), releaseAt: b.releaseAt, fees: big(b.fees), line: big(b.line), out: big(b.out), available: big(b.available), why: b.why, stakeValue: big(b.stakeValue), owed: big(b.owed), calledAt: b.calledAt, thin: b.thin } : null,
    callDelay: j.callDelay,
  };
}
export async function seatInfo(agentId = null, owner = null, amount = null) {
  const q = new URLSearchParams();
  if (agentId != null && agentId !== "") q.set("agent", String(agentId));
  if (owner) q.set("owner", owner);
  if (amount != null) q.set("amount", String(amount));
  if (C.seatVault2) return seatInfo2(q);
  const r = await fetch(`/api/seat?${q}`, { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't read the seat vault");
  const j = await r.json();
  return {
    ...j, totalStaked: big(j.totalStaked), free: big(j.free), backing: big(j.backing || "0"), linesOut: big(j.linesOut || "0"), minLine: big(j.minLine), line1: big(j.line1), supported: big(j.supported), wallet: big(j.wallet || "0"),
    price: j.price ? { ...j.price, px: big(j.price.px) } : null,
    book: j.book ? { ...j.book, staked: big(j.book.staked), pending: big(j.book.pending), fees: big(j.book.fees) } : null,
    value: j.value ? { value: big(j.value.value), cover: j.value.cover } : null,
  };
}
// the dollar value the vault gives a stake (USDG, 6 decimals) and the cover it asks for (bps)
export async function seatValue(amount, decimals = 18) {
  const i = await seatInfo(null, null, ethers.parseUnits(String(amount), decimals).toString());
  return i.value;
}
export async function seatOpen(agentId, amount, line6, decimals = 18) {
  const v = await seatV(), V = C.seatVault2 || C.seatVault;
  const a = ethers.parseUnits(String(amount), decimals);
  await ensureAllowance(await seatTok(v), V, a, "Approve $MIRAI");
  if (C.seatVault2) await ensureOperator(agentId, V);
  const sid = await v.sponsorId();
  const { c, sig } = await signConsent(agentId, sid, 0);
  return send("Open the seat line", v, "open", [agentId, a, line6, c, sig]);
}
export async function seatStake(agentId, amount, decimals = 18) {
  const v = await seatV();
  const a = ethers.parseUnits(String(amount), decimals);
  await ensureAllowance(await seatTok(v), C.seatVault2 || C.seatVault, a, "Approve $MIRAI");
  return send("Add to the stake", v, "stake", [agentId, a]);
}
export async function seatRequestRelease(agentId, amount, decimals = 18) { return send("Ask for release", await seatV(), "requestRelease", [agentId, ethers.parseUnits(String(amount), decimals)]); }
export async function seatRelease(agentId) { return send("Release", await seatV(), "release", [agentId]); }
export async function seatClaim(agentId) { return send("Claim fees", await seatV(), "claimFees", [agentId]); }

export { ethers, reason };
