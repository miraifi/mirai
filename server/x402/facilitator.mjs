// MIRAI's x402 facilitator: the "exact" scheme on eip155:4663, USDG by EIP-3009 transferWithAuthorization.
// /verify checks a payment without moving anything; /settle sends it from a gas wallet and answers success only
// when USDG itself logged the payer's AuthorizationUsed and the exact Transfer to the seller.
//
// The gas wallet is read once, from FACILITATOR_KEY_FILE (a JSON file { address, privateKey }). Without it, /verify
// works and /settle answers 503. The key is never logged, echoed or written anywhere.
import { readFileSync } from "node:fs";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { Wallet, NonceManager, Interface, getAddress, isAddress, zeroPadValue, ZeroAddress, formatEther } from "ethers";
import { USDG, USDG_ABI, NETWORK, TOPICS, sameAddress, nowSeconds, toAtomic, USDG_ERRORS } from "../../packages/x402/src/usdg.mjs";
import { readPayment, canonicalNetwork } from "../../packages/x402/src/wire.mjs";
import { recoverAuthorizer, authorizationShapeProblem, isEoaSignature, splitSignature } from "../../packages/x402/src/authorization.mjs";

const IFACE = new Interface(USDG_ABI);
const SIM_FROM = "0x000000000000000000000000000000000000dEaD";
const pad = (a) => zeroPadValue(String(a).toLowerCase(), 32);
const envAmount = (k, d) => { try { return process.env[k] ? toAtomic(process.env[k]) : toAtomic(d); } catch { return toAtomic(d); } };
const envInt = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== "" && process.env[k] != null ? Number(process.env[k]) : d);

export function defaultLimits() {
  return {
    minAmount: envAmount("X402_MIN_AMOUNT", "0.001"),     // smaller payments are refused: dust only spends our gas
    maxAmount: envAmount("X402_MAX_AMOUNT", "1000"),
    minValidSeconds: 6,                                   // validBefore must leave time for the transaction to land
    settlesPerDay: envInt("X402_SETTLES_PER_DAY", 1000),  // bounds the gas the wallet can spend in a day
    settlesPerPayerPerDay: envInt("X402_SETTLES_PER_PAYER", 100),
    settlesPerPayToPerDay: envInt("X402_SETTLES_PER_PAYTO", 300),
    receiptWaitMs: envInt("X402_RECEIPT_WAIT_MS", 30_000),
  };
}

export function loadGasWallet(path, log = console) {
  if (!path) return null;
  let j;
  try { j = JSON.parse(readFileSync(path, "utf8")); } catch { log.warn("[x402] FACILITATOR_KEY_FILE is not readable JSON; settlement is off"); return null; }
  try {
    const w = new Wallet(String(j.privateKey || ""));
    if (!isAddress(j.address) || !sameAddress(w.address, j.address)) { log.warn("[x402] FACILITATOR_KEY_FILE: the key does not match its address; settlement is off"); return null; }
    return w;
  } catch { log.warn("[x402] FACILITATOR_KEY_FILE holds no usable key; settlement is off"); return null; }
}

const fail = (invalidReason, invalidMessage, payer = "") => ({ isValid: false, invalidReason, invalidMessage, payer });

// Pull a request apart. Returns { error } or the parsed pieces.
export function parseRequest(body) {
  if (!body || typeof body !== "object") return { error: fail("invalid_payload", "the body must be a JSON object") };
  const payment = body.paymentPayload, req = body.paymentRequirements;
  if (!payment || typeof payment !== "object") return { error: fail("invalid_payload", "paymentPayload is missing") };
  if (!req || typeof req !== "object") return { error: fail("invalid_payment_requirements", "paymentRequirements is missing") };
  const p = readPayment(payment);
  if (!p) return { error: fail("invalid_payload", "paymentPayload.payload is missing") };
  const version = Number(body.x402Version ?? payment.x402Version);
  if (![1, 2].includes(version) || p.x402Version !== version) return { error: fail("invalid_x402_version", "x402Version 1 or 2, the same in the body and the payment") };
  const shape = authorizationShapeProblem(p.authorization);
  const payer = isAddress(p.authorization?.from) ? getAddress(p.authorization.from) : "";
  if (shape) return { error: fail("invalid_payload", shape, payer) };
  if (!isEoaSignature(p.signature)) return { error: fail("invalid_exact_evm_payload_signature", "a 65-byte EOA signature is expected", payer) };
  const a = p.authorization;
  const auth = { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: String(a.nonce).toLowerCase() };
  return { version, p, req, auth, signature: p.signature, payer, key: `${auth.from.toLowerCase()}:${auth.nonce}` };
}

// Everything that can be judged without the chain.
export function staticProblem(x, limits, now = nowSeconds()) {
  const { p, req, auth, payer } = x;
  if (p.scheme !== "exact" || req.scheme !== "exact") return fail("invalid_scheme", "only the exact scheme", payer);
  if (canonicalNetwork(req.network) !== NETWORK || p.network !== NETWORK) return fail("invalid_network", `only ${NETWORK}`, payer);
  if (!sameAddress(req.asset, USDG.address)) return fail("invalid_payment_requirements", `the asset must be USDG ${USDG.address}`, payer);
  const amountStr = String(req.amount ?? req.maxAmountRequired ?? "");
  if (!/^\d{1,78}$/.test(amountStr)) return fail("invalid_payment_requirements", "the amount must be an integer of USDG base units", payer);
  const amount = BigInt(amountStr);
  if (amount < limits.minAmount || amount > limits.maxAmount) return fail("invalid_payment_requirements", `this facilitator settles ${limits.minAmount} to ${limits.maxAmount} base units (6 decimals)`, payer);
  if (!isAddress(req.payTo) || sameAddress(req.payTo, ZeroAddress) || sameAddress(req.payTo, USDG.address)) return fail("invalid_payment_requirements", "payTo must be a plain address", payer);
  if (p.accepted) {
    const acc = p.accepted;
    if (String(acc.amount ?? acc.maxAmountRequired) !== amountStr || !sameAddress(acc.payTo, req.payTo) || !sameAddress(acc.asset, req.asset)) return fail("invalid_payload", "the payment was made for other terms than these requirements", payer);
  }
  if (!sameAddress(auth.to, req.payTo)) return fail("invalid_exact_evm_payload_recipient_mismatch", "the authorization pays another address than payTo", payer);
  if (auth.value !== amount) return fail("invalid_exact_evm_payload_authorization_value", "the authorization's value must equal the amount", payer);
  if (sameAddress(auth.from, auth.to)) return fail("invalid_payload", "payer and payee are the same address", payer);
  if (auth.validAfter > BigInt(now)) return fail("invalid_exact_evm_payload_authorization_valid_after", "the authorization is not valid yet", payer);
  if (auth.validBefore < BigInt(now + limits.minValidSeconds)) return fail("invalid_exact_evm_payload_authorization_valid_before", "the authorization has expired or expires too soon", payer);
  let signer = "";
  try { signer = recoverAuthorizer({ ...auth, value: auth.value.toString(), validAfter: auth.validAfter.toString(), validBefore: auth.validBefore.toString() }, x.signature); } catch {}
  if (!sameAddress(signer, auth.from)) return fail("invalid_exact_evm_payload_signature", "the signature is not the payer's, for USDG's EIP-712 domain", payer);
  return null;
}

// USDG's own logs decide: the payer's AuthorizationUsed for this nonce and the exact Transfer to payTo. A transaction
// that succeeded is not proof of payment on its own.
export function judgeReceipt(receipt, auth) {
  if (!receipt || receipt.status !== 1) return "reverted";
  const logs = receipt.logs.filter((l) => sameAddress(l.address, USDG.address));
  const nonce = String(auth.nonce).toLowerCase();
  const used = logs.some((l) => l.topics[0] === TOPICS.AuthorizationUsed && l.topics[1] === pad(auth.from) && l.topics[2] === nonce);
  const moved = logs.some((l) => l.topics[0] === TOPICS.Transfer && l.topics[1] === pad(auth.from) && l.topics[2] === pad(auth.to) && BigInt(l.data) === BigInt(auth.value));
  return used && moved ? "moved" : "moved_nothing";
}

const calldata = (x) => {
  const { v, r, s } = splitSignature(x.signature);
  const a = x.auth;
  return IFACE.encodeFunctionData("transferWithAuthorization", [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, v, r, s]);
};
const revertOf = (e) => {
  const data = e?.data || e?.info?.error?.data || e?.error?.data || "";
  return USDG_ERRORS[String(data).slice(0, 10).toLowerCase()] || "";
};

/**
 * @param {{ chain: { read: Function, sendProvider: Function }, keyFile?: string, wallet?: import("ethers").Wallet,
 *           dataDir?: string, limits?: object, now?: () => number, log?: Console }} o
 */
export function createFacilitator(o) {
  const chain = o.chain;
  const limits = { ...defaultLimits(), ...(o.limits || {}) };
  const now = o.now || nowSeconds;
  const log = o.log || console;
  const wallet = o.wallet || loadGasWallet(o.keyFile, log);
  const FILE = o.dataDir ? join(o.dataDir, "x402-facilitator.json") : "";
  const settled = new Map();   // key → { state: "pending"|"done"|"failed", tx, at, payTo, amount }
  let day = { n: 0, total: 0, ok: 0, payer: {}, payTo: {} };
  let sender = null;   // one nonce manager for the gas wallet: settlements go out one at a time, nonces counted here
  const senderFor = (provider) => (sender && sender.provider === provider ? sender : (sender = new NonceManager(wallet.connect(provider))));
  let queue = Promise.resolve();
  const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

  let saveTimer = null;
  const save = () => {
    if (!FILE || saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const keep = [...settled.entries()].slice(-3000);
      await writeFile(FILE + ".tmp", JSON.stringify({ v: 1, settled: keep, day })).then(() => rename(FILE + ".tmp", FILE)).catch((e) => console.warn("[x402] could not save:", e.message));
    }, 500);
    saveTimer.unref?.();
  };
  const ready = (async () => {
    if (!FILE) return;
    try {
      const j = JSON.parse(await readFile(FILE, "utf8"));
      for (const [k, v] of j.settled || []) settled.set(k, v);
      if (j.day) day = j.day;
    } catch {}
  })();

  const rollDay = () => { const n = Math.floor(now() / 86400); if (day.n !== n) day = { n, total: 0, ok: 0, payer: {}, payTo: {} }; };

  async function chainProblem(x) {
    const { auth, payer } = x;
    const read = (data) => chain.read((p) => p.call({ to: USDG.address, data }));
    try {
      const [used] = IFACE.decodeFunctionResult("authorizationState", await read(IFACE.encodeFunctionData("authorizationState", [auth.from, auth.nonce])));
      if (used) return fail("invalid_transaction_state", "this authorization was already used", payer);
      const [bal] = IFACE.decodeFunctionResult("balanceOf", await read(IFACE.encodeFunctionData("balanceOf", [auth.from])));
      if (bal < auth.value) return fail("insufficient_funds", "the payer's USDG balance is below the amount", payer);
    } catch (e) { return fail("unexpected_verify_error", "the chain could not be read; try again", payer); }
    try {
      await chain.read((p) => p.call({ to: USDG.address, data: calldata(x), from: wallet ? wallet.address : SIM_FROM }));
    } catch (e) {
      const name = revertOf(e);
      if (name === "InsufficientFunds") return fail("insufficient_funds", "USDG would refuse: insufficient funds", payer);
      if (name === "InvalidSignature") return fail("invalid_exact_evm_payload_signature", "USDG would refuse the signature", payer);
      if (name === "AuthorizationExpired") return fail("invalid_exact_evm_payload_authorization_valid_before", "USDG says the authorization expired", payer);
      if (name === "AuthorizationNotYetValid") return fail("invalid_exact_evm_payload_authorization_valid_after", "USDG says the authorization is not valid yet", payer);
      if (name === "AuthorizationAlreadyUsed") return fail("invalid_transaction_state", "this authorization was already used", payer);
      if (e?.code === "CALL_EXCEPTION" || /revert/i.test(e?.shortMessage || e?.message || "")) return fail("invalid_transaction_state", `USDG would revert this transfer${name ? ` (${name})` : ""}`, payer);
      return fail("unexpected_verify_error", "the transfer could not be simulated; try again", payer);
    }
    return null;
  }

  async function verifyParsed(x) {
    const s = staticProblem(x, limits, now());
    if (s) return s;
    const c = await chainProblem(x);
    if (c) return c;
    return { isValid: true, payer: x.payer };
  }

  async function verify(body) {
    const x = parseRequest(body);
    if (x.error) return x.error;
    return verifyParsed(x);
  }

  async function waitReceipt(provider, hash) {
    const until = Date.now() + limits.receiptWaitMs;
    for (;;) {
      const r = await provider.getTransactionReceipt(hash).catch(() => null);
      if (r) return r;
      if (Date.now() > until) return null;
      await new Promise((ok) => setTimeout(ok, 700));
    }
  }

  const answer = (x, success, errorReason, errorMessage, transaction = "") => ({ success, ...(success ? {} : { errorReason, errorMessage }), payer: x.payer || "", transaction, network: NETWORK });

  async function finish(x, rec, receipt) {
    const verdict = judgeReceipt(receipt, x.auth);
    if (verdict === "moved") {
      Object.assign(rec, { state: "done", block: receipt.blockNumber });
      rollDay(); day.ok++; save();
      return { status: 200, body: answer(x, true, "", "", rec.tx) };
    }
    if (verdict === "reverted") {
      settled.delete(x.key); save();   // the authorization was not consumed; the seller may try again
      return { status: 200, body: answer(x, false, "transaction_reverted", "the settlement transaction reverted; nothing moved", rec.tx) };
    }
    Object.assign(rec, { state: "failed" }); save();
    return { status: 200, body: answer(x, false, "settlement_moved_nothing", "the transaction landed but USDG logged no transfer for this authorization (it was used or cancelled elsewhere)", rec.tx) };
  }

  async function settle(body) {
    await ready;
    const x = parseRequest(body);
    if (x.error) return { status: 200, body: { success: false, errorReason: x.error.invalidReason, errorMessage: x.error.invalidMessage, payer: x.error.payer || "", transaction: "", network: NETWORK } };
    if (!wallet) return { status: 503, body: answer(x, false, "settlement_unavailable", "this facilitator has no gas wallet configured: /verify works, /settle does not") };
    return serial(async () => {
      const prior = settled.get(x.key);
      const provider = chain.sendProvider();
      if (prior?.state === "done") return { status: 200, body: answer(x, false, "invalid_transaction_state", "this authorization was already settled once", prior.tx) };
      if (prior?.state === "failed") return { status: 200, body: answer(x, false, "settlement_moved_nothing", "this authorization was sent once and moved nothing", prior.tx) };
      if (prior?.state === "pending") {
        const r = await waitReceipt(provider, prior.tx);
        if (!r) return { status: 200, body: answer(x, false, "settlement_pending", "the settlement is sent and not mined yet; ask again", prior.tx) };
        return finish(x, prior, r);
      }
      const v = await verifyParsed(x);
      if (!v.isValid) return { status: 200, body: answer(x, false, v.invalidReason, v.invalidMessage) };
      rollDay();
      const toLc = x.auth.to.toLowerCase(), fromLc = x.auth.from.toLowerCase();
      if (day.total >= limits.settlesPerDay || (day.payer[fromLc] || 0) >= limits.settlesPerPayerPerDay || (day.payTo[toLc] || 0) >= limits.settlesPerPayToPerDay) {
        return { status: 429, body: answer(x, false, "rate_limited", "the facilitator's settlement budget for today is used up for this payer, seller or in all") };
      }
      let sent;
      try {
        const signer = senderFor(provider);
        const data = calldata(x);
        const gas = await provider.estimateGas({ from: wallet.address, to: USDG.address, data });
        const tx = { to: USDG.address, data, gasLimit: (gas * 12n) / 10n + 10_000n };
        try { sent = await signer.sendTransaction(tx); }
        catch (e) {
          // the wallet's nonce moved under us (another sender, a dropped transaction): count again and try once more
          if (e?.code !== "NONCE_EXPIRED" && !/nonce/i.test(e?.shortMessage || e?.message || "")) throw e;
          signer.reset();
          sent = await signer.sendTransaction(tx);
        }
      } catch (e) {
        sender?.reset();
        log.warn("[x402] settle send failed:", e?.shortMessage || e?.code || "error");
        return { status: 200, body: answer(x, false, "unexpected_settle_error", "the settlement could not be sent; nothing moved") };
      }
      day.total++; day.payer[fromLc] = (day.payer[fromLc] || 0) + 1; day.payTo[toLc] = (day.payTo[toLc] || 0) + 1;
      const rec = { state: "pending", tx: sent.hash, at: now(), payTo: x.auth.to, amount: x.auth.value.toString() };
      settled.set(x.key, rec); save();
      const r = await waitReceipt(provider, sent.hash);
      if (!r) return { status: 200, body: answer(x, false, "settlement_pending", "the settlement is sent and not mined yet; ask again with the same payment", sent.hash) };
      return finish(x, rec, r);
    });
  }

  function supported() {
    const extra = { asset: USDG.address, name: USDG.name, version: USDG.version, decimals: USDG.decimals, assetTransferMethod: "eip3009", minAmount: limits.minAmount.toString(), maxAmount: limits.maxAmount.toString() };
    return {
      kinds: [
        { x402Version: 2, scheme: "exact", network: NETWORK, extra },
        { x402Version: 1, scheme: "exact", network: NETWORK, extra },
        { x402Version: 1, scheme: "exact", network: "robinhood", extra },
      ],
      extensions: [],
      signers: wallet ? { [NETWORK]: [wallet.address] } : {},
    };
  }

  async function health() {
    await ready;
    rollDay();
    let gas = null;
    if (wallet) { try { gas = formatEther(await chain.read((p) => p.getBalance(wallet.address))); } catch {} }
    return {
      ok: true, network: NETWORK, asset: USDG.address, scheme: "exact", transferMethod: "eip3009",
      verify: true, settle: Boolean(wallet), signer: wallet ? wallet.address : null, gasBalanceEth: gas,
      limits: { minAmount: limits.minAmount.toString(), maxAmount: limits.maxAmount.toString(), settlesPerDay: limits.settlesPerDay, settlesPerPayerPerDay: limits.settlesPerPayerPerDay, settlesPerPayToPerDay: limits.settlesPerPayToPerDay },
      today: { sent: day.total, settled: day.ok },
    };
  }

  return { verify, settle, supported, health, hasSigner: Boolean(wallet), signer: wallet ? wallet.address : null, limits, ready };
}
