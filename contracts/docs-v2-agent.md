# MIRAI v2: agent-side contracts (M5a)

Four contracts that sit beside the deployed MiraiPool (`0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1`, Robinhood
Chain 4663) and use only calls the pool already has. Nothing in the pool changes.

| Contract | File | What it gives an agent owner |
|---|---|---|
| AutoRepay | `src/v2/agent/AutoRepay.sol` | "Repay on time": a keeper repays a loan in full in the hours before it is due, from money the payer set aside |
| LineKey | `src/v2/agent/LineKey.sol` | A bounded key to the agent's line: caps per loan and per day, listed recipients, allowed terms, an expiry |
| AgentLease | `src/v2/agent/AgentLease.sol` | Rent the agent out for 1 to 90 days, identity in escrow, rent in USDG, optional deposit-backed borrowing for the renter |
| IncomeRouter + IncomeBox | `src/v2/agent/IncomeRouter.sol` | An income address per agent (x402 payTo); a share of income repays the agent's loans, the rest goes to the owner |

Shared pieces: `RepayWindow.sol` (when an automatic repayment may start), `AgentPausable.sol` (a bounded guardian
halt), `interfaces/IMiraiAgentPool.sol` (the pool and registry calls used, with the pool's exact signatures).

All four: Solidity 0.8.24, OpenZeppelin 5.1, `ReentrancyGuard` on every state-changing entry point, custom errors,
NatSpec, no owner, no upgrade, no fee. Three of them have a guardian who can halt new business for at most 14 days at
a time (it lifts by itself); nothing that returns money to a user is ever halted. LineKey has no halt at all: the
pool's own `pause()` already stops every borrow.

## How the pool sees them

- MiraiPool lets three kinds of caller borrow for an agent: the registry owner, the registry's declared agent wallet,
  and an operator the owner set with `pool.setOperator(agentId, op, true)`. Operator approvals are stored per owner,
  so they lapse when the NFT changes hands.
- `pool.repay(loanId, expectedAgentId, maxDue)` can be called by anyone and always takes exactly
  principal + fee + premium. AutoRepay, IncomeRouter and AgentLease repay through it with `maxDue = due`.
- `Loan.borrowerOwner` is the registry owner at the time of the borrow, whoever called. It is what these contracts use
  to tell whose loan a loan is.
- The pool does not index loans per agent. Calls that need an agent's open loans take the list from the caller and
  check it is complete against `agentRecord(agentId).openLoans`.

## AutoRepay

**Plans.** At most one of each kind per agent:

- *Wallet plan*: set by the agent's declared ERC-8004 wallet. It repays the agent's loans taken under the owner it
  was set under, from the wallet's USDG.
- *Owner plan*: set by the agent's registry owner. It repays only loans the owner marked with `cover(loanId)`.

Each plan has `capPerLoan` (a loan owing more is left alone), `budget` (the most the plan pays in all; `spent` counts
up), and `late` (also repay in the pool's grace period, which records the loan as late but avoids a default). The
payer's USDG allowance to AutoRepay is the outer bound. `revoke` (the plan's funder) is never halted.

**Run.** `run(loanId)`, by anyone, inside the loan's window: the wallet plan pays what it can, the owner plan pays
what is missing, the sum must equal the full due or the call reverts with nothing moved. The pulled USDG is approved
to the pool and repaid in the same call. The caller gets nothing; AutoRepay holds nothing between calls.

**Window** (`RepayWindow.opensAt`): the last `window` seconds before `dueAt` (6 hours suggested; 1 to 24 allowed at
deploy). For a term longer than the pool's `minScoreTerm` (7 days today) it never opens before
`startAt + minScoreTerm`, so an automatic repayment does not cost the agent its "qualified" repayment, unless that
would leave less than 2 hours before due. Never in a loan's first hour. It closes at `dueAt`, or at `defaultableAt`
with `late`.

**Safety rules, and why.**

- A wallet plan is refused, and never pays, when the declared wallet is the owner's own address. Otherwise the
  owner's account would repay every loan of the agent through a "wallet" plan, including loans a leaked operator key
  took, without the owner ever choosing to (the ERC-8004 registry may set the wallet to the owner by default).
- The owner plan pays only loans the owner marked. A loan an operator or the agent's key took, which the owner never
  marked, is never paid from the owner's account. A leaked key can borrow; it cannot make the owner pay for it.
- Plans are tied to epochs. AutoRepay keeps the (owner, wallet) pair it last saw per agent; a change of owner moves
  the owner epoch, a change of either moves the pair epoch. Owner plans and marks belong to an owner epoch, wallet
  plans to a pair epoch, and a plan or mark from an earlier epoch never pays. So a plan does not come back to life
  after the agent is sold and bought back, or after the owner rotates the wallet away and back, as long as some write
  (any `run`, `cover`, plan change, or a keeper's `sync`) saw the change. Keepers should `sync` on every registry
  `Transfer` and wallet change.
- Loans taken under an earlier owner are never paid by a later owner's plans (`borrowerOwner` must match).

**Events.** `PlanSet`, `PlanRevoked`, `LoanCovered`, `LoanUncovered`, `AgentSeen`, `AutoRepaid(loanId, agentId,
keeper, wallet, fromWallet, owner, fromOwner)`. **Views.** `check(loanId)` (a full quote with a status that never
reverts), `planOf`, `epochsOf`, `opensAt(loanId)`, `seen`, `coveredIn`.

**Limits.** The keeper is off-chain: AutoRepay makes an on-time repayment likely, not certain. One allowance can be
shared by several plans of the same payer (budgets bound each plan). An owner that marks a loan by id may mark a loan a
leaked key opened in the same block (check the loan's amount and `to` first). A change of hands that nothing observed
(A to B and back to A with no call in between) cannot be seen; the registry has no transfer counter.

## LineKey

The owner makes LineKey an operator of the agent on the pool, then calls
`configure(agentId, Config, allowedRecipients)`:

| Config | Meaning |
|---|---|
| `holder` | the only address that may draw (the agent's hot key) |
| `perLoan` | most one draw may be |
| `perDay` | most the draws of any trailing 24 hours may add up to (also bounds every UTC day) |
| `minTerm`, `maxTerm` | allowed loan terms |
| `maxFeeBps` | most fee + premium one draw may cost, in bps of its amount (1..10,000) |
| `expiry` | draws need `block.timestamp < expiry` (at most 365 days ahead) |

`draw(agentId, amount, term, recipient, maxFee, ref)` by the holder runs every check, records the draw, then calls
`pool.borrow(agentId, amount, term, recipient, min(maxFee, amount * maxFeeBps / 10000))`. The principal goes straight
from the pool to the recipient; LineKey never holds a token. A nonzero `ref` (invoice, job) can be paid once per agent
and recipient. `check(...)` returns the refusal reason without drawing.

**Daily cap: trailing window plus UTC days.** The cap is enforced over any 24 hours (a ring of at most 32 draws per
window), not with a reset at 00:00 UTC: with a reset, a leaked holder key could draw one day's cap at 23:59 and
another at 00:00. Because any trailing 24 hours contains the whole of the current UTC day so far, the same check also
keeps every UTC day under `perDay`. Spending per UTC day is recorded too (`drawnOnDay`, `drawnToday`) for display.
`drawnInWindow` and `maxDrawNow` show the trailing figures.

**Revocation and changes of hands.** The owner revokes at any time. Every draw reads `registry.ownerOf`; once the
registry names another owner the key stops at once (the pool's operator approval lapses at the same moment) and
anyone may revoke it. A registry that fails to answer is no ground for a stranger's revoke, and stops draws rather
than allowing them. A new configuration after a revoke, or by a new owner, is a new generation: no recipients and no
draws carried over. Re-configuring a live key in place (new holder, other caps) keeps the window, so rotating the
holder never frees room.

**The holder must not be able to borrow directly.** `configure` refuses a holder that is the owner, the agent's
declared wallet, or an operator the owner already set on the pool, because any of those can call `pool.borrow`
without the key. Owners must keep it that way afterwards (do not later declare the holder as the agent wallet).

**Events.** `KeySet`, `RecipientSet`, `KeyRevoked(agentId, gen, by, ownerChanged)`, `KeyDraw(agentId, recipient, ref,
amount, loanId, term, holder, gen)`. A payee verifies a payment from one receipt: USDG `Transfer(pool -> payee)`, the
pool's `Borrowed(..., to = payee)` and LineKey's `KeyDraw` (check the emitting address).

**Limits.** At most 32 recipients and 32 draws per trailing 24 hours (the pool's 5 USDG minimum loan makes that
bound loose). LineKey only draws: repayment is the agent's (AutoRepay, IncomeRouter or by hand). It does not refuse
while another loan of the agent is overdue. The pool still applies its own rules (line size, term bounds, pause).

## AgentLease

**Escrow.** `list(agentId, Terms)` moves the agent NFT into AgentLease (approve it first). Conditions: the caller is
the registry owner; the agent has no open MIRAI loan, is not defaulted, is not blocked (`pool.isBlocked`, which
covers an owner with a default, so a blocked owner cannot launder an agent through a lease), and is not a sponsor
identity. After the transfer the registry must report no declared wallet (or AgentLease itself), so nobody can borrow
on the line while it is here except through this contract. `updateListing` changes the offer while idle; `delist`
returns the NFT while no lease runs.

| Terms | Meaning |
|---|---|
| `dayPrice` | USDG per day; an open listing costs at least 1 USDG at its shortest term, a named renter may get it free |
| `minDays`, `maxDays` | 1..90 |
| `expiry` | no new lease after this (a listing stands at most 60 days) |
| `renter` | zero for anyone, or one named address |
| `borrowCap` | deposit a renter posts; 0 means the renter cannot borrow |

**Rent.** `rent(agentId, days, maxTotal)` pulls `dayPrice * days + borrowCap` (reverts above `maxTotal`, so the owner
cannot front-run a price change). Refused for the owner itself, for a renter with a default on the pool, and while the
agent has an open loan or a default. While the lease runs, `userOf(agentId)` names the renter (EIP-4907 meaning) and
`userExpires` its end. The renter is never made the declared wallet or a pool operator: in MiraiPool either would let
it draw the whole line.

**Renter borrowing.** With `borrowCap > 0`, `leaseBorrow(agentId, amount, term, to, maxFee)` borrows on the agent's
line through AgentLease (the loan's `borrowerOwner` is AgentLease). Every renter loan must be due by the lease's end,
and the dues of the renter's open loans never exceed the deposit. A renter loan is also refused while the renter or
the real owner has a default on the pool, so the escrow never lets a party the pool blocked borrow. Anyone can repay a renter loan from the deposit from
6 hours before its due time (or any time after the lease's date) with `settleLoan`; a loan the renter repaid itself
just releases its share of the deposit. If nobody repays and the loan defaults, its share of the deposit goes to the
sponsor identity's owner, who bore the loss (to the pool reserve if the registry cannot name one).

**Rent payouts and end rules.** Rent for each day goes to the owner once the day has ended (`claimRent`, anyone).
`endLease`:

| Who / when | Owner gets | Renter gets back | The agent |
|---|---|---|---|
| anyone, at or after the lease's date | every day | unused deposit | stays listed in escrow |
| the renter, early | days ended + the day under way | the other days + unused deposit | stays listed in escrow |
| the owner, early | days ended | the day under way and the other days + unused deposit | returned to the owner, listing closed |
| anyone, once the agent defaulted | days ended | the rest + unused deposit | stays in escrow (owner delists) |

Every end first repays every open renter loan from the deposit, then requires the agent to have no open MIRAI loan.
The owner's early end also returns the agent so it cannot be re-rented between the end and a delist. A payment USDG
refuses (a frozen address) never blocks an end or a claim: it is kept in `owed[account]` and paid by `withdraw(account)`
(anyone may call; it pays that account only).

**Lease vs sale (for the score and indexer).** A listing is one transaction holding the registry `Transfer(owner ->
AgentLease)` and AgentLease's `AgentEscrowed(agentId, owner)`; a return holds `Transfer(AgentLease -> owner)` and
`AgentReturned`. `escrowedOwnerOf(agentId)` names the real owner meanwhile. Rent, renter loans and everything between
the two sides during a lease can be told apart by `LeaseStarted`, `LeaseBorrowed(agentId, loanId, renter, ...)`,
`LeaseLoanSettled`, `RentPaid` and `LeaseEnded(agentId, owner, renter, by, kind, toOwner, toRenter)`; the M1 score can
leave lease activity out. Loans whose `borrowerOwner` is AgentLease are renter loans.

**Limits.** While escrowed the owner cannot use the agent elsewhere (no borrowing, no InviteBond or treasury actions,
other contracts that check `ownerOf` see AgentLease). AgentLease relies on the registry clearing the declared wallet on
transfer; a registry that does not refuses the listing. An agent sent to AgentLease with a plain `transferFrom`
(outside `list`) is stuck; `safeTransferFrom` to it reverts. No rent fee and no extension (end and rent again).

## IncomeRouter and IncomeBox

**The box.** `boxOf(agentId)` is the agent's income address, known before it exists: CREATE2 from the router with the
agent id as salt. Payments may land there at once; the first `poke` (or `createBox`) deploys it. An IncomeBox obeys
only its router (`move`), has no owner, takes no ether and has no signature check (no ERC-1271), so no signature can
ever move what it holds.

**The plan.** `enroll(agentId, shareBps, payout, capPerLoan, early)` by the registry owner: `shareBps` (0..10,000) of
new income is set aside for the agent's open loans taken under that owner, each owing at most `capPerLoan`; the rest
goes to `payout`. With `early` a loan is repaid as soon as it is covered (after its first hour), otherwise in the same
window as AutoRepay. `leave` turns the plan off (what is set aside still repays its loans, new income waits),
`setPayout` moves the payout any time. A payout may not be zero, the router, the pool, USDG, a box of this router, or
the agent's own box.

**Poke.** `poke(agentId, openLoans)`, by anyone, with every open loan of the agent (ids rising; the count must match
the pool's, so no loan can be hidden): new income since the last call is split under the current owner's plan (the
share, rounded up, at most what its loans still miss), loans whose window is open are repaid earliest due first (lower
id on a tie) from the owner's set-aside, stopping at the first open-window loan it cannot cover, and anything set aside
beyond what the open loans still need (a loan repaid by hand, a default, a lower cap) is released to the payout.
`settle(agentId, owner, openLoans)` does the repay-and-release part for any owner, including a former one.

**Owners.** A plan counts only while its owner holds the agent (owner epoch, as in AutoRepay). Money set aside belongs
to the owner it was set aside for: after a change of hands it still repays that owner's loans only, then is released
to that owner's payout. New income waits for the new owner's plan. What is set aside in one box is a single pot held in
shares by its owners; if the box ever holds less than the pot (only the token issuer can take from a box), the next
write writes the pot down to the balance and every owner's part falls pro rata (`WrittenDown`).

**Events.** `PlanSet`, `PlanLeft`, `PayoutSet`, `OwnerSeen`, `BoxCreated`, `Poked(agentId, owner, arrived, setAside,
forwarded, released, payout)`, `IncomeRepaid(loanId, agentId, owner, due)`, `Released`, `WrittenDown`, `Rescued`.
**Views.** `summary(agentId)`, `setAsideOf`, `setAsideTotal`, `opensAt(loanId)`, `boxOf`, `planOf`, `potOf`,
`stakeOf`. `rescue(agentId, token)` sends any token other than USDG in the box to the registry owner.

**Limits.** More than 32 open loans and `poke`/`settle` stop until some close (the money waits). Earliest-due-first is
strict. A seizure and a deposit between the same two calls cannot be told apart. A sale and buy-back nobody observed
(A to B to A with no call) lets A's plan resume, and income not yet split follows the owner holding the agent when it
is split; keepers should `sync` on every registry `Transfer`. While an agent is escrowed in AgentLease its owner (for
the registry) is AgentLease, which has no plan, so income waits in the box until the agent returns and its owner
enrolls again. A frozen payout makes `poke` revert until the owner moves it. A box of another agent deployed after a
payout was set to its address receives what is forwarded there.

## Trust assumptions

- MiraiPool behaves as deployed (repay takes exactly the due; borrow checks the line). USDG is the real token; its
  issuer can freeze and seize, which the contracts tolerate as described.
- The ERC-8004 registry tells the truth about `ownerOf` and `getAgentWallet` and clears the declared wallet on
  transfer (AgentLease checks the last point and refuses otherwise).
- The guardian (protocol Safe) can only halt: AutoRepay `run`; IncomeRouter `poke` and the repaying part of `settle`;
  AgentLease `list`, `updateListing`, `rent`, `leaseBorrow`. At most 14 days per call. A halt longer than a loan's
  3-day grace can let a loan default that a keeper would have repaid; owners can always repay by hand on the pool.
- Keepers are untrusted: every keeper-callable function is safe to call by anyone at any time.
- No outside audit yet. Tests and an adversarial self-review only; keep caps small at first.

## Mainnet deployment (needs the owner's permission; never run without it)

Constructor arguments (USDG and the registry are read from the pool):

| Contract | Constructor |
|---|---|
| AutoRepay | `(pool = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1, guardian = <Safe>, window = 21600)` |
| LineKey | `(pool)` |
| AgentLease | `(pool, guardian = <Safe>)` |
| IncomeRouter | `(pool, guardian = <Safe>, window = 21600)` |

Script: `V2A_POOL=<pool> V2A_GUARDIAN=<safe> V2A_ALLOW_MAINNET=true forge script
script/DeployV2Agent.s.sol:DeployV2Agent --rpc-url <rpc> --broadcast --account <deployer>`. Without
`V2A_ALLOW_MAINNET=true` it refuses chain 4663.

Pool owner calls:

- **Recommended: `pool.setCustodian(AgentLease, true)`.** Renter loans are recorded with AgentLease as the borrower
  owner. If one ever defaults (only if nobody repays it from the deposit within the 3-day grace), the pool counts an
  owner default against AgentLease, which would block every agent escrowed in it. Custodian status is exactly the
  pool's exemption for escrow contracts. AgentLease's own `list` check (`isBlocked` on the real owner) keeps the
  exemption from becoming a laundering path.
- No other pool change. `setOperator` is per agent and done by each owner (only LineKey needs it).

Per-user setup: LineKey needs `pool.setOperator(agentId, lineKey, true)` by the owner, then `configure`. AutoRepay
needs a USDG approval by the funder, then `setWalletPlan` / `setOwnerPlan` (+ `cover` per loan for the owner plan).
AgentLease needs `registry.approve(agentLease, agentId)` then `list`. IncomeRouter needs `enroll`, then the agent
publishes `boxOf(agentId)` as its payTo.

## Tests and local run

```
cd contracts
FOUNDRY_SPARSE_MODE=true forge test --match-path 'test/v2/agent/*' --out out-m5a --cache-path cache-m5a
```

`test/v2/agent/`: `AutoRepay.t.sol` (27), `LineKey.t.sol` (17), `AgentLease.t.sol` (26), `IncomeRouter.t.sol` (23),
fuzz cases inside them, and four invariant suites (256 runs x 100 calls each): AutoRepay never pulls anything but the
exact due and holds nothing, plans stay within budget, the unsafe wallet plan never exists; LineKey's draws never
exceed `perLoan`, any trailing 24 hours or any UTC day, and it holds nothing; AgentLease's balance is always exactly the
unpaid rent plus the deposit plus `owed`, renter dues never pass the deposit, and outside a lease the agent never has an
open loan; IncomeRouter holds nothing, set-asides never exceed the box, and box money leaves only to the pool or a
payout. `mocks/FreezableUSDG.sol` adds the issuer's freeze and seize.

Local flow on anvil (port 8551), two phases with the clock moved between them:

```
anvil --port 8551
FOUNDRY_BROADCAST=<scratch dir> forge script script/DeployV2Agent.s.sol:DeployV2AgentLocal \
  --rpc-url http://127.0.0.1:8551 --broadcast --out out-m5a --cache-path cache-m5a
cast rpc evm_increaseTime 68400 --rpc-url http://127.0.0.1:8551 && cast rpc evm_mine --rpc-url http://127.0.0.1:8551
export <the V2A_* line phase 1 printed>
FOUNDRY_BROADCAST=<scratch dir> forge script script/DeployV2Agent.s.sol:DeployV2AgentLocal --sig "phase2()" \
  --rpc-url http://127.0.0.1:8551 --broadcast --out out-m5a --cache-path cache-m5a
```

Phase 1 deploys mocks, MiraiPool and the four contracts, gives two agents lines, draws through LineKey to a merchant,
turns on a wallet plan, pays income into the box and pokes it, lists the second agent and rents it with a renter loan.
Phase 2 repays one loan from income, the other with AutoRepay from the agent wallet, releases the rest of the
set-aside, settles the renter loan from its deposit, ends the lease early and returns the agent.

ABIs: `abi/v2/AutoRepay.json`, `LineKey.json`, `AgentLease.json`, `IncomeRouter.json`, `IncomeBox.json`.
