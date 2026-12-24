// builder: an open-source agent that builds its own MIRAI credit record, one small loan at a time.
// Each pass it reads its record and its line, then does at most one thing:
//   - repays its open loan once the loan is close to due (by default 12 hours before), so it is never late;
//   - with no loan open, borrows a small amount (default 5 USDG, the pool's smallest loan) for a few days (default 8);
//   - otherwise waits, and says why.
// A loan held 7 days or more and repaid on time counts as "matured" in the MIRAI Score, and the USDG-days it held count
// as "held". So the defaults keep each loan just over 7 days. The USDG it borrows stays in its wallet, so repaying needs
// only the fee on top (about 0.013 USDG for 5 USDG over 8 days at 1% a 30 days).
// It never holds more than one loan, never borrows more than `maxAmount`, refuses a fee above `maxFee`, and sends a
// transaction only when `allowTx` is on. Dry run by default: it prints the unsigned transaction instead.

export async function loadSdk() {
  try { return await import("@miraifi/sdk"); } catch { return import("../../../packages/sdk/index.mjs"); }
}

const DAY = 86400;
const HOUR = 3600;
const usd = (n) => Number(n || 0).toFixed(2);
// fees are cents or less: four places, so the text says the same number as `need` (0.0133, not 0.01)
const feeUsd = (n) => { const x = Number(n || 0); return x >= 1 || x === 0 ? x.toFixed(2) : x.toFixed(4).replace(/0+$/, ""); };
const date = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "-");
const MATURED = 7 * DAY;

/**
 * Decides one pass. Pure: give it the record, the line and the wallet's USDG, it returns what to do.
 * @returns {{ action: "stop"|"repay"|"borrow"|"wait", why: string, loan?: object, amount?: number, termDays?: number, need?: number }}
 */
export function decide({ now, record, line, balance, fee, amount = 5, termDays = 8, repayBeforeHours = 12, maxAmount = 25, maxFee = 0.5, short = false }) {
  if (!(amount > 0) || amount > maxAmount) return { action: "stop", why: `amount ${amount} is outside 0 to ${maxAmount} USDG` };
  if (record.defaulted) return { action: "stop", why: "the agent has a default on its record" };
  const open = (record.loans || []).filter((l) => l.status === "open");
  const late = open.find((l) => now > l.dueAt);
  if (late) return { action: "stop", why: `loan ${late.id} was due ${date(late.dueAt)}: repay it by hand first` };
  if (open.length) {
    const l = open.sort((a, b) => a.dueAt - b.dueAt)[0];
    const at = l.dueAt - repayBeforeHours * HOUR;
    const due = Number(l.principal) + Number(l.fee);
    if (now < at) return { action: "wait", why: `loan ${l.id} (${usd(l.principal)} USDG) is repaid from ${date(at)}`, loan: l };
    if (balance < due) return { action: "stop", why: `loan ${l.id} needs ${usd(due)} USDG and the wallet holds ${usd(balance)}: add ${usd(due - balance)} USDG`, loan: l, need: due - balance };
    return { action: "repay", why: `loan ${l.id} is due ${date(l.dueAt)}: repay ${usd(due)} USDG now`, loan: l };
  }
  if (!line || !(line.line > 0)) return { action: "wait", why: "the agent has no open line yet: open one in the app (Start)" };
  if (line.why) return { action: "wait", why: `the line cannot lend now: ${line.why}` };
  if (!(line.available >= amount)) return { action: "wait", why: `${usd(line.available)} USDG can be borrowed now, it needs ${usd(amount)}` };
  if (repayBeforeHours * HOUR >= termDays * DAY) return { action: "stop", why: `a ${termDays}-day loan cannot be repaid ${repayBeforeHours} hours early` };
  if (!short && termDays * DAY - repayBeforeHours * HOUR < MATURED) return { action: "stop", why: `with a ${termDays}-day loan repaid ${repayBeforeHours} hours early, it is held under 7 days and does not count as matured` };
  if (fee > maxFee) return { action: "stop", why: `the fee ${feeUsd(fee)} USDG is above the cap of ${usd(maxFee)}` };
  // no loan is open here: the borrowed USDG stays in the wallet, so the fee must already be there to repay in full
  if (balance < fee) return { action: "stop", why: `the wallet holds ${usd(balance)} USDG; it needs the next loan's fee, ${feeUsd(fee)} USDG, before it borrows, so it can repay in full`, need: fee - balance };
  return { action: "borrow", why: `borrow ${usd(amount)} USDG for ${termDays} days (fee ${feeUsd(fee)} USDG)`, amount, termDays };
}

/**
 * @param {{ sdk: any, agent: number, wallet: import("ethers").Wallet, apiUrl?: string, rpcUrl?: string, amount?: number,
 *   termDays?: number, repayBeforeHours?: number, maxAmount?: number, maxFee?: number, allowTx?: boolean, log?: Function,
 *   client?: any }} o
 */
export function createBuilder(o) {
  const { sdk, agent, wallet } = o;
  const log = o.log || console.log;
  const amount = o.amount ?? 5, termDays = o.termDays ?? 8, repayBeforeHours = o.repayBeforeHours ?? 12;
  const maxAmount = o.maxAmount ?? 25, maxFee = o.maxFee ?? 0.5, short = !!o.short; // short: allow loans held under 7 days (they add little to the score)
  const client = o.client || new sdk.MiraiClient({ apiUrl: o.apiUrl, rpcUrl: o.rpcUrl, signer: o.allowTx ? wallet : undefined });
  const api = client.api;

  async function state() {
    const [record, line, balance, check] = await Promise.all([api.agentRecord(agent), client.line(agent), client.balance(wallet.address), api.check(agent)]);
    const fee = line.line > 0 && line.available >= amount ? (await client.quote(agent, amount, termDays)).total : 0;
    return { now: Math.floor(Date.now() / 1000), record: { ...record, defaulted: !!check.defaulted }, line, balance, fee, score: check.miraiScore };
  }

  async function cycle() {
    const s = await state();
    const d = decide({ ...s, amount, termDays, repayBeforeHours, maxAmount, maxFee, short });
    log(`agent #${agent} · MIRAI Score ${s.score ?? "-"} · line ${usd(s.line.line)} · wallet ${usd(s.balance)} USDG · ${d.action}: ${d.why}`);
    if (d.action === "borrow") {
      if (!o.allowTx) { const tx = await client.prepareBorrow(agent, d.amount, d.termDays, wallet.address); log(`dry run: would send ${tx.via || "pool"} borrow to ${tx.to} (data ${tx.data.slice(0, 10)}...)`); return d; }
      const rc = await client.borrow(agent, d.amount, d.termDays, wallet.address);
      log(`borrowed: ${rc.hash}`);
    } else if (d.action === "repay") {
      if (!o.allowTx) { const p = await client.prepareRepay(d.loan.id, wallet.address); log(`dry run: would send ${p.txs.map((t) => t.note).join(", then ")}`); return d; }
      const rc = await client.repay(d.loan.id);
      log(`repaid loan ${d.loan.id}: ${rc.hash}`);
    }
    return d;
  }

  return { state, cycle, decide: (s) => decide({ ...s, amount, termDays, repayBeforeHours, maxAmount, maxFee, short }) };
}
