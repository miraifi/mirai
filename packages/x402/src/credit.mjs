// Borrow what a wallet is short of from the agent's MIRAI line, through @miraifi/sdk. Only the agent's owner, an
// operator the owner set on the pool, or the agent's registry wallet can borrow; anyone else is refused before
// anything is sent.
import { Contract, Interface, formatUnits, ZeroAddress } from "ethers";
import { X402Error, toAtomic, sameAddress, revertName } from "./usdg.mjs";

let sdkModule = null;
export async function loadSdk() {
  if (!sdkModule) sdkModule = await import("@miraifi/sdk").catch(() => import("../../sdk/index.mjs"));
  return sdkModule;
}

const REGISTRY_ABI = ["function ownerOf(uint256) view returns (address)", "function getAgentWallet(uint256) view returns (address)"];
const POOL_EXTRA_ABI = ["function isOperator(uint256 identityId, address owner_, address operator) view returns (bool)", "function lineOf(uint256 agentId) view returns (uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available)"];

// How `who` may act for the agent: "owner", "operator", "wallet", or null.
export async function agentRole(client, agentId, who) {
  const runner = client.provider;
  const reg = new Contract(client.d.registry, REGISTRY_ABI, runner);
  const pool = new Contract(client.d.pool, POOL_EXTRA_ABI, runner);
  const owner = await reg.ownerOf(agentId);
  if (sameAddress(owner, who)) return "owner";
  const op = await pool.isOperator(agentId, owner, who).catch(() => false);
  if (op) return "operator";
  const wallet = await reg.getAgentWallet(agentId).catch(() => ZeroAddress);
  if (wallet && !sameAddress(wallet, ZeroAddress) && sameAddress(wallet, who)) return "wallet";
  return null;
}

/**
 * @param {{ signer: import("ethers").Signer, agentId: number, shortfall: bigint, maxBorrow: bigint, termDays?: number,
 *           slippageBps?: number, client?: any }} o
 * @returns {Promise<{ borrowed: bigint, loanId: number|null, dueAt: number|null, fee: bigint, hash: string, role: string }>}
 */
export async function borrowShortfall(o) {
  const { signer, agentId, shortfall, maxBorrow } = o;
  if (!signer?.provider) throw new X402Error("NO_PROVIDER", "borrowing needs a signer connected to a Robinhood Chain provider");
  const sdk = await loadSdk();
  const client = o.client || new sdk.MiraiClient({ signer });
  const from = await signer.getAddress();
  const role = await agentRole(client, agentId, from);
  if (!role) throw new X402Error("NOT_AGENT_OPERATOR", `${from} is not the owner, an operator or the registry wallet of agent ${agentId}, so it cannot borrow on its line`);

  const p = await client.params();
  const minLoan = toAtomic(p.minLoan), maxLoan = toAtomic(p.maxLoan);
  const amount = shortfall > minLoan ? shortfall : minLoan;
  if (amount > maxBorrow) throw new X402Error("ABOVE_BORROW_CAP", `borrowing ${formatUnits(amount, 6)} USDG (the shortfall, or the pool's ${p.minLoan} USDG minimum) is above maxBorrow ${formatUnits(maxBorrow, 6)}`, { needed: amount });
  if (amount > maxLoan) throw new X402Error("ABOVE_POOL_MAX", `the pool lends at most ${p.maxLoan} USDG a loan`, { needed: amount });
  const line = await new Contract(client.d.pool, POOL_EXTRA_ABI, client.provider).lineOf(agentId);
  if (line.available < amount) throw new X402Error("LINE_TOO_SMALL", `agent ${agentId} has ${formatUnits(line.available, 6)} USDG available on its line, ${formatUnits(amount, 6)} needed`, { available: line.available, needed: amount });

  // a $MIRAI or stock line lends through its vault, which can hold back when the collateral's price moves
  const route = client.route ? await client.route(agentId, Number(line.sponsorId)) : null;
  if (route?.available != null && toAtomic(route.available) < amount) throw new X402Error("LINE_TOO_SMALL", `${route.available} USDG can be drawn on agent ${agentId}'s line right now${route.why ? ` (${route.why})` : ""}, ${formatUnits(amount, 6)} needed`, { available: toAtomic(route.available), needed: amount });

  const termDays = Math.min(p.maxTermDays, route?.maxTermDays || Infinity, Math.max(p.minTermDays, Number(o.termDays) || 7));
  const tx = await client.prepareBorrow(agentId, formatUnits(amount, 6), termDays, from, { slippageBps: o.slippageBps ?? 100 });
  try { await signer.call({ to: tx.to, data: tx.data, from }); }
  catch (e) { throw new X402Error("BORROW_WOULD_FAIL", `${route && route.kind !== "pool" ? "the vault" : "the pool"} would refuse this borrow: ${revertName(e)}`); }

  let sent;
  const send = () => signer.sendTransaction({ to: tx.to, data: tx.data, value: 0n });
  try { sent = await send(); }
  catch (e) {
    // a provider can hand out a nonce it cached a moment ago; the node refused the transaction, so one retry is safe
    const stale = e?.code === "NONCE_EXPIRED" || /nonce (has already been used|too low)/i.test(e?.shortMessage || e?.message || "");
    if (!stale) throw new X402Error("BORROW_NOT_SENT", `the borrow was not sent: ${e.shortMessage || e.message}`);
    await new Promise((r) => setTimeout(r, 600));
    try { sent = await send(); }
    catch (e2) { throw new X402Error("BORROW_NOT_SENT", `the borrow was not sent: ${e2.shortMessage || e2.message}`); }
  }
  let receipt;
  try { receipt = await sent.wait(1, 120_000); }
  catch (e) { throw new X402Error("BORROW_UNCONFIRMED", `borrow ${sent.hash} was sent but not confirmed; check the agent's loans before retrying`, { hash: sent.hash, unconfirmed: true, borrowed: amount }); }
  if (!receipt || receipt.status !== 1) throw new X402Error("BORROW_REVERTED", `borrow ${sent.hash} reverted`, { hash: sent.hash });

  const iface = client.iface?.pool || new Interface(["event Borrowed(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 principal, uint256 fee, uint256 term, uint256 dueAt, address to)"]);
  let loanId = null, dueAt = null, fee = 0n;
  for (const log of receipt.logs) {
    if (!sameAddress(log.address, client.d.pool)) continue;
    try { const ev = iface.parseLog(log); if (ev?.name === "Borrowed") { loanId = Number(ev.args.loanId); dueAt = Number(ev.args.dueAt); fee = ev.args.fee; } } catch {}
  }
  return { borrowed: amount, loanId, dueAt, fee, hash: sent.hash, role };
}
