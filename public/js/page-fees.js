import { M, api } from "/js/site.js";
const { $, $$, esc, S, I } = M;

let PX = 0; // ETH price in USD, from the server
const money = (v) => `$${Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ethOnly = (w, d = 4) => { const v = Number(w || 0) / 1e18; return `${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })} ETH`; };
const usdOf = (w) => (PX ? money((Number(w || 0) / 1e18) * PX) : "");
const eth = (w, d = 4) => (PX ? `${ethOnly(w, d)} · ${usdOf(w)}` : ethOnly(w, d));
const usdg = (u) => `${(Number(u || 0) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDG`;
// "57.78 USDG · 47.78 free for new lines": the whole stake, and the free part when some of it backs open lines
const vault = (total, free) => (total == null ? "—" : BigInt(total) - BigInt(free ?? total) > 9999n ? `${usdg(total)} · ${(Number(free) / 1e6).toFixed(2)} free for new lines` : usdg(total));
// while the first vaults still hold USDG: one total, then where each part is
const both = (total, free, first) => (total == null || !Number(first) ? vault(total, free) : `${usdg(Number(total) + Number(first))} · ${Number(total) ? `${usdg(total)} in the new vault, ${usdg(first)} still in the first one` : "all of it still in the first vault"}`);
const whole = (w) => Number(BigInt(w || 0) / 10n ** 18n).toLocaleString("en-US");
const lc = (x) => String(x || "").toLowerCase();
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const utc = (t) => { if (!t) return "—"; const d = new Date(t * 1000); return `${d.getUTCDate()} ${d.toLocaleString("en-US", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`; };
const set = (k, v) => $$(`[data-f="${k}"]`).forEach((el) => { el.textContent = v; });
const txLink = (h) => (S.explorer ? `<a class="link" href="${esc(S.explorer)}/tx/${esc(h)}" target="_blank" rel="noopener">${esc(short(h))} ${I.out}</a>` : `<span class="mono">${esc(short(h))}</span>`);
const addrLink = (a) => (S.explorer ? `<a class="link mono" href="${esc(S.explorer)}/address/${esc(a)}" target="_blank" rel="noopener">${esc(a)} ${I.out}</a>` : `<span class="mono">${esc(a)}</span>`);

function row(e, a) {
  const stock = e.source === "stockFunder";
  let what = "", amt = "";
  if (e.kind === "split") { what = `Split: ${eth(e.toStaking, 5)} to the seat funder (${e.shareBps / 100}%), ${eth(e.toTeam, 5)} to the team`; amt = eth(e.amount, 5); }
  else if (e.kind === "claimed") { what = "Claimed from the Pons escrow into the splitter"; amt = eth(e.amount, 5); }
  else if (e.kind === "earlier") { what = "Fees from before activation paid to the team"; amt = eth(e.amount, 5); }
  else if (e.kind === "activated") { what = "Splitter activated; fees earned before this go to the team first"; amt = eth(e.amount, 5); }
  else if (e.kind === "boosted") { what = "Market cap reached 20.58 ETH: the seat share is 20% from now on"; }
  else if (e.kind === "received") {
    const fromTeam = a.team && e.from && e.from.toLowerCase() === a.team.toLowerCase();
    const fromSplit = a.splitter && e.from && e.from.toLowerCase() === a.splitter.toLowerCase();
    what = stock ? `Stock funder received ETH from ${fromTeam ? "the team wallet" : a.dailySplit && lc(e.from) === lc(a.dailySplit) ? "the daily split" : short(e.from)}` : `Seat funder received its share${fromSplit ? " from the splitter" : ` from ${short(e.from)}`}`;
    amt = eth(e.amount, 5);
  } else if (e.kind === "shared") { what = `Daily split by ${lc(e.from) === lc(a.team) ? "the team wallet" : short(e.from)}: ${eth(e.toBuy, 5)} bought ${whole(e.burned)} $${S.tokenSymbol || "MIRAI"} and burned it, ${eth(e.toStock, 5)} to the stock funder, ${eth(e.toGpu, 5)} to the GPU wallet`; amt = eth(e.amount, 5); }
  else if (e.kind === "swapped") { what = `${stock ? "Stock" : "Seat"} funder swapped ${eth(e.ethIn, 5)} to USDG and added it to the ${stock ? "stock" : "seat"} vault`; amt = usdg(e.usdgOut); }
  else if (e.kind === "pushed") { what = `USDG pushed into the ${stock ? "stock" : "seat"} vault`; amt = usdg(e.usdgIn); }
  else if (e.kind === "vaultFunded") { const sv = e.source === "stockVault"; what = `${lc(e.from) === lc(a.team) ? "The team wallet" : lc(e.from) === lc(a.deployer) ? `${short(e.from)} (team)` : short(e.from)} added USDG to the ${sv ? "stock" : "seat"} vault directly`; amt = usdg(e.usdgIn); }
  else if (e.kind === "vaultMoved") { what = `USDG moved from the first ${e.source === "stockVault" ? "stock" : "seat"} vault into the new one`; amt = usdg(e.usdgIn); }
  return `<tr><td class="mono">${esc(utc(e.time))}</td><td>${esc(what)}</td><td class="r mono">${esc(amt)}</td><td class="r">${txLink(e.tx)}</td></tr>`;
}

function draw(d) {
  const s = d.stats || {}, a = d.addresses || {};
  if (!s.live) return;
  PX = Number(d.ethUsd || 0);
  const ev = (d.events || []).filter((e) => !(e.kind === "vaultFunded" && (a.funders || [a.seatFunder, a.stockFunder]).some((f) => lc(f) === lc(e.from))));
  const dir = (k) => { const x = d.direct?.[k] || {}; return usdg(x.team) + (BigInt(x.others || 0) > 0n ? ` · ${usdg(x.others)} from others` : ""); };
  const big = (w) => (PX ? usdOf(w) : ethOnly(w, 4));
  set("split", big(s.totalSplit)); set("splitS", `${ethOnly(s.totalSplit, 4)} · ${eth(s.totalToTeam, 4)} to the team`);
  set("seat", big(s.totalToStaking)); set("seatS", `${ethOnly(s.totalToStaking, 4)}, ${s.shareBps / 100}% of each split${s.boosted ? " since 21 Dec 2026, 13:57 UTC (10% before)" : ""} · ${usdg(s.usdgToSeatVault)} swapped into the seat vault so far`);
  const old = Number(d.moving?.stock || 0); // USDG still in the first stock vault until the move
  set("stock", d.stockVaultUsdg != null ? money((Number(d.stockVaultUsdg) + old) / 1e6) : "—");
  set("stockS", `${old ? `${usdg(d.stockVaultFreeUsdg)} can be borrowed now. The other ${usdg(old)} is still in the first stock vault, which can release it from 23 Dec 2026. ` : ""}This vault holds USDG, not stocks. Borrowers lock their own stock tokens to borrow it. ${usdg(d.direct?.stockVault?.team)} from the team at the start · ${usdg(s.usdgToStockVault)} from the creator fee so far, ${eth(s.stockStillOwed, 4)} still to send`);
  set("pons", big(s.waitingInPons)); set("ponsS", `${ethOnly(s.waitingInPons, 4)} · swept by Pons, then split`); set("ponsK", eth(s.waitingInPons, 5));
  // the daily split's two outside parts, up top: what it has burned and what went to GPUs
  const dy = d.daily;
  if (dy?.live) {
    const none = dy.runs ? "" : " Nothing sent yet.";
    set("dBurn", whole(dy.burned));
    set("dBurnS", dy.runs ? `${eth(dy.toBuy, 4)} of the creator fee spent on it, in ${dy.runs} daily send${dy.runs === 1 ? "" : "s"}` : `10% of the creator fee, once a day.${none}`);
    set("dGpu", big(dy.toGpu));
    set("dGpuS", `${ethOnly(dy.toGpu, 4)} · 10% of the creator fee, to the team's GPU wallet.${none}`);
  }
  set("splitK", eth(s.totalSplit, 5)); set("shareK", `${s.shareBps / 100}%${s.boosted ? " (for good)" : ""}`); set("shareP", `${s.shareBps / 100}%`);
  set("mcK", `${Number(s.marketCapEth || 0).toFixed(2)} ETH / ${Number(s.milestoneEth || 0).toFixed(2)} ETH`);
  set("earlyK", eth(s.earlierPaid, 5));
  set("seatIn", eth(s.totalToStaking, 5)); set("seatSwapped", eth(s.ethSwapped, 5)); set("seatUsdg", usdg(s.usdgToSeatVault)); set("seatWait", eth(s.ethWaiting, 5) + (s.seatFundHold ? " · on hold until the new seat vault takes over" : "")); set("seatDirect", dir("seatVault"));
  set("seatFree", both(d.seatVaultUsdg, d.seatVaultFreeUsdg, d.moving?.seat));
  // the seat vault's USDG, in and out: creator fee + team (directly and through the second seat vault) − the 23 Dec 2026 move
  if (d.seatVaultUsdg != null && !Number(d.moving?.seat || 0)) {
    const net = Number(s.usdgToSeatVault || 0) + Number(d.direct?.seatVault?.team || 0) + Number(d.direct?.seatVault?.others || 0) + 50e6 - 87516087;
    const rest = Number(d.seatVaultUsdg) - net;
    set("seatRecon", `In minus out: ${usdg(net)}. Now: ${usdg(d.seatVaultUsdg)}. The ${rest < 0 ? "shortfall" : "extra"} of ${usdg(Math.abs(rest))} is the pool's own accounting: the 0.5% early-exit fee it kept on young stake at the move, net of what the stake has earned since.`);
  }
  const mv = $("#moving");
  if (mv) { mv.hidden = !d.moving; if (d.moving) mv.textContent = `Two new vaults took over on 21 Dec 2026. The first two still hold ${usdg(d.moving.seat)} (seat lines) and ${usdg(d.moving.stock)} (stock lines). Until the switch to the new vaults is finished, "USDG now" below counts both, and the seat funder keeps its ETH.`; }
  set("teamIn", eth(s.totalToTeam, 5));
  set("stCommit", eth(s.stockCommitted, 5)); set("stIn", eth(s.stockReceived, 5)); set("stOwed", eth(s.stockStillOwed, 5)); set("stUsdg", usdg(s.usdgToStockVault)); set("stDirect", dir("stockVault"));
  set("stockFree", both(d.stockVaultUsdg, d.stockVaultFreeUsdg, d.moving?.stock));
  daily(d.daily, a);
  $$("[data-a]").forEach((el) => { const x = a[el.dataset.a]; el.innerHTML = x ? addrLink(x) : ""; });
  $("#ftx tbody").innerHTML = ev.length ? ev.map((e) => row(e, a)).join("") : `<tr><td colspan="4" class="muted">No movements yet.</td></tr>`;
}

// the team's daily 30%: shown once its contract is live
function daily(d, a) {
  const box = $("#daily"); if (!box || !d?.live) return;
  box.hidden = false;
  const put = (k, v) => { const el = $(`[data-d="${k}"]`, box); if (el) el.textContent = v; };
  put("owed", eth(d.owed, 5)); { const w = BigInt(d.owed || 0); put("next", eth(String(w - 2n * (w / 3n)), 5)); } put("paid", `${eth(d.paid, 5)}${d.runs ? ` · in ${d.runs} transaction${d.runs === 1 ? "" : "s"}` : ""}`); put("last", d.runs ? `${utc(d.lastRunAt)} UTC` : "Not yet");
  put("burned", `${whole(d.burned)} $${S.tokenSymbol || "MIRAI"}`); put("buy", eth(d.toBuy, 5)); put("stock", eth(d.toStock, 5)); put("gpu", eth(d.toGpu, 5));
  const at = (k, n, v) => { const el = $(`[data-d="${k}"]`, box); if (el && v) el.innerHTML = `${n}: ${addrLink(v)}`; };
  at("at", "MiraiDailySplit", a.dailySplit); at("wallet", "GPU wallet", d.gpuWallet);
}

// the fee engine: shown once its contracts are live
function engine(d) {
  const box = $("#engine"); if (!box || !d?.live) return;
  box.hidden = false;
  const b = d.buyer, put = (k, v) => { const el = $(`[data-e="${k}"]`, box); if (el) el.textContent = v; };
  const pct = (x) => `${x / 100}%`;
  put("reserve", `${usdg(d.pool?.reserve)} · floor ${usdg(d.pool?.floor)}`);
  put("split", `${usdg(d.totalSplit)} · ${pct(d.split.treasuryBps)} treasury, ${pct(d.split.buyBps)} buys, ${pct(d.split.reserveBps)} reserve`);
  put("treasury", usdg(d.paid.treasury)); put("back", usdg(d.paid.reserve)); put("spent", usdg(b.spent)); put("held", usdg(b.held));
  put("burned", `${Number(BigInt(b.bought) / 10n ** 18n).toLocaleString("en-US")} $${S.tokenSymbol || "MIRAI"}`);
  put("rule", `One buy spends at most ${usdg(b.chunkMax)}, buys are at least ${b.gap / 60} minutes apart, a day spends at most one part in ${b.budgetDivisor} of what is on hand (or 1 USDG, if that is more), and a buy is refused when it would return over ${pct(b.maxSlippageBps)} less than the pool's 30-minute average price, the pool's own 3% fee included. Anyone can start a split or a buy.`);
  for (const [k, n] of [["router", "RevenueRouter"], ["buyer", "BuyAndBack"]]) { const el = $(`[data-e="${k}"]`, box); if (el) el.innerHTML = `${n}: ${addrLink(d.addresses[k])}`; }
}
async function load() {
  api("/api/fee-engine").then(engine).catch(() => {}); try { draw(await api("/api/fees")); } catch { /* keep the last numbers */ } }
load();
setInterval(load, 60_000);
