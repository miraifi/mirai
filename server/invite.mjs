// CLOSED since 21 Dec 2026 (owner's decision): the treasury opens no new $5 lines against a 5 USDG bond, so this
// server signs no new invites. Set MIRAI_INVITES=1 to sign again. Lines and bonds that exist keep working on chain.
// Invites for the treasury's first $5 line (EIP-712 "Invite" signed by the inviter key the treasury trusts).
// The owner proves ownership with one plain signature; we check the registry owner and the posted bond, then sign.
// Key: INVITE_KEY_FILE or ~/.config/mirai/invite-signer.json (chmod 600). Never in the repo, never logged.
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Wallet, verifyMessage, getAddress, isAddress, Interface } from "ethers";
import { config } from "./config.mjs";
import { withRpc } from "./chain.mjs";
import { poolAgents } from "./pool.mjs";
import { agentInfo } from "./registry.mjs";

let signer = null;
const KEY_FILE = process.env.INVITE_KEY_FILE || join(homedir(), ".config", "mirai", "invite-signer.json");
const REG = new Interface(["function ownerOf(uint256) view returns (address)"]);
const BOND = new Interface(["function hasBond(uint256) view returns (bool)"]);

export async function initInvite() {
  try { signer = new Wallet(JSON.parse(await readFile(KEY_FILE, "utf8")).privateKey); }
  catch {
    if (process.env.PUBLIC === "1") { console.warn("[invite] no signer key; invites disabled"); return; }
    const w = Wallet.createRandom();
    await mkdir(join(homedir(), ".config", "mirai"), { recursive: true });
    await writeFile(KEY_FILE, JSON.stringify({ address: w.address, privateKey: w.privateKey }), { mode: 0o600 });
    await chmod(KEY_FILE, 0o600);
    signer = new Wallet(w.privateKey);
  }
  console.log("[invite] signer", signer.address);
}
export const inviteSigner = () => signer?.address || "";

const used = new Map(); // proof → time (replay guard)
async function body(req) {
  let s = "";
  for await (const ch of req) { s += ch; if (s.length > 4096) throw new Error("too big"); }
  return JSON.parse(s || "{}");
}
const call = (to, iface, fn, args) => withRpc(async (p) => iface.decodeFunctionResult(fn, await p.call({ to, data: iface.encodeFunctionData(fn, args) }))[0]);

export async function handleInvite(req, res, send) {
  if (process.env.MIRAI_INVITES !== "1") { send(res, 410, { error: "The $5 bond line is closed to new agents. Open a line with $MIRAI or stock tokens instead: miraifi.family/app#start" }); return true; }
  const c = config();
  if (!signer || !c.contracts.treasury || !c.contracts.inviteBond) { send(res, 503, { error: "Invites open when the treasury contract is live" }); return true; }
  let b;
  try { b = await body(req); } catch { send(res, 400, { error: "bad request" }); return true; }
  const agentId = Number(b.agentId), expiry = Number(b.expiry), now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(agentId) || agentId <= 0 || !isAddress(b.owner || "") || typeof b.proof !== "string") { send(res, 400, { error: "bad request" }); return true; }
  if (!(expiry > now && expiry <= now + 900)) { send(res, 400, { error: "The signed request expired — try again" }); return true; }
  if (used.has(b.proof)) { send(res, 409, { error: "This request was already used" }); return true; }
  const owner = getAddress(b.owner);
  const msg = `MIRAI invite\nagent: ${agentId}\nowner: ${owner.toLowerCase()}\nexpiry: ${expiry}`;
  let who;
  try { who = getAddress(verifyMessage(msg, b.proof)); } catch { send(res, 400, { error: "Bad signature" }); return true; }
  if (who !== owner) { send(res, 403, { error: "The signature isn't from that wallet" }); return true; }
  try {
    const regOwner = getAddress(await call(c.contracts.registry, REG, "ownerOf", [agentId]));
    if (regOwner !== owner) { send(res, 403, { error: "That wallet doesn't own this agent" }); return true; }
    if (!(await call(c.contracts.inviteBond, BOND, "hasBond", [agentId]))) { send(res, 409, { error: "Post the 5 USDG bond first" }); return true; }
  } catch (e) { send(res, 502, { error: "Couldn't read the chain — try again" }); return true; }
  const mine = poolAgents().filter((a) => a.source === "treasury" && (agentInfo(a.id)?.owner || "").toLowerCase() === owner.toLowerCase());
  if (mine.length >= 2 && !mine.some((a) => a.id === agentId)) { send(res, 429, { error: "Each wallet gets two first lines" }); return true; }
  used.set(b.proof, now);
  for (const [k, t] of used) if (now - t > 1800) used.delete(k);
  const domain = { name: "MiraiTreasury", version: "1", chainId: c.chainId, verifyingContract: c.contracts.treasury };
  const types = { Invite: [{ name: "agentId", type: "uint256" }, { name: "owner", type: "address" }, { name: "expiry", type: "uint256" }] };
  const invite = await signer.signTypedData(domain, types, { agentId, owner, expiry });
  send(res, 200, { agentId, owner, expiry, invite });
  return true;
}
