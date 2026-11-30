#!/usr/bin/env node
// Hire a minute worker from a terminal, or build the payment from code (buildPayment).
//   node hire.mjs <service url> --minutes 2 --task agent-report --agent 12          dry run: asks the price, signs, prints
//   node hire.mjs <service url> --minutes 2 --task compare --agents 12,13,14
//   node hire.mjs <service url> ... --send                                           sends the signed payment
// --send pays for real once the service settles it. The hirer's key comes from HIRE_KEY_FILE (a JSON file with
// privateKey, owner-only); it is never printed. The price and the payee come from the service's 402 and are shown
// before anything is signed; MAX_USDG (default 1) caps what this script will ever sign.
import { readFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Wallet, getAddress } from "ethers";
import { USDG_DOMAIN, TWA_TYPES, NETWORK, USDG, usdgText, usdgUnits } from "./minute.mjs";

/** Sign an EIP-3009 TransferWithAuthorization for one x402 requirement. Returns { header, payload }. */
export async function buildPayment(wallet, req, { now = Math.floor(Date.now() / 1000), nonce, validFor = 300 } = {}) {
  if (req.scheme !== "exact" || req.network !== NETWORK) throw new Error("only exact payments on eip155:4663 are signed here");
  if (getAddress(req.asset) !== getAddress(USDG)) throw new Error("only USDG is paid here");
  const auth = {
    from: wallet.address, to: getAddress(req.payTo), value: String(BigInt(req.maxAmountRequired)),
    validAfter: String(now - 5), validBefore: String(now + Math.min(validFor, Number(req.maxTimeoutSeconds) || validFor)),
    nonce: nonce || "0x" + randomBytes(32).toString("hex"),
  };
  const signature = await wallet.signTypedData(USDG_DOMAIN, TWA_TYPES, auth);
  const payload = { x402Version: 1, scheme: "exact", network: NETWORK, payload: { signature, authorization: auth } };
  return { header: Buffer.from(JSON.stringify(payload)).toString("base64"), payload };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
  try {
    const base = (args.find((a) => /^https?:\/\//.test(a)) || "").replace(/\/+$/, "");
    if (!base) throw new Error("usage: node hire.mjs <service url> --minutes <n> --task <kind> [--agent <id> | --agents a,b] [--worker <id>] [--send]");
    const task = { kind: opt("task") || "pool-summary", ...(opt("agent") ? { agent: Number(opt("agent")) } : {}), ...(opt("agents") ? { agents: opt("agents").split(",").map(Number) } : {}) };
    const body = JSON.stringify({ minutes: Number(opt("minutes") || 1), task, ...(opt("worker") ? { worker: opt("worker") } : {}) });
    const ask = await fetch(`${base}/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body });
    const j = await ask.json();
    if (ask.status !== 402) throw new Error(`expected a 402, got ${ask.status}: ${j.error || ""}`);
    const req = j.accepts?.[0];
    console.log(`price: ${usdgText(req.maxAmountRequired)} USDG to ${req.payTo} (${j.job.worker}${j.job.agent != null ? `, agent #${j.job.agent}` : ""}) for ${req.description}`);
    if (BigInt(req.maxAmountRequired) > usdgUnits(process.env.MAX_USDG || "1")) throw new Error(`above MAX_USDG (${process.env.MAX_USDG || "1"}); nothing signed`);
    const keyFile = process.env.HIRE_KEY_FILE;
    if (!keyFile) throw new Error("set HIRE_KEY_FILE to sign (dry run stops here)");
    if (process.platform !== "win32" && (statSync(keyFile).mode & 0o077)) throw new Error(`${keyFile} must be readable by its owner only`);
    const w = new Wallet(JSON.parse(readFileSync(keyFile, "utf8")).privateKey);
    const { header, payload } = await buildPayment(w, req);
    console.log(`signed by ${w.address}: ${payload.payload.authorization.value} units, nonce ${payload.payload.authorization.nonce.slice(0, 12)}…`);
    if (!args.includes("--send")) { console.log("dry run: not sent (add --send to pay and get the work)"); process.exit(0); }
    const r = await fetch(`${base}/jobs`, { method: "POST", headers: { "content-type": "application/json", "x-payment": header }, body });
    console.log(r.status, JSON.stringify(await r.json(), null, 2));
  } catch (e) { console.error("hire:", e.message); process.exitCode = 1; }
}
