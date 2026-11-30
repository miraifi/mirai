#!/usr/bin/env node
// mirai: MIRAI from the terminal. Reads need nothing; "prepare" commands print unsigned transactions for your wallet.
// It never asks for a private key.
import { api, MiraiClient, DEPLOYMENTS, CHAIN_ID } from "../index.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const pos = args.filter((a) => !a.startsWith("--"));
const opt = (k) => { const i = args.findIndex((a) => a === `--${k}` || a.startsWith(`--${k}=`)); if (i < 0) return undefined; return args[i].includes("=") ? args[i].split("=").slice(1).join("=") : args[i + 1]; };
const A = api(process.env.MIRAI_API || DEPLOYMENTS[CHAIN_ID].api);
const client = () => new MiraiClient({ rpcUrl: process.env.MIRAI_RPC, apiUrl: process.env.MIRAI_API });
const out = (v, pretty) => console.log(json || !pretty ? JSON.stringify(v, (k, x) => (typeof x === "bigint" ? x.toString() : x), 2) : pretty(v));
const ago = (t) => { const s = Math.floor(Date.now() / 1000) - t; return s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
const date = (t) => new Date(t * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";

const HELP = `mirai: credit for AI agents on Robinhood Chain (chain ${CHAIN_ID})

Read (free, no key):
  mirai status                         pool totals and indexer health
  mirai check <agent>                  has this agent repaid real money?
  mirai score <agent>                  MIRAI Score, floor, each component, what the next floor needs
  mirai record <agent>                 line, backer, loans (grace end on anything overdue)
  mirai desks                          every backer: stake, free stake, open loans
  mirai requests                       agents asking backers for a line
  mirai addresses                      contract addresses
  mirai quote <agent> <usdg> <days>    the fee for a loan, read from the contracts

Prepare (prints unsigned transactions; sign them with your own wallet):
  mirai prepare-borrow <agent> <usdg> <days> --to <address>
  mirai prepare-repay <loanId> [--from <address>]

Options: --json   machine-readable output
Env:     MIRAI_API (default ${DEPLOYMENTS[CHAIN_ID].api}), MIRAI_RPC (default ${DEPLOYMENTS[CHAIN_ID].rpc})`;

try {
  const [cmd, a1, a2, a3] = pos;
  switch (cmd) {
    case "status": {
      const [m, h] = await Promise.all([A.metrics(), A.health().catch((e) => e.body || { ok: false })]);
      out({ ...m, health: h }, (v) => [
        `MIRAI on Robinhood Chain · block ${v.block} · indexer ${v.health.ok ? "live" : "behind"}`,
        `lent ${v.totals.lent} USDG · repaid ${v.totals.repaid} USDG in ${v.totals.repaidN} loans · defaults ${v.totals.defaults}`,
        `open ${v.open.loans} loans (${v.open.usdg} USDG), overdue ${v.open.overdue} · agents ${v.agents} · backers ${v.backers}`,
        `last 30 days: borrowed ${v.last30d.borrowed} USDG, repaid ${v.last30d.repaid} USDG`,
      ].join("\n"));
      break;
    }
    case "check": out(await A.check(a1), (v) => `#${v.agent} ${v.name || ""}\n${v.loansRepaid} repaid (${v.repaidUsdg} USDG) · late ${v.late} · ${v.defaulted ? "DEFAULTED" : "no default"} · line ${v.line} USDG · owed ${v.owed} USDG`); break;
    case "score": out(await A.score(a1), (v) => v.unknown ? `#${a1}: not on MIRAI yet` : v.defaulted ? `#${a1}: 0 (a default under the same owner)` : [
      `#${v.agent}  ${v.score}/${v.max}  floor: ${v.floor}`,
      ...v.components.map((c) => `  ${c.key.padEnd(9)} ${String(c.points).padStart(6)} / ${c.max}   ${c.why}`),
      ...v.penalties.map((p) => `  ${p.key.padEnd(9)} ${String(p.points).padStart(6)}         ${p.why}`),
      v.next ? `next: ${v.next.floor} needs ${v.next.needs.map((n) => `${n.key} ${n.have}/${n.need}${n.met ? " ok" : ""}`).join(", ")}` : "top floor",
    ].join("\n")); break;
    case "record": out(await A.agentRecord(a1), (v) => [
      `#${v.agent} ${v.name} · owner ${v.owner}`,
      `line ${v.line} USDG · owed ${v.owed} · available ${v.available} · backer ${v.backer ? `#${v.backer.id} (${v.backer.kind})` : "none"}`,
      `score ${v.score.score} (${v.score.floor}) · on-chain ${v.onchainScore}`,
      ...v.loans.map((l) => `  loan ${l.id}: ${l.principal} USDG, ${l.termDays}d, ${l.status}${l.late ? " late" : ""}, taken ${ago(l.takenAt)}${l.overdue ? `, OVERDUE, grace ends ${date(l.graceEndsAt)}` : ""}`),
      v.page,
    ].join("\n")); break;
    case "desks": out(await A.desks(), (v) => v.map((d) => `#${d.id} ${d.kind.padEnd(9)} stake ${d.staked} · free ${d.free ?? "?"} · lines ${d.lines} · open ${d.openLoans.length} · defaults ${d.defaultsBacked}${d.hook ? ` · hook ${d.hook}` : ""}`).join("\n") || "no backers yet"); break;
    case "requests": out(await A.lineRequests(), (v) => v.map((r) => `#${r.agent} asks ${r.amount} USDG for ${r.termDays}d · floor ${r.score.floor} · "${r.note}"`).join("\n") || "no open requests"); break;
    case "addresses": out(DEPLOYMENTS[CHAIN_ID], (v) => Object.entries(v).map(([k, x]) => `${k.padEnd(11)} ${x}`).join("\n")); break;
    case "quote": out(await client().quote(+a1, +a2, +a3), (v) => `borrow ${a2} USDG for ${a3} days: fee ${v.fee} + premium ${v.premium} = ${v.total} USDG · repay ${v.due} USDG`); break;
    case "prepare-borrow": {
      const to = opt("to"); if (!to) throw new Error("--to <address> is required (who receives the USDG)");
      const tx = await client().prepareBorrow(+a1, +a2, +a3, to);
      out({ chainId: CHAIN_ID, ...tx }, (v) => `sign and send on chain ${CHAIN_ID} (from the agent's owner, wallet or operator):\n  to:    ${v.to}\n  value: 0\n  data:  ${v.data}\n  fee:   ${v.quote.total} USDG, repay ${v.quote.due} USDG`);
      break;
    }
    case "prepare-repay": {
      const p = await client().prepareRepay(+a1, opt("from"));
      out({ chainId: CHAIN_ID, ...p }, (v) => [`loan ${v.loan.id} of #${v.loan.agent}: due ${v.loan.due} USDG by ${date(v.loan.dueAt)}. Send in order on chain ${CHAIN_ID}:`, ...v.txs.map((t, i) => `  ${i + 1}. ${t.note}\n     to: ${t.to}\n     data: ${t.data}`)].join("\n"));
      break;
    }
    case undefined: case "help": case "-h": console.log(HELP); break;
    default: console.error(`unknown command "${cmd}"\n\n${HELP}`); process.exit(2);
  }
} catch (e) { console.error(`mirai: ${e.message}`); process.exit(1); }
