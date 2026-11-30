// LOCAL TEST ONLY. Fills a fresh anvil (deployed with script/DeployLocal.s.sol) with agents, backers, treasury lines
// (through the real /api/invite of a local server), a stock line, borrow/repay cycles with time warps, open loans and
// one default — so the city, board and indexer can be checked end to end. Never point this at a real chain.
// RPC=http://127.0.0.1:8545 SITE=http://127.0.0.1:9321 node tools/seed-local.mjs
import { JsonRpcProvider, Wallet, Contract, parseUnits, Interface } from "ethers";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const RPC = process.env.RPC || "http://127.0.0.1:8545";
const SITE = process.env.SITE || "http://127.0.0.1:9321";
const p = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 1 });
if (Number((await p.getNetwork()).chainId) !== 31337) throw new Error("not anvil — refusing");
const D = JSON.parse(readFileSync(new URL("../" + (process.env.DEPLOYMENTS || "contracts/deployments/local.json"), import.meta.url)));
const abi = (n) => JSON.parse(readFileSync(new URL(`../contracts/abi/${n}.json`, import.meta.url)));
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6", "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a", "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba", "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e", "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356", "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97", "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6"];
const W = KEYS.map((k) => new Wallet(k, p));
const REG = ["function register(string) returns (uint256)", "function ownerOf(uint256) view returns (address)", "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"];
const ERC20 = ["function approve(address,uint256) returns (bool)", "function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"];
const at = (addr, a, w) => new Contract(addr, a, w);
const usd = (n) => parseUnits(String(n), 6);
const rpc = (m, ps = []) => p.send(m, ps);
const warp = async (days) => { await rpc("evm_increaseTime", [Math.round(days * 86400)]); await rpc("evm_mine"); };
const tx = async (label, pr) => { const t = await pr; const r = await t.wait(); return r; };
const regIface = new Interface(REG);

async function register(w, name, desc) {
  const file = { type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name, description: desc, services: [{ name: "web" }], x402Support: name.length % 2 === 0 };
  const uri = "data:application/json;base64," + Buffer.from(JSON.stringify(file)).toString("base64");
  const r = await tx("register", at(D.registry, REG, w).register(uri));
  for (const l of r.logs) { try { const e = regIface.parseLog(l); if (e?.name === "Transfer") return Number(e.args.tokenId); } catch {} }
  throw new Error("no id");
}
async function consent(w, agentId, sponsorId) {
  const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const blk = await p.getBlock("latest");
  const c = { agentId: BigInt(agentId), sponsorId: BigInt(sponsorId), owner: w.address, maxPremiumBps: 0n, nonce, deadline: BigInt(blk.timestamp + 86400) };
  const sig = await w.signTypedData({ name: "MiraiPool", version: "1", chainId: 31337, verifyingContract: D.pool }, { Consent: [{ name: "agentId", type: "uint256" }, { name: "sponsorId", type: "uint256" }, { name: "owner", type: "address" }, { name: "maxPremiumBps", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] }, c);
  return { c, sig };
}

const pool0 = at(D.pool, abi("MiraiPool"), W[0]);
const usdg0 = at(D.usdg, ERC20, W[0]);
// money for everyone
for (const w of W) { await tx("mint", usdg0.mint(w.address, usd(50000))); }
// treasury trusts the local server's invite key
const signer = JSON.parse(readFileSync(`${homedir()}/.config/mirai/invite-signer.json`, "utf8")).address;
const tr0 = at(D.treasury, abi("TreasurySponsor"), W[0]);
await tx("signer", tr0.setInviteSigner(signer));
await tx("fund treasury", usdg0.mint(D.treasury, usd(2000)));
await tx("sweep", tr0.sweep());
// a lender
await tx("approve", at(D.usdg, ERC20, W[1]).approve(D.pool, usd(30000)));
await tx("deposit", at(D.pool, abi("MiraiPool"), W[1]).deposit(usd(20000), W[1].address, 0));

const NAMES = ["quiet-heron", "amber-lynx", "paper-crane", "tin-fox", "sakura-relay", "moss-otter", "lantern-kit", "cobalt-wren", "dune-finch", "night-koi", "ember-mole", "ivory-gecko", "tide-hare", "slate-owl", "plum-badger", "cedar-moth", "rune-sparrow", "frost-yak", "glow-tapir", "nori-crab", "ash-ibis", "mint-shrew", "vapor-ram", "kite-marten"];
const agents = [];
// SKIP_OWNER=<address>: keep one account free of seeded agents (the film wallet shows only its own agent)
const OWN = W.slice(2).filter((x) => x.address.toLowerCase() !== (process.env.SKIP_OWNER || "").toLowerCase());
for (let i = 0; i < NAMES.length; i++) {
  const w = OWN[i % OWN.length];
  const id = await register(w, NAMES[i], `Test agent ${NAMES[i]} on the local chain.`);
  agents.push({ id, w, name: NAMES[i] });
}
console.log("agents", agents.map((a) => a.id).join(","));

// two backers (account 3 owns both)
const bw = W[3];
const poolB = at(D.pool, abi("MiraiPool"), bw);
await tx("approve", at(D.usdg, ERC20, bw).approve(D.pool, usd(5000)));
const backers = [];
for (const [name, stake] of [["kintsugi-guild", 900], ["lantern-house", 600]]) {
  const sid = await register(bw, name, "A backer on the local test chain.");
  await tx("enroll", poolB.enrollRoot(sid, usd(stake)));
  backers.push(sid);
}
// sponsor lines for agents 0..7
for (let i = 0; i < 8; i++) {
  const a = agents[i], sid = backers[i % 2];
  const { c, sig } = await consent(a.w, a.id, sid);
  await tx("vouch", poolB.vouchWithConsent(sid, a.id, usd(40 + (i % 4) * 20), 0, c, sig));
}
// treasury lines for agents 8..15 via the server's invite endpoint
const bondAddr = D.inviteBond;
for (let i = 8; i < 16; i++) {
  const a = agents[i];
  await tx("approve bond", at(D.usdg, ERC20, a.w).approve(bondAddr, usd(5)));
  await tx("post bond", at(bondAddr, abi("InviteBond"), a.w).postBond(a.id));
  // the server checks expiry against wall-clock time; invites are issued before any time warp
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const proof = await a.w.signMessage(`MIRAI invite\nagent: ${a.id}\nowner: ${a.w.address.toLowerCase()}\nexpiry: ${expiry}`);
  const r = await fetch(`${SITE}/api/invite`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: a.id, owner: a.w.address, expiry, proof }) });
  const j = await r.json();
  if (!r.ok) { console.log("invite refused", a.id, j); continue; }
  const sid = await tr0.sponsorId();
  const { c, sig } = await consent(a.w, a.id, sid);
  await tx("firstLine", at(D.treasury, abi("TreasurySponsor"), a.w).firstLine(a.id, j.expiry, j.invite, c, sig));
}
// a stock line for agent 16 (owner account 2 holds mock stock tokens)
{
  const a = agents.find((x, i) => i >= 16 && x.w.address === W[2].address) || agents[16];
  const sv = at(D.stockVault, abi("StockVault"), a.w);
  await tx("mint stock", at(D.stockToken, ERC20, W[0]).mint(a.w.address, parseUnits("10", 18)));
  await tx("approve stock", at(D.stockToken, ERC20, a.w).approve(D.stockVault, parseUnits("10", 18)));
  const sid = await sv.sponsorId();
  const { c, sig } = await consent(a.w, a.id, sid);
  try { await tx("stock line", sv.deposit(a.id, D.stockToken, parseUnits("2", 18), c, sig)); a.stock = true; } catch (e) { console.log("stock line failed", e.shortMessage || e.message); }
}

// borrow / repay cycles
const lined = [];
for (const a of agents) { const l = await pool0.lines(a.id); if (l.active && l.delegatedIn > 0n) lined.push({ ...a, line: l.delegatedIn }); }
console.log("lined", lined.length);
const lens = at(D.lens, abi("MiraiLens"), W[0]);
const loansOf = new Map();
async function borrow(a, frac, days) {
  const pool = at(D.pool, abi("MiraiPool"), a.w);
  const l = await pool.lines(a.id);
  const free = l.delegatedIn - l.principalOut;
  let amt = (free * BigInt(Math.round(frac * 100))) / 100n;
  if (amt < usd(5)) amt = free >= usd(5) ? usd(5) : 0n;
  if (!amt) return null;
  const term = BigInt(days * 86400);
  const [fee, prem] = await lens.quoteFee(a.id, amt, term);
  const r = await tx("borrow", pool.borrow(a.id, amt, term, a.w.address, fee + prem + 1n));
  const ev = r.logs.map((x) => { try { return pool.interface.parseLog(x); } catch { return null; } }).find((e) => e?.name === "Borrowed");
  return ev ? Number(ev.args.loanId) : null;
}
async function repay(a, loanId) {
  const pool = at(D.pool, abi("MiraiPool"), a.w);
  const L = await pool.loans(loanId);
  const due = BigInt(L.principal) + BigInt(L.fee) + BigInt(L.premium);
  await tx("approve", at(D.usdg, ERC20, a.w).approve(D.pool, due));
  await tx("repay", pool.repay(loanId, a.id, due));
}
const rounds = 7;
for (let r = 0; r < rounds; r++) {
  const open = [];
  for (const [i, a] of lined.entries()) {
    if (r >= 2 + (i % 6)) continue; // different tower heights
    const id = await borrow(a, 0.35 + ((i + r) % 4) * 0.12, 8 + (i % 3) * 3);
    if (id != null) open.push([a, id]);
  }
  await warp(7.5);
  for (const [i, [a, id]] of open.entries()) {
    if (r === rounds - 1 && i % 3 === 0) continue; // leave a few open (lamps)
    if (r === 0 && a.name === "ember-mole") { a.defaulter = id; continue; } // never repays
    await repay(a, id);
  }
  console.log("round", r, "loans", open.length);
}
// let the defaulter's loan pass due + grace, then mark it
const bad = lined.find((a) => a.defaulter != null);
if (bad) { await warp(6); try { await tx("default", pool0.markDefault(bad.defaulter)); console.log("defaulted", bad.name); } catch (e) { console.log("default failed", e.shortMessage || e.message); } }
// a couple of fresh loans so lamps are lit right now
for (const a of lined.slice(0, 3)) { try { await borrow(a, 0.3, 14); } catch {} }
const st = await lens.poolStats();
console.log("done · poolStats", st.toObject ? Object.fromEntries(Object.entries(st.toObject()).map(([k, v]) => [k, v.toString()])) : st);
