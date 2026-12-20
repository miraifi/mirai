// GET /api/seat?agent=<id>&owner=<address>: the seat vault as the Participate panel shows it, read live from the chain.
// The browser cannot reach an RPC itself (the site's CSP allows only this server), so the server reads for it.
// Everything here is public chain state; nothing is signed or sent.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Interface, isAddress, getAddress, ZeroAddress } from "ethers";
import { config } from "./config.mjs";
import { withRpc } from "./chain.mjs";

const ABI_DIR = fileURLToPath(new URL("../contracts/abi/", import.meta.url));
const VAULT = new Interface(JSON.parse(readFileSync(ABI_DIR + "SeatVault.json", "utf8")));
const POOL = new Interface(["function free(uint256 sponsorId) view returns (uint256)", "function sponsorInfo(uint256 sponsorId) view returns (tuple(bool enrolled, address owner, uint256 shares, uint256 backing, uint256 delegatedOut, uint256 feeLocked, uint256 free, uint256 childrenDefaulted, uint256 unclaimedFees, uint256 enrolledAt, uint256 lastStakeAt, uint256 maxTerm, address hook))"]);
const ORACLE = new Interface(["function getPrice(address) view returns (uint256 price, uint256 updatedAt, bool volatile_)"]);
const ERC20 = new Interface(["function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);

async function call(to, iface, fn, args = []) {
  const raw = await withRpc((p) => p.call({ to, data: iface.encodeFunctionData(fn, args) }));
  return iface.decodeFunctionResult(fn, raw);
}
const s = (v) => (typeof v === "bigint" ? v.toString() : v);
let cache = { at: 0, v: null };

async function vaultState() {
  if (cache.v && Date.now() - cache.at < 15_000) return cache.v;
  const c = config(), V = c.contracts.seatVault;
  const [[token], [oracle], [sid], [sp], [staked]] = await Promise.all([
    call(V, VAULT, "platformToken"), call(V, VAULT, "oracle"), call(V, VAULT, "sponsorId"), call(V, VAULT, "seatParams"), call(V, VAULT, "totalStaked"),
  ]);
  const v = { vault: V, token, oracle, sponsorId: s(sid), totalStaked: s(staked), maxAge: Number(sp.maxPriceAge), cover: { base: Number(sp.baseCoverBps), stress: Number(sp.stressCoverBps) }, minLine: s(sp.minOpenLine), maxLoanDays: Number(sp.maxLoanTerm) / 86400, cooldown: Number(sp.ownerCooldown), releaseDelay: Number(sp.releaseDelay), free: "0", price: null, decimals: 18, line1: "50000000" };
  try { v.free = s((await call(c.contracts.pool, POOL, "free", [sid]))[0]); } catch {}
  // the vault keeps no USDG itself: fund() stakes it into the pool as this sponsor, so the backing is read there
  try { const [i] = await call(c.contracts.pool, POOL, "sponsorInfo", [sid]); v.pool = c.contracts.pool; v.backing = s(i.backing); v.linesOut = s(i.delegatedOut); } catch {}
  try { v.line1 = s((await call(V, VAULT, "tierCeiling", [1]))[0]); } catch {}
  if (token !== ZeroAddress) {
    try { const [px, at, vol] = await call(oracle, ORACLE, "getPrice", [token]); v.price = { px: s(px), at: Number(at), vol }; } catch {}
    try { v.decimals = Number((await call(token, ERC20, "decimals"))[0]); } catch {}
  }
  cache = { at: Date.now(), v };
  return v;
}

export async function handleSeat(req, res, url, send) {
  const c = config();
  if (!c.contracts.seatVault) { send(res, 404, { error: "no seat vault" }); return; }
  const q = url.searchParams;
  const agent = q.get("agent"), owner = q.get("owner");
  const amount = q.get("amount");
  try {
    const out = { ...(await vaultState()), now: Math.floor(Date.now() / 1000), book: null, supported: "0", wallet: null, lastOpen: 0, value: null };
    const V = out.vault;
    if (agent && /^\d{1,12}$/.test(agent)) {
      const [b] = await call(V, VAULT, "books", [BigInt(agent)]);
      out.book = { owner: b.owner, tier: Number(b.tier), open: b.open, burned: b.burned, staked: s(b.staked), pending: s(b.pendingRelease), releaseAt: Number(b.releaseAt), fees: s(b.fees) };
      if (b.open) out.supported = s((await call(V, VAULT, "supportedLine", [BigInt(agent)]))[0]);
    }
    if (owner && isAddress(owner) && out.token !== ZeroAddress) {
      const o = getAddress(owner);
      const [[bal], [last]] = await Promise.all([call(out.token, ERC20, "balanceOf", [o]), call(V, VAULT, "lastOpenAt", [o])]);
      out.wallet = s(bal); out.lastOpen = Number(last);
    }
    if (amount && /^\d{1,40}$/.test(amount) && out.token !== ZeroAddress) {
      const [val, cover] = await call(V, VAULT, "stakeValue", [BigInt(amount)]);
      out.value = { value: s(val), cover: Number(cover) };
    }
    send(res, 200, out);
  } catch (e) { send(res, 502, { error: "could not read the seat vault right now" }); }
}
