#!/usr/bin/env node
// Read-only check of the facts @miraifi/x402 relies on, against Robinhood Chain mainnet: eth_call and eth_getLogs
// only, no transaction, no key. Usage:
//   node scripts/mainnet-check.mjs [--rpc <url>] [--probe <x402 url> [--post]] [--facilitator <url>]
import { JsonRpcProvider, Contract, Interface, Wallet, TypedDataEncoder, Signature, id, hexlify, randomBytes } from "ethers";
import { CHAIN_ID, RPC_URL, USDG, DOMAIN, DOMAIN_SEPARATOR, USDG_ABI, TOPICS, USDG_ERRORS, FROM_BLOCK } from "../src/usdg.mjs";
import { newAuthorization, signAuthorization } from "../src/authorization.mjs";
import { probe402 } from "../src/probe.mjs";
import { loadSdk } from "../src/credit.mjs";

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const rpc = arg("--rpc") || RPC_URL;
const p = new JsonRpcProvider(rpc, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1 });
const usdg = new Contract(USDG.address, USDG_ABI, p);
let failed = 0;
const ok = (label, detail = "") => console.log(`PASS  ${label}${detail ? `  (${detail})` : ""}`);
const bad = (label, detail = "") => { failed++; console.log(`FAIL  ${label}${detail ? `  (${detail})` : ""}`); };
const check = async (label, fn) => { try { const d = await fn(); d === false ? bad(label) : ok(label, typeof d === "string" ? d : ""); } catch (e) { bad(label, e.shortMessage || e.message); } };
const errName = (e) => USDG_ERRORS[String(e?.data || e?.info?.error?.data || "").slice(0, 10).toLowerCase()] || e?.shortMessage || "?";

await check("chain id is 4663", async () => { const c = Number(await p.send("eth_chainId", [])); if (c !== CHAIN_ID) throw new Error(`got ${c}`); return `rpc ${rpc}`; });
await check("USDG name() is \"Global Dollar\", decimals() is 6", async () => { const [n, d] = await Promise.all([usdg.name(), usdg.decimals()]); if (n !== USDG.name || Number(d) !== 6) throw new Error(`${n} / ${d}`); return `${n}, ${d}`; });
await check("DOMAIN_SEPARATOR() equals the domain { \"Global Dollar\", \"1\", 4663, USDG }", async () => {
  const onChain = await usdg.DOMAIN_SEPARATOR();
  if (onChain !== DOMAIN_SEPARATOR || TypedDataEncoder.hashDomain(DOMAIN) !== onChain) throw new Error(onChain);
  return onChain;
});
await check("TRANSFER_WITH_AUTHORIZATION_TYPEHASH() is the EIP-3009 type hash", async () => {
  const h = await usdg.TRANSFER_WITH_AUTHORIZATION_TYPEHASH();
  return h === id("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)") ? h : false;
});
await check("authorizationState(address, bytes32) answers", async () => String(await usdg.authorizationState(Wallet.createRandom().address, hexlify(randomBytes(32)))));

// a real signature from an empty fresh wallet: USDG must accept the signature and stop at the balance
const w = Wallet.createRandom();
const auth = newAuthorization({ from: w.address, to: Wallet.createRandom().address, value: 1000n, validSeconds: 300 });
const sig = Signature.from(await signAuthorization(w, auth));
const I = new Interface([
  "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)",
]);
const sim = async (data) => { try { await p.call({ to: USDG.address, data, from: "0x000000000000000000000000000000000000dEaD" }); return "no revert"; } catch (e) { return errName(e); } };
await check("transferWithAuthorization(…, v, r, s) checks our signature (stops at InsufficientFunds)", async () => {
  const r = await sim(I.encodeFunctionData("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, sig.v, sig.r, sig.s]));
  return r === "InsufficientFunds" ? r : (() => { throw new Error(r); })();
});
await check("transferWithAuthorization(…, bytes signature) exists too", async () => {
  const r = await sim(I.encodeFunctionData("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)", [auth.from, auth.to, auth.value, auth.validAfter, auth.validBefore, auth.nonce, sig.serialized]));
  return r === "InsufficientFunds" ? r : (() => { throw new Error(r); })();
});
await check("a wrong signature is refused (InvalidSignature)", async () => {
  const r = await sim(I.encodeFunctionData("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)", [auth.from, auth.to, 1001n, auth.validAfter, auth.validBefore, auth.nonce, sig.v, sig.r, sig.s]));
  return r === "InvalidSignature" ? r : (() => { throw new Error(r); })();
});

await check("x402 payments are on chain: AuthorizationUsed followed by Transfer, from USDG", async () => {
  const head = await p.getBlockNumber();
  const logs = await p.getLogs({ address: USDG.address, topics: [TOPICS.AuthorizationUsed], fromBlock: head - 99_999, toBlock: head });
  if (!logs.length) throw new Error("no AuthorizationUsed in the last 100,000 blocks");
  const rc = await p.getTransactionReceipt(logs[logs.length - 1].transactionHash);
  const i = rc.logs.findIndex((l) => l.topics[0] === TOPICS.AuthorizationUsed);
  const t = rc.logs.slice(i + 1).find((l) => l.address.toLowerCase() === USDG.address.toLowerCase() && l.topics[0] === TOPICS.Transfer && l.topics[1] === rc.logs[i].topics[1]);
  if (!t) throw new Error("no matching Transfer after AuthorizationUsed");
  return `${logs.length} in the last 100,000 blocks; head ${head}; income is read from block ${FROM_BLOCK}`;
});

await check("MIRAI pool parameters through @miraifi/sdk", async () => {
  const { MiraiClient } = await loadSdk();
  const c = new MiraiClient({ provider: p });
  const prm = await c.params();
  return `loans ${prm.minLoan}-${prm.maxLoan} USDG, ${prm.minTermDays}-${prm.maxTermDays} days`;
});
await check("ERC-8004 registry getAgentWallet(uint256) answers (payment wallets)", async () => {
  const reg = new Contract("0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", ["function getAgentWallet(uint256) view returns (address)"], p);
  return await reg.getAgentWallet(5);
});

const probeUrl = arg("--probe");
if (probeUrl) await check(`402 of ${probeUrl} (read, never paid)`, async () => {
  const r = await probe402(probeUrl, { method: process.argv.includes("--post") ? "POST" : "GET" });
  if (!r.ok) throw new Error(`${r.status} ${r.reason}`);
  return `${r.offer.usdg} USDG to ${r.offer.payTo}, x402 v${r.x402Version}`;
});
const fac = arg("--facilitator");
if (fac) await check(`facilitator ${fac}/supported lists exact USDG on eip155:4663`, async () => {
  const j = await fetch(`${fac.replace(/\/+$/, "")}/supported`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  return (j.kinds || []).some((k) => k.scheme === "exact" && k.network === "eip155:4663") ? JSON.stringify(j.signers || {}) : false;
});

p.destroy();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
