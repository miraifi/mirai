// Every movement of the $MIRAI creator fee, read from chain for miraifi.family/fees:
//   Pons hook → MiraiFeeSplitter (Claimed, Split, PaidEarlierFees) → seat funder (Received, Funded → seat vault)
//   and team wallet → stock funder (Received, Funded → StockVault v2).
// Once MiraiDailySplit is live, the team sends its three 10% parts through it (Shared): stock vault, buy and burn, GPUs.
// The third-generation vaults and their stock funder are read the same way and shown under the same names. USDG that the
// first vaults paid out and that comes back into the new ones is a move, not new money.
// Events are scanned once from each contract's first block, then only new blocks (cached 60 s).
import { Interface } from "ethers";
import { config } from "./config.mjs";
import { v2Config } from "./v2config.mjs";
import { withRpc, getLogs } from "./chain.mjs";
import { buybackStats } from "./buyback-keeper.mjs";
import { ethUsd } from "./market.mjs";

const SPLIT_EV = new Interface([
  "event Activated(uint256 preActivationFees, uint256 at)",
  "event PaidEarlierFees(uint256 amount, uint256 stillOwed)",
  "event Claimed(uint256 amount)",
  "event Split(uint256 amount, uint256 toStaking, uint256 toTeam, uint256 shareBps)",
  "event Boosted(uint256 marketCapEth, uint256 at)",
]);
const FUND_EV = new Interface([
  "event Received(address indexed from, uint256 amount)",
  "event Funded(address indexed caller, uint256 ethIn, uint256 usdgOut, uint256 minOut)",
  "event PushedUsdg(address indexed caller, uint256 usdgIn)",
]);
const DAILY_EV = new Interface(["event Shared(address indexed from, uint256 amount, uint256 toStock, uint256 toGpu, uint256 toBuy, uint256 tokensBurned, uint256 stillOwed)"]);
const DAILY = new Interface(["gpuWallet() view returns (address)", ...["owed", "runs", "lastRunAt", "totalPaid", "totalToStock", "totalToGpu", "totalEthBurned", "totalTokensBurned"].map((f) => `${f}() view returns (uint256)`)].map((f) => "function " + f));
const VAULT_EV = new Interface(["event StakeFunded(address indexed from, uint256 assets, uint256 shares)"]);
const POOL = new Interface(["function sponsorInfo(uint256) view returns ((bool enrolled, address owner, uint256 shares, uint256 backing, uint256 delegatedOut, uint256 feeLocked, uint256 free, uint256 childrenDefaulted, uint256 unclaimedFees, uint256 enrolledAt, uint256 lastStakeAt, uint256 maxTerm, address hook))"]);
const VAULT = new Interface(["function sponsorId() view returns (uint256)"]);
const TEAM = new Interface(["function team() view returns (address)"]);
// first blocks to scan: just before each contract was deployed, and for the seat vault (deployed 14 Nov) just before its
// first stake ever, 12 USDG at block 142788461 (the pool shows the vault enrolled in that same block)
const FROM = { feeSplitter: 142857900, seatFunder: 142857900, stockFunder: 142912000, seatVault: 142788000, stockVault: 142900000 };
// wallets of ours that fund the vaults directly (anyone can fund, so other senders are not called "the team")
const DEPLOYER = "0xD266182ECa7BEB3F057620597f7CA629811C6CeB";
const IFACE = { feeSplitter: SPLIT_EV, seatFunder: FUND_EV, stockFunder: FUND_EV, seatVault: VAULT_EV, stockVault: VAULT_EV };
// the vaults that replace the first ones, and whose place they take on the page
const NEXT = { stockFunder3: "stockFunder", seatVault2: "seatVault", stockVault3: "stockVault" };
Object.assign(IFACE, { stockFunder3: FUND_EV, seatVault2: VAULT_EV, stockVault3: VAULT_EV });
IFACE.dailySplit = DAILY_EV;
const addrOf = (c, key) => (key === "dailySplit" ? v2Config().addresses.dailySplit : c.contracts?.[key]);
const PAYOUT = new Interface(["function payout() view returns (address)"]);
const ALL_EV = new Interface([SPLIT_EV, FUND_EV, VAULT_EV, DAILY_EV].flatMap((i) => i.fragments.map((f) => f.format("full"))));

const S = { payout: "", scanned: {}, events: [], times: new Map(), at: 0, v: null, busy: null };

const call = async (to, iface, fn, args = []) => {
  const r = iface.decodeFunctionResult(fn, await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) })));
  return r[0];
};

async function blockTime(n) {
  if (S.times.has(n)) return S.times.get(n);
  const b = await withRpc((p) => p.getBlock(n));
  const t = Number(b?.timestamp || 0);
  S.times.set(n, t);
  return t;
}

function shape(key, e) {
  const a = e.args;
  const base = { source: NEXT[key] || key, tx: e.tx, block: e.blockNumber, i: e.logIndex };
  if (e.name === "Split") return { ...base, kind: "split", amount: a[0].toString(), toStaking: a[1].toString(), toTeam: a[2].toString(), shareBps: Number(a[3]) };
  if (e.name === "Claimed") return { ...base, kind: "claimed", amount: a[0].toString() };
  if (e.name === "PaidEarlierFees") return { ...base, kind: "earlier", amount: a[0].toString(), stillOwed: a[1].toString() };
  if (e.name === "Activated") return { ...base, kind: "activated", amount: a[0].toString() };
  if (e.name === "Boosted") return { ...base, kind: "boosted" };
  if (e.name === "Received") return { ...base, kind: "received", from: a[0], amount: a[1].toString() };
  if (e.name === "Funded") return { ...base, kind: "swapped", ethIn: a[1].toString(), usdgOut: a[2].toString() };
  if (e.name === "Shared") return { ...base, kind: "shared", from: a[0], amount: a[1].toString(), toStock: a[2].toString(), toGpu: a[3].toString(), toBuy: a[4].toString(), burned: a[5].toString(), stillOwed: a[6].toString() };
  if (e.name === "PushedUsdg") return { ...base, kind: "pushed", usdgIn: a[1].toString() };
  if (e.name === "StakeFunded") return { ...base, kind: NEXT[key] && S.payout && a[0].toLowerCase() === S.payout ? "vaultMoved" : "vaultFunded", from: a[0], usdgIn: a[1].toString() };
  return null;
}

async function scan() {
  const c = config();
  // the head as the logs endpoint sees it (a read endpoint may be a few blocks ahead), less a small margin
  const latest = (await withRpc((p) => p.getBlockNumber(), { logs: true })) - 3;
  const v3 = c.contracts.seatVault2 || c.contracts.stockVault3;
  if (v3 && !S.payout) S.payout = String(await call(v3, PAYOUT, "payout")).toLowerCase();
  // contracts that start at the same block are read together: after the first scan that is all five in one request
  const groups = new Map();
  for (const key of Object.keys(IFACE)) {
    const addr = addrOf(c, key);
    if (!addr) continue;
    const from = (S.scanned[key] ?? (FROM[key] ?? c.vaultsV3Block) - 1) + 1;
    if (from <= latest) (groups.get(from) || groups.set(from, []).get(from)).push([key, addr]);
  }
  for (const [from, list] of groups) {
    const logs = await getLogs({ address: list.map(([, a]) => a), iface: ALL_EV, from, to: latest });
    const keyOf = new Map(list.map(([k, a]) => [a.toLowerCase(), k]));
    for (const e of logs) {
      const key = keyOf.get(String(e.address).toLowerCase());
      if (!key || !IFACE[key].getEvent(e.name)) continue;
      const x = shape(key, e); if (x) S.events.push(x);
    }
    for (const [key] of list) S.scanned[key] = latest;
  }
  S.events.sort((a, b) => b.block - a.block || b.i - a.i);
  for (const e of S.events.slice(0, 60)) if (!e.time) e.time = await blockTime(e.block).catch(() => 0);
}

async function build() {
  const c = config();
  await scan();
  const stats = await buybackStats();
  // what the vault has in the pool (all of it), and the part of it not behind an open line
  const vaultUsdg = async (k) => {
    const v = c.contracts?.[k];
    if (!v) return null;
    const id = await call(v, VAULT, "sponsorId");
    const i = await call(c.contracts.pool, POOL, "sponsorInfo", [id]);
    return { total: i.backing.toString(), free: i.free.toString() };
  };
  const [seatU, stockU, team, px] = await Promise.all([vaultUsdg(c.contracts.seatVault2 ? "seatVault2" : "seatVault").catch(() => null), vaultUsdg(c.contracts.stockVault3 ? "stockVault3" : "stockVault").catch(() => null), call(c.contracts.feeSplitter, TEAM, "team").catch(() => null), ethUsd().catch(() => 0)]);
  // while the first vaults wait for the queued move, their USDG is shown on its own
  const moving = c.seatFundHold && (c.contracts.seatVault2 || c.contracts.stockVault3) ? await Promise.all([vaultUsdg("seatVault"), vaultUsdg("stockVault")]).then(([a, b]) => ({ seat: a?.total ?? "0", stock: b?.total ?? "0" })).catch(() => null) : null;
  // direct USDG top-ups per vault, over every event (the list sent to the page is cut to the newest 60)
  const lc = (x) => String(x || "").toLowerCase();
  const ours = new Set([lc(team), lc(DEPLOYER)]);
  const funders = new Set([lc(c.contracts.seatFunder), lc(c.contracts.stockFunder), lc(c.contracts.stockFunder3)]);
  const direct = { seatVault: { team: 0n, others: 0n }, stockVault: { team: 0n, others: 0n } };
  for (const e of S.events) {
    if (e.kind !== "vaultFunded" || funders.has(lc(e.from))) continue;
    direct[e.source][ours.has(lc(e.from)) ? "team" : "others"] += BigInt(e.usdgIn);
  }
  const day = v2Config().addresses.dailySplit;
  const daily = day ? await Promise.all(["gpuWallet", "owed", "runs", "lastRunAt", "totalPaid", "totalToStock", "totalToGpu", "totalEthBurned", "totalTokensBurned"].map((f) => call(day, DAILY, f)))
    .then(([gpuWallet, owed, runs, last, paid, stock, gpu, buy, burned]) => ({ live: true, gpuWallet, owed: owed.toString(), runs: Number(runs), lastRunAt: Number(last), paid: paid.toString(), toStock: stock.toString(), toGpu: gpu.toString(), toBuy: buy.toString(), burned: burned.toString() })).catch(() => null) : null;
  const str = (d) => ({ team: d.team.toString(), others: d.others.toString() });
  return {
    updatedAt: Date.now(),
    ethUsd: px || null,
    addresses: {
      splitter: c.contracts.feeSplitter, seatFunder: c.contracts.seatFunder, seatVault: c.contracts.seatVault2 || c.contracts.seatVault,
      stockFunder: c.contracts.stockFunder3 || c.contracts.stockFunder, stockVault: c.contracts.stockVault3 || c.contracts.stockVault, funders: [...funders].filter(Boolean), team, deployer: DEPLOYER, dailySplit: day || null, gpuWallet: daily?.gpuWallet || null,
    },
    stats,
    seatVaultUsdg: seatU?.total ?? null, stockVaultUsdg: stockU?.total ?? null,
    seatVaultFreeUsdg: seatU?.free ?? null, stockVaultFreeUsdg: stockU?.free ?? null,
    direct: { seatVault: str(direct.seatVault), stockVault: str(direct.stockVault) }, moving,
    daily,
    events: S.events.slice(0, 60),
  };
}

export async function feesFlow() {
  if (S.v && Date.now() - S.at < 60_000) return S.v;
  if (!S.busy) S.busy = build().then((v) => { S.v = v; S.at = Date.now(); return v; }).finally(() => { S.busy = null; });
  return S.v || S.busy;
}
