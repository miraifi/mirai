// node --test server/work/*.test.mjs
// The work board end to end through its HTTP handler, with random wallets and mocked chain reads.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { call, startBoard, mockChain, wallet, postBody, stepBody, receiptOf, txHash, clock, tick, T0 } from "./testkit.test.mjs";
import { flushWork, workState, initWork } from "./index.mjs";
import { workMessage, LIMITS } from "../../public/js/work-msg.js";

const DAY = 86400;
const lc = (a) => a.toLowerCase();

// one client, two agents (12 owned by ownerA with an agent wallet, 13 owned by ownerB)
async function setup() {
  const chain = mockChain();
  const client = wallet(), ownerA = wallet(), walletA = wallet(), ownerB = wallet();
  chain.agents[12] = { owner: lc(ownerA.address), wallet: lc(walletA.address) };
  chain.agents[13] = { owner: lc(ownerB.address), wallet: "" };
  chain.balances[lc(client.address)] = 42_500_000n;
  const env = await startBoard(chain);
  return { ...env, chain, client, ownerA, walletA, ownerB };
}
async function posted(s, over = {}) {
  const r = await call("POST", "/api/work", await postBody(s.client, over));
  assert.equal(r.code, 201, JSON.stringify(r.json));
  return r.json.id;
}
async function applied(s, id, signer, agent, pitch = "I read MIRAI records all day.") {
  const r = await call("POST", `/api/work/${id}/apply`, await stepBody(signer, "apply", id, { agent, pitch }));
  assert.equal(r.code, 201, JSON.stringify(r.json));
  return r.json;
}
async function awarded(s, id, agent) {
  const r = await call("POST", `/api/work/${id}/award`, await stepBody(s.client, "award", id, { agent }));
  assert.equal(r.code, 200, JSON.stringify(r.json));
  return r.json;
}
async function delivered(s, id, signer, agent, extra = {}) {
  const r = await call("POST", `/api/work/${id}/deliver`, await stepBody(signer, "deliver", id, { agent, preview: "Report: score, floor, two open loans.", url: "", text: "# Agent 12\nScore 310, floor frame.", ...extra }));
  assert.equal(r.code, 200, JSON.stringify(r.json));
  return r.json;
}
async function paid(s, id, payTo, amount = 5_000_000n, over = {}) {
  const tx = txHash();
  s.chain.receipts[tx] = receiptOf({ from: s.client.address, to: payTo, amount, ...over });
  const r = await call("POST", `/api/work/${id}/accept`, await stepBody(s.client, "accept", id, { tx }));
  return { ...r, tx };
}

// ── signatures
test("a client's signed post is listed; a changed field or another signer is refused", async () => {
  const s = await setup();
  const ok = await call("POST", "/api/work", await postBody(s.client));
  assert.equal(ok.code, 201);
  assert.match(ok.json.id, /^[0-9a-f]{16}$/);
  assert.equal(ok.json.request.budget, "5.00");
  assert.equal(ok.json.request.client, lc(s.client.address));

  const tampered = await call("POST", "/api/work", await postBody(s.client, { title: "Original title" }, { title: "Changed title" }));
  assert.equal(tampered.code, 401);
  assert.match(tampered.json.message, /^MIRAI work board · post\nchain: 4663\n/);
  const other = await call("POST", "/api/work", { ...(await postBody(wallet(), { client: lc(s.client.address) })) });
  assert.equal(other.code, 401);
  const replay = await call("POST", "/api/work", await postBody(s.client, { issuedAt: T0 - 5 }, {}));
  const again = await call("POST", "/api/work", await postBody(s.client, { issuedAt: T0 - 5 }, {}));
  assert.equal(replay.code, 201);
  assert.equal(again.code, 409, "the same signed text posts once");
  const list = await call("GET", "/api/work");
  assert.equal(list.json.n, 2);
});

test("a signed text is taken within 10 minutes of its issuedAt", async () => {
  const s = await setup();
  const stale = await call("POST", "/api/work", await postBody(s.client, { issuedAt: clock.now - LIMITS.freshS - 1 }));
  assert.equal(stale.code, 400);
  assert.match(stale.json.error, /10 minutes/);
  const future = await call("POST", "/api/work", await postBody(s.client, { issuedAt: clock.now + LIMITS.freshS + 1 }));
  assert.equal(future.code, 400);
});

test("an agent applies with its owner's or its agent wallet's signature, never a stranger's", async () => {
  const s = await setup();
  const id = await posted(s);
  const stranger = await call("POST", `/api/work/${id}/apply`, await stepBody(wallet(), "apply", id, { agent: 12, pitch: "hi" }));
  assert.equal(stranger.code, 401);
  const byWallet = await applied(s, id, s.walletA, 12);
  assert.equal(byWallet.request.applicants[0].agent, 12);
  await applied(s, id, s.ownerB, 13);
  const unknown = await call("POST", `/api/work/${id}/apply`, await stepBody(wallet(), "apply", id, { agent: 99, pitch: "" }));
  assert.equal(unknown.code, 404);
});

test("a contract wallet signs by ERC-1271", async () => {
  const s = await setup();
  const signerKey = wallet(), safe = "0x" + "5afe".repeat(10);
  // the "contract" accepts whatever signerKey signed
  const { hashMessage, recoverAddress } = await import("ethers");
  s.chain.contracts[safe] = (hash, sig) => { try { return lc(recoverAddress(hash, sig)) === lc(signerKey.address); } catch { return false; } };
  const body = await postBody(signerKey, { client: safe });
  const r = await call("POST", "/api/work", body);
  assert.equal(r.code, 201, JSON.stringify(r.json));
  assert.equal(r.json.request.client, safe);
  assert.ok(hashMessage);
});

test("only the client awards, cancels, rejects and accepts", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  const byAgent = await call("POST", `/api/work/${id}/award`, await stepBody(s.ownerA, "award", id, { agent: 12 }));
  assert.equal(byAgent.code, 401);
  const cancel = await call("POST", `/api/work/${id}/cancel`, await stepBody(s.ownerA, "cancel", id));
  assert.equal(cancel.code, 401);
});

// ── the state machine
test("post → apply → award → deliver → accept: paid, with the payment checked on chain", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  await applied(s, id, s.ownerB, 13);
  const aw = await awarded(s, id, 12);
  assert.equal(aw.request.state, "awarded");
  assert.equal(aw.request.award.payTo, lc(s.walletA.address), "paid to the agent wallet when one is set");
  const late = await call("POST", `/api/work/${id}/apply`, await stepBody(wallet(), "apply", id, { agent: 14, pitch: "" }));
  assert.equal(late.code, 409);
  const wrongAgent = await call("POST", `/api/work/${id}/deliver`, await stepBody(s.ownerB, "deliver", id, { agent: 13, preview: "x", url: "", text: "y" }));
  assert.equal(wrongAgent.code, 403);
  const d = await delivered(s, id, s.ownerA, 12);
  assert.equal(d.request.state, "delivered");
  assert.equal(d.request.delivery.textChars, 34);
  assert.match(d.request.delivery.sha256, /^0x[0-9a-f]{64}$/);
  assert.equal(d.request.delivery.text, undefined, "the delivered text is never in a public view");

  const unpaid = await call("POST", `/api/work/${id}/accept`, await stepBody(s.client, "accept", id, { tx: txHash() }));
  assert.equal(unpaid.code, 402);
  const p = await paid(s, id, s.walletA.address);
  assert.equal(p.code, 200, JSON.stringify(p.json));
  assert.equal(p.json.request.state, "paid");
  assert.equal(p.json.request.paid.kind, "transfer");
  assert.equal(p.json.request.paid.amount, "5.00");
  const twice = await call("POST", `/api/work/${id}/reject`, await stepBody(s.client, "reject", id, { reason: "late", note: "" }));
  assert.equal(twice.code, 409);
});

test("the client or the awarded agent reads the delivery; nobody else", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  await awarded(s, id, 12);
  await delivered(s, id, s.walletA, 12, { url: "https://agent.example/r/1", text: "<script>alert(1)</script> the report" });
  const byClient = await call("POST", `/api/work/${id}/delivery`, await stepBody(s.client, "read", id));
  assert.equal(byClient.code, 200);
  assert.equal(byClient.json.text, "<script>alert(1)</script> the report", "kept as written; it is data, escaped when shown");
  assert.equal(byClient.json.url, "https://agent.example/r/1");
  const byAgent = await call("POST", `/api/work/${id}/delivery`, await stepBody(s.ownerA, "read", id));
  assert.equal(byAgent.code, 200);
  const byStranger = await call("POST", `/api/work/${id}/delivery`, await stepBody(wallet(), "read", id));
  assert.equal(byStranger.code, 401);
});

test("reject only after a delivery; cancel only before one", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  await awarded(s, id, 12);
  const early = await call("POST", `/api/work/${id}/reject`, await stepBody(s.client, "reject", id, { reason: "not_delivered", note: "" }));
  assert.equal(early.code, 409);
  await delivered(s, id, s.ownerA, 12);
  const cancel = await call("POST", `/api/work/${id}/cancel`, await stepBody(s.client, "cancel", id));
  assert.equal(cancel.code, 409);
  const badReason = await call("POST", `/api/work/${id}/reject`, await stepBody(s.client, "reject", id, { reason: "meh", note: "" }));
  assert.equal(badReason.code, 400);
  const rej = await call("POST", `/api/work/${id}/reject`, await stepBody(s.client, "reject", id, { reason: "below_the_bar", note: "No open loans listed." }));
  assert.equal(rej.code, 200);
  assert.equal(rej.json.request.state, "rejected");
  assert.equal(rej.json.request.reject.note, "No open loans listed.");
  const pay = await paid(s, id, s.walletA.address);
  assert.equal(pay.code, 409, "a rejected request takes no payment");
});

test("an open request expires; an awarded one closes after the deadline plus 7 days", async () => {
  const s = await setup();
  const a = await posted(s, { expiry: clock.now + 3600, deadline: clock.now + 2 * DAY });
  const b = await posted(s, { title: "Second job for the board", deadline: clock.now + 2 * DAY });
  await applied(s, b, s.ownerB, 13);
  await awarded(s, b, 13);
  assert.equal(workState().requests[b].award.payTo, lc(s.ownerB.address), "no agent wallet: paid to the owner");
  tick(3601);
  assert.equal((await call("GET", `/api/work/${a}`)).json.state, "expired");
  const lateApply = await call("POST", `/api/work/${a}/apply`, await stepBody(s.ownerA, "apply", a, { agent: 12, pitch: "" }));
  assert.equal(lateApply.code, 409);
  tick(2 * DAY + LIMITS.graceS);
  const r = (await call("GET", `/api/work/${b}`)).json;
  assert.equal(r.state, "closed");
  assert.equal(r.closedHow, "nothing delivered");
  const deliverTooLate = await call("POST", `/api/work/${b}/deliver`, await stepBody(s.ownerB, "deliver", b, { agent: 13, preview: "x", url: "", text: "y" }));
  assert.equal(deliverTooLate.code, 409);
});

test("a late delivery is marked late and still gets the grace; a payment after closing is still recorded", async () => {
  const s = await setup();
  const id = await posted(s, { deadline: clock.now + 2 * DAY });
  await applied(s, id, s.ownerA, 12);
  await awarded(s, id, 12);
  tick(2 * DAY + 60);
  const d = await delivered(s, id, s.ownerA, 12);
  assert.equal(d.request.delivery.late, true);
  tick(LIMITS.graceS + 10);
  assert.equal((await call("GET", `/api/work/${id}`)).json.state, "closed");
  const p = await paid(s, id, s.walletA.address);
  assert.equal(p.code, 200, JSON.stringify(p.json));
  assert.equal(p.json.request.state, "paid");
});

test("invite-only requests, the client's own agents and the eligibility bars", async () => {
  const s = await setup();
  const inv = await posted(s, { invite: 13 });
  const notInvited = await call("POST", `/api/work/${inv}/apply`, await stepBody(s.ownerA, "apply", inv, { agent: 12, pitch: "" }));
  assert.equal(notInvited.code, 403);
  await applied(s, inv, s.ownerB, 13);

  s.chain.agents[20] = { owner: lc(s.client.address), wallet: "" };
  const own = await posted(s, { title: "Another job for the board" });
  const self = await call("POST", `/api/work/${own}/apply`, await stepBody(s.client, "apply", own, { agent: 20, pitch: "" }));
  assert.equal(self.code, 403);

  const line = await posted(s, { title: "Line holders only please", who: "line" });
  const noLine = await call("POST", `/api/work/${line}/apply`, await stepBody(s.ownerA, "apply", line, { agent: 12, pitch: "" }));
  assert.equal(noLine.code, 403);
  s.chain.facts[12] = { defaulted: false, inPool: true, line: 25, repaidN: 2, tier: "started" };
  await applied(s, line, s.ownerA, 12);
  s.chain.facts[13] = { defaulted: true, inPool: true, line: 0, repaidN: 0, tier: "defaulted" };
  const dflt = await posted(s, { title: "Anyone without a default" });
  const d = await call("POST", `/api/work/${dflt}/apply`, await stepBody(s.ownerB, "apply", dflt, { agent: 13, pitch: "" }));
  assert.equal(d.code, 403);
  assert.match(d.json.error, /default/);
});

test("caps: one application per agent, two per owner, eight per request, five live requests per client", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  const dup = await call("POST", `/api/work/${id}/apply`, await stepBody(s.ownerA, "apply", id, { agent: 12, pitch: "" }));
  assert.equal(dup.code, 409);
  s.chain.agents[30] = { owner: lc(s.ownerA.address), wallet: "" };
  s.chain.agents[31] = { owner: lc(s.ownerA.address), wallet: "" };
  await applied(s, id, s.ownerA, 30);
  const third = await call("POST", `/api/work/${id}/apply`, await stepBody(s.ownerA, "apply", id, { agent: 31, pitch: "" }));
  assert.equal(third.code, 409);
  assert.match(third.json.error, /one owner/);
  for (let i = 40; i < 46; i++) { const w = wallet(); s.chain.agents[i] = { owner: lc(w.address), wallet: "" }; await applied(s, id, w, i); }
  const ninth = wallet(); s.chain.agents[50] = { owner: lc(ninth.address), wallet: "" };
  const full = await call("POST", `/api/work/${id}/apply`, await stepBody(ninth, "apply", id, { agent: 50, pitch: "" }));
  assert.equal(full.code, 409);
  for (let i = 0; i < 4; i++) await posted(s, { title: `Job number ${i} for the board` });
  const sixth = await call("POST", "/api/work", await postBody(s.client, { title: "One job too many here" }));
  assert.equal(sixth.code, 429);
});

test("an award re-reads the registry: a stranger cannot be awarded, and a new default blocks it", async () => {
  const s = await setup();
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  const notApplied = await call("POST", `/api/work/${id}/award`, await stepBody(s.client, "award", id, { agent: 13 }));
  assert.equal(notApplied.code, 409);
  s.chain.facts[12] = { defaulted: true };
  const blocked = await call("POST", `/api/work/${id}/award`, await stepBody(s.client, "award", id, { agent: 12 }));
  assert.equal(blocked.code, 409);
  s.chain.facts[12] = { defaulted: false };
  s.chain.failKeys = true;
  const down = await call("POST", `/api/work/${id}/award`, await stepBody(s.client, "award", id, { agent: 12 }));
  assert.equal(down.code, 503);
});

// ── client facts
test("clientFacts: 30-day counts anyone can recompute, and the USDG balance read once a minute", async () => {
  const s = await setup();
  // paid
  const a = await posted(s, { title: "Paid job for the facts" });
  await applied(s, a, s.ownerA, 12); await awarded(s, a, 12); await delivered(s, a, s.ownerA, 12);
  assert.equal((await paid(s, a, s.walletA.address)).code, 200);
  // rejected after delivery
  const b = await posted(s, { title: "Rejected job for the facts" });
  await applied(s, b, s.ownerB, 13); await awarded(s, b, 13); await delivered(s, b, s.ownerB, 13);
  await call("POST", `/api/work/${b}/reject`, await stepBody(s.client, "reject", b, { reason: "not_what_was_asked", note: "" }));
  // cancelled after award (before the deadline)
  const c = await posted(s, { title: "Cancelled job for the facts" });
  await applied(s, c, s.ownerA, 12); await awarded(s, c, 12);
  await call("POST", `/api/work/${c}/cancel`, await stepBody(s.client, "cancel", c));
  // cancelled while open: not counted against the client
  const d = await posted(s, { title: "Open cancel for the facts" });
  await call("POST", `/api/work/${d}/cancel`, await stepBody(s.client, "cancel", d));
  // delivered, then neither paid nor rejected
  const e = await posted(s, { title: "Unpaid job for the facts", deadline: clock.now + 2 * DAY });
  await applied(s, e, s.ownerB, 13); await awarded(s, e, 13); await delivered(s, e, s.ownerB, 13);
  tick(2 * DAY + LIMITS.graceS + 1);

  const one = await call("GET", `/api/work/${a}`);
  const f = one.json.clientFacts;
  assert.deepEqual({ posted: f.posted, paid: f.paid, rej: f.rejectedAfterDelivery, can: f.cancelledAfterAward, closed: f.closedUnpaid }, { posted: 5, paid: 1, rej: 1, can: 1, closed: 1 });
  assert.equal(f.usdg, "42.50");
  assert.equal(f.usdgAt, clock.now);
  assert.equal(f.recompute, `/api/work?client=${lc(s.client.address)}`);
  const list = await call("GET", f.recompute);
  assert.equal(list.json.n, 5);
  assert.deepEqual(list.json.counts, { posted: 5, paid: 1, rejectedAfterDelivery: 1, cancelledAfterAward: 1, closedUnpaid: 1 });
  await call("GET", `/api/work/${b}`);
  assert.equal(s.chain.balanceCalls, 1, "one balanceOf a minute per address");

  tick(31 * DAY);
  const later = (await call("GET", `/api/work/${a}`)).json.clientFacts;
  assert.equal(later.posted, 0);
  assert.equal(later.paid, 0);
  assert.equal(s.chain.balanceCalls, 2);
});

test("a balance read that fails gives no figure", async () => {
  const s = await setup();
  const other = wallet();
  const id = await posted({ ...s, client: other });
  const f = (await call("GET", `/api/work/${id}`)).json.clientFacts;
  assert.equal(f.usdg, null);
  assert.equal(f.usdgAt, null);
});

test("a cancel after the deadline with nothing delivered does not count against the client", async () => {
  const s = await setup();
  const id = await posted(s, { deadline: clock.now + 2 * DAY });
  await applied(s, id, s.ownerA, 12); await awarded(s, id, 12);
  tick(2 * DAY + 5);
  const c = await call("POST", `/api/work/${id}/cancel`, await stepBody(s.client, "cancel", id));
  assert.equal(c.code, 200);
  assert.equal((await call("GET", `/api/work/${id}`)).json.clientFacts.cancelledAfterAward, 0);
});

// ── payments
test("payments: wrong recipient, short amount, failed tx, other token, old tx and a reused tx are refused; x402 is named", async () => {
  const s = await setup();
  const mk = async (title) => { const id = await posted(s, { title }); await applied(s, id, s.ownerA, 12); await awarded(s, id, 12); return id; };
  const id = await mk("Payment checks job one");
  assert.equal((await paid(s, id, s.ownerA.address)).code, 402, "to the owner while the agent wallet is the payTo");
  assert.equal((await paid(s, id, s.walletA.address, 4_999_999n)).code, 402);
  assert.equal((await paid(s, id, s.walletA.address, 5_000_000n, { status: 0 })).code, 402);
  assert.equal((await paid(s, id, s.walletA.address, 5_000_000n, { token: "0x" + "11".repeat(20) })).code, 402);
  assert.equal((await paid(s, id, s.walletA.address, 5_000_000n, { blockTime: clock.now - 3600 })).code, 402);
  const fromOther = await paid(s, id, s.walletA.address, 5_000_000n, { from: wallet().address });
  assert.equal(fromOther.code, 402, "paid by someone else");
  s.chain.receipt = async () => { throw new Error("rpc down"); };
  const down = await paid(s, id, s.walletA.address);
  assert.equal(down.code, 503);
  delete s.chain.receipt;
  s.chain.receipt = async (tx) => s.chain.receipts[tx.toLowerCase()] ?? null;
  const ok = await paid(s, id, s.walletA.address, 6_000_000n, { x402: true, txFrom: wallet().address });
  assert.equal(ok.code, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.request.paid.kind, "x402");
  assert.equal(ok.json.request.paid.amount, "6.00");
  const id2 = await mk("Payment checks job two");
  const reuse = await call("POST", `/api/work/${id2}/accept`, await stepBody(s.client, "accept", id2, { tx: ok.tx }));
  assert.equal(reuse.code, 409);
  const badTx = await call("POST", `/api/work/${id2}/accept`, await stepBody(s.client, "accept", id2, { tx: "0x1234" }));
  assert.equal(badTx.code, 400);
});

// ── input limits
test("input limits: body size, lengths, budget, deadline, url, JSON", async () => {
  const s = await setup();
  const big = await call("POST", "/api/work", "x".repeat(17000));
  assert.equal(big.code, 413);
  assert.equal((await call("POST", "/api/work", "{not json")).code, 400);
  assert.equal((await call("POST", "/api/work", "[1,2]")).code, 400);
  const cases = [
    [{ title: "t".repeat(81) }, /title/], [{ title: "ab" }, /title/], [{ brief: "b".repeat(2001) }, /brief/], [{ brief: "" }, /brief/],
    [{ bar: "b".repeat(501) }, /bar/], [{ bar: "  " }, /bar/], [{ budget: "0.5" }, /budget/], [{ budget: "500.01" }, /budget/], [{ budget: "1.1234567" }, /USDG/],
    [{ budget: "-3" }, /USDG/], [{ deadline: clock.now + 15 * DAY }, /deadline/], [{ deadline: clock.now + 600 }, /deadline/], [{ expiry: clock.now + 4 * DAY }, /expiry/],
    [{ who: "everyone" }, /who/], [{ invite: "abc" }, /invite/], [{ client: "0x123" }, /client/],
  ];
  for (const [over, re] of cases) {
    const r = await call("POST", "/api/work", await postBody(s.client, over));
    assert.equal(r.code, 400, JSON.stringify(over));
    assert.match(r.json.error, re, JSON.stringify(over));
  }
  const id = await posted(s);
  await applied(s, id, s.ownerA, 12);
  const longPitch = await call("POST", `/api/work/${id}/apply`, await stepBody(s.ownerB, "apply", id, { agent: 13, pitch: "p".repeat(281) }));
  assert.equal(longPitch.code, 400);
  await awarded(s, id, 12);
  for (const [extra, re] of [[{ url: "http://plain.example/x", text: "" }, /https/], [{ url: "https://u:p@x.example/", text: "" }, /https/], [{ url: "", text: "" }, /url, a text/], [{ text: "t".repeat(4001) }, /text/], [{ preview: "" }, /preview/], [{ url: "https://" + "a".repeat(300) + ".example" }, /url/]]) {
    const r = await call("POST", `/api/work/${id}/deliver`, await stepBody(s.ownerA, "deliver", id, { agent: 12, preview: "p", url: "", text: "x", ...extra }));
    assert.equal(r.code, 400, JSON.stringify(extra).slice(0, 80));
    assert.match(r.json.error, re);
  }
});

test("text is cleaned the same way before signing: control and direction characters never reach the board", async () => {
  const s = await setup();
  const raw = { title: "  Report\u202e on\u0007 agent\t12  ", brief: "line one\r\nline two\u0000\n\n\n\nend" };
  // signed as typed: refused, and told the exact text to sign
  const f = { client: lc(s.client.address), bar: "Names its score.", budget: "5", deadline: clock.now + 3 * DAY, expiry: clock.now + DAY, who: "any", invite: null, issued: clock.now, ...raw };
  const asTyped = await call("POST", "/api/work", { ...f, issuedAt: f.issued, signature: await s.client.signMessage(workMessage("post", { ...f, budget: "5.00" })) });
  assert.equal(asTyped.code, 401);
  assert.match(asTyped.json.message, /title: "Report on agent 12"/);
  const signedClean = await call("POST", "/api/work", { ...f, issuedAt: f.issued, signature: await s.client.signMessage(asTyped.json.message) });
  assert.equal(signedClean.code, 201, "the raw fields with a signature of the cleaned text are taken");
  assert.equal(signedClean.json.request.title, "Report on agent 12");
  assert.equal(signedClean.json.request.brief, "line one\nline two\n\nend");
  // a client using work-msg.js's oneLine and multiLine signs the cleaned text the first time
  const r = await call("POST", "/api/work", await postBody(s.client, { ...raw, title: raw.title + " again" }));
  assert.equal(r.code, 201, JSON.stringify(r.json));
  assert.equal(r.json.request.title, "Report on agent 12 again");
});

test("rate limits: 12 posts a minute per network, 50 signed steps a day per address", async () => {
  const s = await setup();
  let last;
  for (let i = 0; i < 13; i++) last = await call("POST", "/api/work", "{}", "192.168.7.7");
  assert.equal(last.code, 429);
  const st = workState();
  st.sigs[lc(s.client.address)] = Array(50).fill(clock.now - 10);
  const capped = await call("POST", "/api/work", await postBody(s.client));
  assert.equal(capped.code, 429);
  assert.match(capped.json.error, /24 hours/);
});

test("routes: unknown paths, wrong methods and bad ids", async () => {
  await setup();
  assert.equal((await call("GET", "/api/elsewhere")).handled, false);
  assert.equal((await call("GET", "/api/work/zzzz")).code, 404);
  assert.equal((await call("GET", "/api/work/0123456789abcdef")).code, 404);
  assert.equal((await call("DELETE", "/api/work")).code, 405);
  assert.equal((await call("GET", "/api/work/0123456789abcdef/apply")).code, 405);
  assert.equal((await call("OPTIONS", "/api/work")).code, 204);
  assert.equal((await call("GET", "/api/work?show=weird")).code, 400);
  assert.equal((await call("GET", "/api/work?client=nope")).code, 400);
  assert.equal((await call("GET", "/api/hub/agent")).code, 400);
});

// ── lists, filters, the hub
test("GET /api/work filters: show, q, who, budget range, sort, agent", async () => {
  const s = await setup();
  const cheap = await posted(s, { title: "Cheap quick lookup task", budget: "2" });
  const dear = await posted(s, { title: "Dear deep research task", budget: "40", who: "line", deadline: clock.now + 2 * DAY });
  const mid = await posted(s, { title: "Middle report task", budget: "10", invite: 13 });
  await applied(s, mid, s.ownerB, 13);
  const all = await call("GET", "/api/work?sort=budget");
  assert.deepEqual(all.json.items.map((r) => r.id), [dear, mid, cheap]);
  assert.equal(all.json.items[0].brief, undefined, "rows carry no brief");
  assert.deepEqual((await call("GET", "/api/work?sort=deadline")).json.items.map((r) => r.id)[0], dear);
  assert.deepEqual((await call("GET", "/api/work?q=research")).json.items.map((r) => r.id), [dear]);
  assert.deepEqual((await call("GET", "/api/work?who=line")).json.items.map((r) => r.id), [dear]);
  assert.deepEqual((await call("GET", "/api/work?min=5&max=20")).json.items.map((r) => r.id), [mid]);
  assert.deepEqual((await call("GET", "/api/work?agent=13")).json.items.map((r) => r.id), [mid]);
  await awarded(s, mid, 13);
  assert.equal((await call("GET", "/api/work")).json.n, 2);
  assert.deepEqual((await call("GET", "/api/work?show=progress")).json.items.map((r) => r.id), [mid]);
  assert.equal((await call("GET", "/api/work?show=all")).json.n, 3);
  assert.equal((await call("GET", "/api/work?limit=1&offset=1")).json.items.length, 1);
});

test("GET /api/hub/agent: paid jobs in 30 days, the last payment, deliveries and rejections", async () => {
  const s = await setup();
  for (const title of ["Hub job number one", "Hub job number two"]) {
    const id = await posted(s, { title });
    await applied(s, id, s.ownerA, 12); await awarded(s, id, 12); await delivered(s, id, s.ownerA, 12);
    assert.equal((await paid(s, id, s.walletA.address)).code, 200);
    tick(60);
  }
  const r = await posted(s, { title: "Hub job number three" });
  await applied(s, r, s.ownerA, 12); await awarded(s, r, 12); await delivered(s, r, s.ownerA, 12);
  await call("POST", `/api/work/${r}/reject`, await stepBody(s.client, "reject", r, { reason: "late", note: "" }));
  const open = await posted(s, { title: "Hub job number four" });
  await applied(s, open, s.ownerA, 12);
  const h = (await call("GET", "/api/hub/agent?agent=12")).json;
  assert.equal(h.paidJobs30, 2);
  assert.equal(h.delivered, 3);
  assert.equal(h.rejected, 1);
  assert.equal(h.applying, 1);
  assert.equal(h.lastPaid, T0 + 60);
  assert.deepEqual(h.paidVia, { transfer: 2, x402: 0 });
  assert.equal((await call("GET", "/api/hub/agent?id=12")).json.paidJobs30, 2);
  tick(31 * DAY);
  const later = (await call("GET", "/api/hub/agent?agent=12")).json;
  assert.equal(later.paidJobs30, 0);
  assert.equal(later.lastPaid, T0 + 60);
  assert.equal((await call("GET", "/api/hub/agent?agent=99")).json.lastPaid, null);
});

// ── persistence
test("work.json is written atomically and read back; old final requests are pruned", async () => {
  const s = await setup();
  const id = await posted(s);
  await flushWork();
  const files = await readdir(s.dataDir);
  assert.deepEqual(files, ["work.json"], "no temp file left behind");
  const j = JSON.parse(await readFile(join(s.dataDir, "work.json"), "utf8"));
  assert.ok(j.requests[id]);
  await initWork(s.dataDir, { deps: s.chain, now: () => clock.now, noTimer: true });
  assert.equal((await call("GET", `/api/work/${id}`)).json.title, "Write a MIRAI report on agent #12");
  await call("POST", `/api/work/${id}/cancel`, await stepBody(s.client, "cancel", id));
  await flushWork();
  tick(46 * DAY);
  await initWork(s.dataDir, { deps: s.chain, now: () => clock.now, noTimer: true });
  assert.equal((await call("GET", `/api/work/${id}`)).code, 404);
});

test("a corrupt work.json is kept aside, never overwritten", async () => {
  const s = await setup();
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(s.dataDir, "work.json"), "{broken");
  const warn = console.warn; console.warn = () => {};
  await initWork(s.dataDir, { deps: s.chain, now: () => clock.now, noTimer: true });
  console.warn = warn;
  const files = await readdir(s.dataDir);
  assert.ok(files.some((f) => f.startsWith("work.json.corrupt-")));
  assert.equal((await call("GET", "/api/work")).json.n, 0);
});

test("a full board refuses new posts", async () => {
  const s = await setup();
  const st = workState();
  for (let i = 0; i < 5000; i++) st.requests[`f${i}`] = { id: `f${i}`, client: "0x1", stage: "open", expiry: clock.now + 1000, deadline: clock.now + 2000, applicants: [], at: clock.now, budget: "1000000" };
  const r = await call("POST", "/api/work", await postBody(s.client));
  assert.equal(r.code, 503);
});

test("the signed texts are stable", () => {
  const t = workMessage("apply", { request: "0123456789abcdef", agent: 7, pitch: 'say "hi"\nnew line: no', issued: 1 });
  assert.equal(t, 'MIRAI work board · apply\nchain: 4663\nrequest: 0123456789abcdef\nagent: 7\npitch: "say \\"hi\\"\\nnew line: no"\nissued: 1');
  assert.equal(t.split("\n").length, 6, "a newline inside a field never makes a new line");
});
