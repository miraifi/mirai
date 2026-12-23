// Before the keeper marks an overdue loan of a vault line as defaulted (the vault takes its collateral in that same call):
//   - every earlier default of that agent is settled first. A vault that missed one (its token was paused, say) would
//     otherwise see a clean position after the next one and hand the rest of the collateral back.
//   - a stock loan waits while its token has no usable price. The vault then cannot tell what the tokens are worth and
//     takes all of them, instead of what is owed plus 20%. Feeds rest over weekends. After a week without a price the
//     loan is marked anyway: lenders come first. Anyone else may mark it at any time; this only decides what we do.
import { config } from "./config.mjs";
import { call, sponsorIds, SEAT2, STOCK3, POOL } from "./vaults3.mjs";
import { linesUnder } from "./pool.mjs";

export const WAIT_FOR_PRICE = 7 * 86_400;
const ONE = 10n ** 18n;

const real = {
  ids: sponsorIds,
  /** { open, settled, token } of the agent's position in that vault */
  position: async (kind, agent) => {
    const c = config().contracts;
    const [p] = kind === "seat" ? await call(c.seatVault2, SEAT2, "books", [agent]) : await call(c.stockVault3, STOCK3, "positions", [agent]);
    return { open: p.open, settled: Number(p.settledDefaults), token: p.token };
  },
  defaults: async (agent, sponsor) => Number((await call(config().contracts.pool, POOL, "defaultsUnder", [agent, sponsor]))[0]),
  priced: async (token) => (await call(config().contracts.stockVault3, STOCK3, "valueOf", [token, ONE]))[0] > 0n,
  known: (sponsor, agent) => linesUnder(sponsor).loans.filter((l) => l.agent === agent && l.status === "defaulted").map((l) => l.id),
  settle: (kind, loanId) => (kind === "seat" ? [config().contracts.seatVault2, SEAT2.encodeFunctionData("processDefault", [loanId])] : [config().contracts.stockVault3, STOCK3.encodeFunctionData("processDefault", [loanId])]),
};

/** Whether this overdue loan may be marked now. `overdueFor`: seconds since marking became possible; `marked`: loan ids
 *  marked earlier in this round, which the index does not know yet. */
export async function mayMark(loan, { act, overdueFor = 0, marked = [], chain = real }) {
  const ids = await chain.ids(), kind = loan.sponsor === ids.seat ? "seat" : loan.sponsor === ids.stock ? "stock" : "";
  if (!kind) return true;
  const pos = await chain.position(kind, loan.agent);
  if (!pos.open) return true;
  const pending = async (settled) => (await chain.defaults(loan.agent, loan.sponsor)) !== settled;
  if (await pending(pos.settled)) {
    for (const id of new Set([...chain.known(loan.sponsor, loan.agent), ...marked])) await act(`settle ${kind} default ${id}`, ...chain.settle(kind, id));
    const again = await chain.position(kind, loan.agent);
    if (again.open && (await pending(again.settled))) return false;
  }
  return kind !== "stock" || overdueFor >= WAIT_FOR_PRICE || (await chain.priced(pos.token));
}
