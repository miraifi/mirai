// node --test builder.test.mjs : the decisions, and one full pass against a mocked client.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, createBuilder } from "./builder.mjs";

const NOW = 1_800_000_000, DAY = 86400, H = 3600;
const line = (o = {}) => ({ line: 10, available: 10, owed: 0, why: "", ...o });
const loan = (o = {}) => ({ id: 7, principal: 5, fee: 0.013, status: "open", takenAt: NOW - 3 * DAY, dueAt: NOW + 5 * DAY, ...o });
const base = (o = {}) => ({ now: NOW, record: { loans: [], defaulted: false }, line: line(), balance: 1, fee: 0.013, ...o });

test("no loan, a line with room: borrow the smallest loan for 8 days", () => {
  const d = decide(base());
  assert.equal(d.action, "borrow"); assert.equal(d.amount, 5); assert.equal(d.termDays, 8);
});

test("an open loan not yet close to due: wait", () => {
  assert.equal(decide(base({ record: { loans: [loan()] } })).action, "wait");
});

test("an open loan within 12 hours of due: repay, when the wallet holds principal and fee", () => {
  const l = loan({ dueAt: NOW + 6 * H });
  assert.equal(decide(base({ record: { loans: [l] }, balance: 5.02 })).action, "repay");
  const short = decide(base({ record: { loans: [l] }, balance: 4 }));
  assert.equal(short.action, "stop"); assert.match(short.why, /add 1\.01 USDG/);
});

test("a late loan or a default stops it", () => {
  assert.equal(decide(base({ record: { loans: [loan({ dueAt: NOW - 1 })] } })).action, "stop");
  assert.equal(decide(base({ record: { loans: [], defaulted: true } })).action, "stop");
});

test("no line, a line that cannot lend, or too little room: wait", () => {
  assert.equal(decide(base({ line: line({ line: 0, available: 0 }) })).action, "wait");
  assert.equal(decide(base({ line: line({ why: "the collateral's price is old or moving fast" }) })).action, "wait");
  assert.equal(decide(base({ line: line({ available: 3 }) })).action, "wait");
});

test("caps: amount, fee, and the 7 days a matured loan needs", () => {
  assert.equal(decide(base({ amount: 30 })).action, "stop");
  assert.equal(decide(base({ fee: 0.9 })).action, "stop");
  assert.equal(decide(base({ termDays: 7 })).action, "stop"); // 7 days less 12 hours is under 7 days
  assert.equal(decide(base({ balance: 0.001 })).action, "stop");
});

test("no fee in the wallet: the reason names the next loan's fee to four places, as `need` does", () => {
  const d = decide(base({ balance: 0, fee: 0.013334 }));
  assert.equal(d.action, "stop");
  assert.match(d.why, /next loan's fee, 0\.0133 USDG, before it borrows/);
  assert.doesNotMatch(d.why, /repay on time/);
  assert.equal(Number(d.need.toFixed(4)), 0.0133);
  assert.match(decide(base({ fee: 0.013334 })).why, /fee 0\.0133 USDG/);
});

test("short mode: a 1-day loan repaid 2 hours early is allowed, but never repaid after its due time", () => {
  assert.equal(decide(base({ termDays: 1, repayBeforeHours: 2, short: true })).action, "borrow");
  assert.equal(decide(base({ termDays: 1, repayBeforeHours: 2 })).action, "stop");
  assert.equal(decide(base({ termDays: 1, repayBeforeHours: 24, short: true })).action, "stop");
});

test("one pass, dry run: prints the unsigned borrow and sends nothing", async () => {
  const sent = [], logs = [];
  const client = {
    api: { agentRecord: async () => ({ loans: [] }), check: async () => ({ defaulted: false, miraiScore: 19 }) },
    line: async () => line(), balance: async () => 1, quote: async () => ({ total: 0.013 }),
    prepareBorrow: async (a, amt, t, to) => ({ to: "0xpool", data: "0xabcdef0123", via: "seat", args: [a, amt, t, to] }),
    borrow: async () => { sent.push("borrow"); return { hash: "0x1" }; },
  };
  const b = createBuilder({ sdk: {}, client, agent: 42, wallet: { address: "0xw" }, allowTx: false, log: (m) => logs.push(m) });
  const d = await b.cycle();
  assert.equal(d.action, "borrow"); assert.deepEqual(sent, []);
  assert.ok(logs.some((m) => m.startsWith("dry run: would send seat borrow")));
});

test("one pass, live: repays the loan that is close to due", async () => {
  const sent = [];
  const client = {
    api: { agentRecord: async () => ({ loans: [loan({ dueAt: Math.floor(Date.now() / 1000) + H })] }), check: async () => ({ defaulted: false }) },
    line: async () => line({ available: 5 }), balance: async () => 6, quote: async () => ({ total: 0.013 }),
    repay: async (id) => { sent.push(id); return { hash: "0x2" }; },
  };
  const b = createBuilder({ sdk: {}, client, agent: 42, wallet: { address: "0xw" }, allowTx: true, log: () => {} });
  assert.equal((await b.cycle()).action, "repay"); assert.deepEqual(sent, [7]);
});
