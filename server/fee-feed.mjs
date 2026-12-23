// Posts every creator-fee movement into the "Creator Fee" topic of the MIRAI Telegram group, so it stays out of the
// main chat: each split, each swap into the seat vault or the stock vault, each team send to the stock funder and each
// direct team top-up, with its transaction. Reads the same events as miraifi.family/fees (fees-flow.mjs).
// State (topic, chat, what was posted) lives in data/fee-feed.json; with no state file the feed stays off.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config } from "./config.mjs";
import { feesFlow } from "./fees-flow.mjs";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const STATE_FILE = fileURLToPath(new URL("../data/fee-feed.json", import.meta.url));
const TICK_MS = 120_000, FIRST_MS = 90_000;
let state = null, busy = false;

const load = () => { try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return null; } };
const save = () => { try { writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { console.warn("[fee-feed] save", e.message); } };
const lc = (x) => String(x || "").toLowerCase();
const key = (e) => `${e.tx}:${e.i}`;

function fmt(px) {
  const eth = (w, d = 4) => { const v = Number(w || 0) / 1e18; const s = `${v.toFixed(d)} ETH`; return px ? `${s} ($${(v * px).toFixed(2)})` : s; };
  const usdg = (u) => `${(Number(u || 0) / 1e6).toFixed(2)} USDG`;
  return { eth, usdg };
}

function compose(group, d) {
  const { eth, usdg } = fmt(Number(d.ethUsd || 0));
  const a = d.addresses || {}, s = d.stats || {};
  const ex = config().explorer;
  const link = (h) => (ex ? `${ex}/tx/${h}` : h);
  const out = [];
  const split = group.find((e) => e.kind === "split");
  const shared = group.find((e) => e.kind === "shared");
  const earlier = group.find((e) => e.kind === "earlier");
  if (split) {
    const owed = (BigInt(split.amount) * 1000n) / 10000n;
    out.push([
      "Creator fee split",
      `${eth(split.amount)} came in from Pons.`,
      `- ${eth(split.toStaking)} (${split.shareBps / 100}%) to the seat funder, for seat lines`,
      `- ${eth(split.toTeam)} to the team`,
      earlier ? `Fees from before activation paid to the team first: ${eth(earlier.amount)}.` : "",
      a.dailySplit
        ? `${eth(owed * 3n)} of the team's share (30% of this split) is now due: 10% stock vault, 10% buy and burn, 10% GPUs. The team sends it once a day through the daily split contract, and the send is posted here.`
        : `Stock lines: ${eth(owed)} (10% of this split) is now due from the team's own share to the stock funder. The send is posted here when it lands.`,
    ].filter(Boolean).join("\n"));
  }
  if (shared) {
    const left = BigInt(shared.stillOwed) >= 10n ** 14n;
    out.push([
      "Daily split of the creator fee",
      `The team sent ${eth(shared.amount)} from its share.`,
      `- ${eth(shared.toBuy)} bought ${Number(BigInt(shared.burned) / 10n ** 18n).toLocaleString("en-US")} $MIRAI, burned in the same transaction`,
      `- ${eth(shared.toStock)} to the stock vault's funder`,
      `- ${eth(shared.toGpu)} to the GPU wallet`,
      left ? `Still to send: ${eth(shared.stillOwed)}.` : "Nothing left to send for the fees split so far.",
    ].join("\n"));
  }
  for (const e of group) {
    if (e.kind === "received" && shared && lc(e.from) === lc(a.dailySplit)) continue; // already said above
    if (e.kind === "received" && e.source === "stockFunder") {
      const who = lc(e.from) === lc(a.team) ? "The team" : `${e.from.slice(0, 6)}…${e.from.slice(-4)}`;
      out.push(`${who} sent ${eth(e.amount)} to the stock funder for stock lines.`);
    } else if (e.kind === "swapped") {
      const stock = e.source === "stockFunder";
      const now = stock ? d.stockVaultUsdg : d.seatVaultUsdg;
      out.push(`${stock ? "Stock" : "Seat"} funder swapped ${eth(e.ethIn)} to ${usdg(e.usdgOut)} and added it to the ${stock ? "stock" : "seat"} vault.${now != null ? ` The ${stock ? "stock" : "seat"} vault now holds ${usdg(now)}.` : ""}`);
    } else if (e.kind === "vaultFunded" && !(a.funders || [a.seatFunder, a.stockFunder]).some((f) => lc(f) === lc(e.from))) {
      const who = [a.team, a.deployer].some((t) => lc(t) === lc(e.from)) ? "The team" : `${e.from.slice(0, 6)}…${e.from.slice(-4)}`;
      out.push(`${who} added ${usdg(e.usdgIn)} to the ${e.source === "stockVault" ? "stock" : "seat"} vault directly.`);
    } else if (e.kind === "vaultMoved") {
      out.push(`The team moved ${usdg(e.usdgIn)} from the first ${e.source === "stockVault" ? "stock" : "seat"} vault into the new one, which checks the collateral's price at every loan.`);
    } else if (e.kind === "boosted") {
      out.push("Market cap reached 20.58 ETH: the seat share of every split is 20% from now on, for good.");
    }
  }
  if (!out.length) return "";
  return `${out.join("\n\n")}\n\nTx: ${link(group[0].tx)}\nLive: miraifi.family/fees`;
}

async function post(text) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: state.chat, message_thread_id: state.thread, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  }).then((x) => x.json());
  if (!r.ok) throw new Error(r.description || "sendMessage failed");
}

async function tick() {
  if (busy || !state) return;
  busy = true;
  try {
    const d = await feesFlow();
    const seen = new Set(state.seen || []);
    if (!state.started) {
      // first run: everything so far is history; post one summary instead of replaying it
      for (const e of d.events || []) seen.add(key(e));
      const { eth, usdg } = fmt(Number(d.ethUsd || 0));
      const s = d.stats || {};
      await post([
        "This topic follows the $MIRAI creator fee. Every split, every swap into the seat vault or the stock vault, and every team send for stock lines is posted here with its transaction, so the main chat stays clear.",
        "",
        `So far: ${eth(s.totalSplit)} split, ${eth(s.totalToStaking)} to seat lines, ${d.stockVaultUsdg != null ? usdg(d.stockVaultUsdg) : "—"} in the stock vault.`,
        "This is not a buyback: the fee backs credit lines.",
        "",
        "Live: miraifi.family/fees",
      ].join("\n"));
      state.started = Date.now();
    } else {
      // older than the feed itself = history (e.g. an event found by a wider scan): never post it as news; no time yet = next tick
      const fresh = (d.events || []).filter((e) => !seen.has(key(e)) && e.time && e.time * 1000 >= state.started);
      const byTx = new Map();
      for (const e of [...fresh].reverse()) { if (!byTx.has(e.tx)) byTx.set(e.tx, []); byTx.get(e.tx).push(e); }
      for (const group of byTx.values()) {
        const text = compose(group, d);
        if (text) await post(text);
        for (const e of group) seen.add(key(e));
      }
    }
    state.seen = [...seen].slice(-800);
    save();
  } catch (e) { console.warn("[fee-feed]", e.message); }
  finally { busy = false; }
}

export function initFeeFeed() {
  const c = config();
  if (!TOKEN || c.local) return;
  state = load();
  if (!state?.chat || !state?.thread) { state = null; console.warn("[fee-feed] no topic set; off"); return; }
  console.log("[fee-feed] on, topic", state.thread);
  setTimeout(() => { tick(); setInterval(tick, TICK_MS).unref(); }, FIRST_MS).unref();
}

export const _compose = compose; // for tests
