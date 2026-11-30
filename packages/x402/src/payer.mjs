// The paying side: fetch a URL, and when it answers 402, pay it in USDG on Robinhood Chain and fetch it again.
//
// What a payer promises:
//   - the price is checked against maxPerCall and the 24-hour maxPerDay before anything is signed or borrowed;
//   - one signature per call; a call the seller refuses still counts against the day until it is proven unused;
//   - with `credit`, it borrows only what the wallet is short of (at least the pool's minimum loan), never above
//     credit.maxBorrow, and only when the signer may borrow for that agent;
//   - nothing is ever sent to the seller but the signed authorization for the exact amount its 402 asked.
import { Contract } from "ethers";
import { USDG, USDG_ABI, NETWORK, X402Error, toAtomic, fromAtomic, formatUsdg, nowSeconds, sameAddress } from "./usdg.mjs";
import { HEADER, readPaymentRequired, usdgOffers, whyNoUsdg, readSettlement, buildPayment, encodeHeader } from "./wire.mjs";
import { newAuthorization, signAuthorization } from "./authorization.mjs";
import { memoryLedger, spentInWindow, prune } from "./ledger.mjs";
import { borrowShortfall } from "./credit.mjs";

/**
 * @param {{
 *   signer: import("ethers").Signer,
 *   maxPerCall?: string|number|bigint, maxPerDay?: string|number|bigint,
 *   ledger?: { load(): Promise<any[]>, save(list: any[]): Promise<void> },
 *   credit?: { agentId: number, maxBorrow: string|number|bigint, termDays?: number, slippageBps?: number, client?: any },
 *   maxValiditySeconds?: number, headerMode?: "both"|"x-payment"|"payment-signature",
 *   fetchImpl?: typeof fetch, asset?: string, domain?: object, onEvent?: (e: object) => void,
 * }} o
 */
export function createPayer(o = {}) {
  if (!o.signer) throw new X402Error("NO_SIGNER", "createPayer needs an ethers Signer");
  const cfg = {
    signer: o.signer,
    maxPerCall: toAtomic(o.maxPerCall ?? "0.10"),
    maxPerDay: toAtomic(o.maxPerDay ?? "5"),
    ledger: o.ledger || memoryLedger(),
    maxValidity: Math.max(30, Math.min(3600, Number(o.maxValiditySeconds) || 600)),
    headerMode: o.headerMode || "both",
    fetch: o.fetchImpl || globalThis.fetch,
    asset: o.asset || USDG.address,
    domain: o.domain,
    onEvent: typeof o.onEvent === "function" ? o.onEvent : () => {},
    credit: o.credit ? {
      agentId: Number(o.credit.agentId),
      maxBorrow: toAtomic(o.credit.maxBorrow ?? 0),
      termDays: o.credit.termDays ?? 7,
      slippageBps: o.credit.slippageBps,
      client: o.credit.client,
    } : null,
  };
  if (cfg.credit && !(Number.isInteger(cfg.credit.agentId) && cfg.credit.agentId >= 0)) throw new X402Error("BAD_CREDIT", "credit.agentId must be an ERC-8004 agent id");
  if (!["both", "x-payment", "payment-signature"].includes(cfg.headerMode)) throw new X402Error("BAD_OPTION", "headerMode is both, x-payment or payment-signature");

  let lock = Promise.resolve();
  const serial = (fn) => { const run = lock.then(fn, fn); lock = run.catch(() => {}); return run; };
  const address = () => cfg.signer.getAddress();
  const token = () => (cfg.signer.provider ? new Contract(cfg.asset, USDG_ABI, cfg.signer.provider) : null);

  async function update(nonce, patch) {
    await serial(async () => {
      const list = await cfg.ledger.load();
      const e = list.find((x) => x.nonce === nonce);
      if (e) Object.assign(e, patch);
      await cfg.ledger.save(list);
    });
  }
  async function release(nonce) {
    await serial(async () => { await cfg.ledger.save((await cfg.ledger.load()).filter((x) => x.nonce !== nonce)); });
  }

  // A refused authorization that has expired stops counting once the chain shows it was never used.
  async function reconcile(list, now) {
    const t = token();
    if (!t) return;
    const from = await address();
    for (const e of list.filter((x) => (x.status === "refused" || x.status === "unknown") && Number(x.validBefore) < now - 30).slice(0, 5)) {
      try { e.status = (await t.authorizationState(from, e.nonce)) ? "paid" : "void"; } catch {}
    }
  }

  function readBody(init) {
    const b = init?.body;
    if (b && typeof b === "object" && (typeof b.getReader === "function" || typeof b.pipe === "function")) {
      throw new X402Error("BODY_NOT_REPLAYABLE", "a paid request is sent twice (once unpaid, once paid), so its body must be a string, bytes or URLSearchParams, not a stream");
    }
  }

  // Read a URL's 402 and say what paying it would take. Signs nothing.
  async function quote(url, init = {}) {
    readBody(init);
    const res = await cfg.fetch(url, init);
    if (res.status !== 402) return { status: res.status, payable: false, response: res, reason: "not a 402" };
    const terms = readPaymentRequired({ headers: res.headers, bodyText: await res.text().catch(() => "") });
    if (!terms) return { status: 402, payable: false, reason: "the 402 carries no x402 terms" };
    const offers = usdgOffers(terms.accepts, { asset: cfg.asset });
    if (!offers.length) return { status: 402, payable: false, reason: whyNoUsdg(terms.accepts, { asset: cfg.asset }), terms };
    const offer = offers[0], amount = BigInt(offer.amount);
    const now = nowSeconds();
    const day = spentInWindow(await cfg.ledger.load(), now);
    return {
      status: 402, payable: amount <= cfg.maxPerCall && day + amount <= cfg.maxPerDay, offer, terms,
      price: fromAtomic(amount), amount, payTo: offer.payTo,
      caps: { perCall: fromAtomic(cfg.maxPerCall), perDay: fromAtomic(cfg.maxPerDay), spentToday: fromAtomic(day) },
    };
  }

  async function pay(url, init = {}) {
    readBody(init);
    const first = await cfg.fetch(url, init);
    if (first.status !== 402) return { response: first, paid: 0, amount: 0n, requirement: null, settlement: null };
    const terms = readPaymentRequired({ headers: first.headers, bodyText: await first.text().catch(() => "") });
    if (!terms) throw new X402Error("NOT_X402", `${url} answered 402 without x402 payment terms`);
    const offers = usdgOffers(terms.accepts, { asset: cfg.asset });
    if (!offers.length) throw new X402Error("NO_USDG_OFFER", whyNoUsdg(terms.accepts, { asset: cfg.asset }), { terms });
    const offer = offers[0];
    const amount = BigInt(offer.amount);
    if (amount > cfg.maxPerCall) throw new X402Error("ABOVE_CALL_CAP", `the seller asks ${formatUsdg(amount)} USDG, above maxPerCall ${formatUsdg(cfg.maxPerCall)}`, { amount, offer });

    const from = await address();
    if (sameAddress(from, offer.payTo)) throw new X402Error("SELF_PAYMENT", "the seller's payTo is the paying wallet itself");
    const validSeconds = Math.min(cfg.maxValidity, Math.max(10, offer.maxTimeoutSeconds || 60));   // what the seller allows, within our own bound
    const authorization = newAuthorization({ from, to: offer.payTo, value: amount, validSeconds });

    // reserve against the day before anything is borrowed or signed
    await serial(async () => {
      const now = nowSeconds();
      let list = prune(await cfg.ledger.load(), now);
      await reconcile(list, now);
      const day = spentInWindow(list, now);
      if (day + amount > cfg.maxPerDay) throw new X402Error("ABOVE_DAY_CAP", `paying ${formatUsdg(amount)} USDG would bring the last 24 hours to ${formatUsdg(day + amount)}, above maxPerDay ${formatUsdg(cfg.maxPerDay)}`, { amount, spent: day });
      list.push({ nonce: authorization.nonce, at: now, amount: amount.toString(), url: String(url).slice(0, 500), payTo: offer.payTo, validBefore: Number(authorization.validBefore), status: "pending" });
      await cfg.ledger.save(list);
    });

    let loan = null;
    try {
      const t = token();
      if (t) {
        const balance = await t.balanceOf(from);
        if (balance < amount) {
          const shortfall = amount - balance;
          if (!cfg.credit || cfg.credit.maxBorrow === 0n) throw new X402Error("INSUFFICIENT_USDG", `the wallet holds ${formatUsdg(balance)} USDG, ${formatUsdg(shortfall)} short of the price`, { shortfall, balance });
          cfg.onEvent({ type: "borrow", agentId: cfg.credit.agentId, shortfall });
          loan = await borrowShortfall({ signer: cfg.signer, agentId: cfg.credit.agentId, shortfall, maxBorrow: cfg.credit.maxBorrow, termDays: cfg.credit.termDays, slippageBps: cfg.credit.slippageBps, client: cfg.credit.client });
          const after = await t.balanceOf(from);
          if (after < amount) throw new X402Error("STILL_SHORT", `after borrowing, the wallet holds ${formatUsdg(after)} USDG, less than the price`, { loan });
        }
      }
    } catch (e) {
      await release(authorization.nonce);
      throw e;
    }

    const signature = await signAuthorization(cfg.signer, authorization, cfg.domain);
    const payment = buildPayment({ offer, authorization, signature, resource: terms.resource || undefined });
    const value = encodeHeader(payment);
    const headers = new Headers(init.headers || {});
    if (offer.x402Version === 1 || cfg.headerMode !== "payment-signature") headers.set(HEADER.payment, value);
    if (offer.x402Version !== 1 && cfg.headerMode !== "x-payment") headers.set(HEADER.signature, value);
    cfg.onEvent({ type: "sign", url: String(url), amount, payTo: offer.payTo, nonce: authorization.nonce });

    let second;
    try { second = await cfg.fetch(url, { ...init, headers }); }
    catch (e) { await update(authorization.nonce, { status: "unknown" }); throw new X402Error("PAID_REQUEST_FAILED", `the paid request failed: ${e.message}; the authorization may still be settled until it expires`, { nonce: authorization.nonce, loan }); }

    const settlement = readSettlement(second.headers);
    const result = {
      response: second, paid: fromAtomic(amount), amount, requirement: offer, x402Version: offer.x402Version, network: NETWORK,
      settlement, payer: from, payTo: offer.payTo, nonce: authorization.nonce,
      borrowed: loan ? fromAtomic(loan.borrowed) : 0, loan,
    };
    if (second.status === 402) {
      await update(authorization.nonce, { status: "refused" });
      const again = readPaymentRequired({ headers: second.headers, bodyText: await second.clone().text().catch(() => "") });
      throw new X402Error("PAYMENT_REFUSED", `the seller refused the payment${again?.error ? `: ${again.error}` : ""}`, { ...result, paid: 0 });
    }
    await update(authorization.nonce, { status: second.ok ? "paid" : "unknown", tx: settlement?.transaction || undefined });
    cfg.onEvent({ type: second.ok ? "paid" : "unknown", url: String(url), amount, tx: settlement?.transaction });
    return result;
  }

  async function spent() {
    const now = nowSeconds(), list = await cfg.ledger.load();
    return { last24h: fromAtomic(spentInWindow(list, now)), perCall: fromAtomic(cfg.maxPerCall), perDay: fromAtomic(cfg.maxPerDay), entries: list.filter((e) => e.at > now - 86400) };
  }

  return { pay, quote, spent, address };
}
