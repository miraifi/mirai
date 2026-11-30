# MIRAI v2 governance, lanes and vaults (module M5b)

Contracts in `src/v2/gov/`, tests in `test/v2/gov/`, deploy script `script/DeployV2Gov.s.sol`, ABIs in
`abi/v2/{PoolSteward,EthosLane,TokenSeatVault,RevenueRouter,BuyAndBack,IMiraiSwapRouter}.json`.

None of this changes the deployed `MiraiPool` (`0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1`). Everything works with
it as it is: the steward as its owner (Ownable2Step handover), the lane and the vault as root sponsors with default
hooks, the router through the pool's public `fundReserve` and the treasury's public `sweep`.

| file | what it is |
|---|---|
| `GuardianPause.sol` | abstract: owner = timelock, guardian = pause only, rate limited; renounce disabled |
| `PoolSteward.sol` | owner of the pool; every owner call goes through it, held to a compiled policy |
| `EthosLane.sol` | root sponsor: $25 line, no bond, for a new agent whose owner proves an Ethos score (EIP-712 attestation) |
| `TokenSeatVault.sol` | root sponsor: the agent's owner stakes $MIRAI, the root backs the line 100% in USDG, 75% burn on default |
| `RevenueRouter.sol` | splits protocol revenue (USDG) into treasury stake / BuyAndBack / pool reserve |
| `BuyAndBack.sol` | buys $MIRAI in small oracle-bounded chunks through a swap adapter; tokens to a fixed recipient |
| `base/DefaultBreaker.sol` | abstract loss breaker shared by the lane and the vault |
| `interfaces/IGovDeps.sol` | the pool's owner interface, treasury `sweep`, reserve funder, swap adapter |

## Roles

| role | who | can | cannot |
|---|---|---|---|
| Safe | a multisig (e.g. 2-of-3) | propose, execute and cancel on the timelock (it holds all three roles; the timelock has no admin) | act on any contract directly |
| TimelockController | OpenZeppelin, `minDelay` 48 h suggested | own every M5b contract: every setting, halt / unhalt, lift a guardian pause, rotate the guardian, unstake a root's free backing to its locked payout, hand the pool back (with the steward's own extra delay) | widen the steward's policy; send a root's capital anywhere but its payout; redirect slashed or bought tokens; renounce |
| guardian | a fast key (the Safe itself, or a smaller signer set) | `pause(duration)` on any M5b contract: at most 7 days, never while one runs, never within 7 days after the last one ended. On the steward this also pauses the pool | unpause, lift, halt, unhalt, change a setting, move a token |
| attester | MIRAI's server key | sign `EthosAttestation`s | anything else; a leaked key is bounded by the lane's caps |
| anyone | keepers, relayers | `acceptPoolOwnership`, `syncPool`, `sweep`, `distribute`, `buy` (bounded), lane `open` (with attestation + consent), `reclaim`, `processDefault`, vault `refresh`, `expire`, `resize`, settle-`close` after a sale or default, `fund`, `collect` | anything that is not bounded by the contract's own rules |
| agent owner | NFT owner | consent to a lane line; open / stake / raise / withdraw excess / close its own seat | stake behind someone else's agent |

## GuardianPause (all five contracts)

- `pause(duration)`: guardian only, `0 < duration <= MAX_PAUSE` (7 days); refused while a pause runs (no extension)
  and until `PAUSE_COOLDOWN` (7 days) after the last one ended. A stolen guardian key can stop new risk at most half
  the time, and never touches funds or settings.
- `liftPause()`, `setHalted(bool)`, `setGuardian(address)`: owner (timelock) only. A halt has no expiry.
- `whenNotPaused` guards only new risk: steward `sweep`; lane `open`; vault `open`, `raise` and price cuts in
  `resize`; router `distribute`; BuyAndBack `buy`. Never guarded: repaying, closing, withdrawing excess, expiring,
  refreshing, processing defaults, collecting fees, funding.
- `renounceOwnership` reverts everywhere (a contract without owner could never be resumed).

## PoolSteward

The pool's owner powers are `setParams`, `setCustodian`, `withdrawReserve`, `pause`, `unpause`, `transferOwnership`,
`renounceOwnership`. The steward exposes each one (except renounce, never called) as a typed owner function:

| steward call | rule |
|---|---|
| `setParams(p)` | every field inside the compiled policy below, checked by `checkParams` (the pool's own bounds apply after) |
| `setCustodian(a, on)` | forwarded |
| `withdrawReserve(to, amount)` | reserve after the withdrawal >= `reserveKeep()` |
| `setHalted(true/false)` | mirrored onto the pool (pause / unpause) |
| `pause(d)` (guardian) | mirrored onto the pool for `d`; when it ends anyone calls `syncPool()` to unpause |
| `liftPause()` | ends a guardian pause early (and the pool's, unless halted) |
| `proposeHandback(to)` / `executeHandback()` / `cancelHandback()` | `to` announced first; executable only `HANDBACK_DELAY` (3 days) later, within `HANDBACK_WINDOW` (14 days), once; this delay adds to the timelock's own, so leaving the policy is always public days ahead even if the timelock delay is cut to 0. Cancel also clears an executed but unaccepted pending owner |
| `setKeep(abs, bps)` | abs >= 25 USDG, 100 <= bps <= 2,000 |
| `setRouter(r)` | non-zero |

Policy (constants, nothing can widen it): fee 25..200 bps per 30 days; sponsor share <= 3,000 bps; reserve share
<= 3,000 bps; lenders >= 4,500 bps; keeper bounty exactly 0 (a bounty paid from the reserve while the defaulting root
only pays its own loan is farmable with throwaway agents); loans 1..5,000 USDG, `minLoan <= maxLoan`; terms
1..60 days, `minTerm <= maxTerm`; grace 1..14 days; minimum root stake 1..100,000 USDG; utilization cap >= 8,000 bps
(every line is fully backed, so a low cap protects nobody and lets a looping root freeze borrowing); qualified-loan
hold 1..30 days; early-exit fee <= 100 bps within <= 14 days; reserve floor 10..1,000,000 USDG. The pool's launch
parameters (still the mainnet values, read on 2026-11-30) are inside it.

Reserve keep: `max(keepAbs, keepBps x max(totalAssets now, totalAssets at the last sweep), pool reserveFloor)`
(defaults 50 USDG and 5%). It is measured against total assets, not principal out, so a borrower repaying and
re-borrowing around a sweep changes nothing; and against the higher of now and the last sweep, so a lender leaving
just before a sweep and coming back after cannot shrink it.

`sweep()`: anyone, once per 24 h, sends `reserve - keep` to the router; under 10 USDG it sends nothing and changes
nothing; paused with the steward.

`acceptPoolOwnership()` is permissionless: it only completes the transfer the pool's owner started. A pool that was
already paused becomes a halt only the timelock lifts.

## EthosLane

`open(attestation, attesterSig, consent, consentSig)` vouches `lineAmount` (25 USDG) from the lane's root at premium 0.

EIP-712 domain `{name: "MiraiEthosLane", version: "1", chainId, verifyingContract: lane}`;
`EthosAttestation(uint256 agentId,address owner,uint256 profileId,uint256 score,uint256 issuedAt)`; digest from
`hashAttestation(a)`. Verified with `SignatureChecker` (EOA or ERC-1271 attester).

What the server must check before signing (off chain): the agent's current owner; that the owner controls a wallet
of the Ethos profile (a signed message from that wallet); the profile's score from the public Ethos API; then sign
with `issuedAt = now`. The contract checks: `a.owner == consent.owner == ownerOf(agentId)`, `issuedAt <= now <=
issuedAt + attestationTtl` (1 h), `score >= minScore` (1400, max 2800), `profileId != 0`, the signature.

Rules: one lane line per agent, per owner address and per Ethos profile, ever; new agents only (`firstLineAt == 0`,
no repaid or open loan) and not blocked by the pool; at most `maxLinesPerEpoch` (5) per `epochLength` (1 day); total
vouched <= `maxOutstanding` (1,000 USDG); loans on lane lines capped at `maxLoanTerm` (14 days, set in the pool);
no new line while a default of the root is unprocessed or the breaker is tripped.

Defaults: the pool burns the lane root's shares (lenders untouched) and calls `onDefault` (or anyone calls
`processDefault` if the hook failed); the loss goes into the breaker (`breakerLoss` 100 USDG per 30-day window trips
it; only the timelock clears it) and the unused rest of the line returns to the root. `reclaim(agentId)` (anyone):
in full once no loan is open and the agent defaulted, changed hands, or sat idle 30 days (from the later of opening
and the last repayment); with a loan open, the unused part only, after a sale or a default.

Fees: `collect()` sends the root's sponsor fees to `feeRecipient` (the router) or restakes them.

## TokenSeatVault

Owner-only backing: `open(agentId, stake, line, consent, sig)` requires `msg.sender == ownerOf(agentId)`, a line in
[`minLine` 25, `maxLine` 100] USDG, `stake >= line x stakePerUsd` (token units per USDG of line). The root vouches
the line out of its own USDG stake (100% backed); fees go to `feeRecipient` (router) or are restaked; stakers earn
nothing (collateral, not an investment).

Rules: one new seat per owner address per `ownerCooldown` (7 days); new line per epoch <= `epochCap`
(1,000 USDG / 7 days, opens and raises); total vouched <= `vouchCap` (2,000 USDG, the bound on exposure at any time,
including lines opened in earlier epochs); optional history gate `minRepaid`; no open or raise while a default is
unprocessed or the breaker (`breakerLoss` 250 USDG / 30 days) is tripped; loans capped at 10 days.

Seats are bound to the owner who opened them. After a sale the buyer cannot add, raise or withdraw; anyone can
`refresh` (trim all unused line) and `close` once no loan is open, every token back to the seller.

Defaults: `onDefault` / `processDefault` sends `burnBps` (75%) of the stake to the immutable `sink` (0x...dEaD by
default) once per seat, then returns the rest to the seat owner as soon as no loan of the seat is open. A seat cannot
be closed, drawn down or expired past a default the vault has not processed (`pool.defaultsUnder(agent, root)` is
compared with the vault's own count), so a failed hook cannot be used to leave with the whole stake.

Idle seats: `expire(agentId)` (anyone) after `idlePeriod` (30 days) with no loan open and nothing opened, raised or
repaid; every token back, nothing burns.

Sizing: `resize()` (anyone) targets `coverBps` (2x) of the line in token value at the oracle price
(`IPriceOracle`, USDG per whole token, 6 decimals): raises at once, cuts at most by half once a day, never on a
volatile or stale reading, never while paused, always within the timelock's `[minStakePerUsd, maxStakePerUsd]`.
`refresh(agentId)` (anyone) trims a seat's unused line to what its stake covers at today's size.

The token is set once (`setToken`, for a token launched after deployment); its decimals must be <= 24.

## RevenueRouter and BuyAndBack

`RevenueRouter.distribute()` (anyone): splits USDG that arrived since the last split (minimum 1 USDG) into
treasury / buy / reserve (default 50 / 30 / 20; buy <= 80%, reserve <= 50%, sum 100%), then pays each leg:
treasury leg = transfer to `TreasurySponsor` + its `sweep()` (stakes it under the treasury root; best effort, skipped
for an address without code); buy leg = transfer to BuyAndBack; reserve leg = `pool.fundReserve`. A leg that fails
(frozen address, unset destination) keeps its share owed, never blocks the others and is never re-split. Each paying
leg needs `TRANSFER_GAS` (150k) left, so a caller cannot make a leg fail by starving it. USDG leaves only through the
three legs; other tokens can be rescued by the timelock.

`BuyAndBack.buy(amountIn, minOut)` (anyone): at least `gap` (1 h) after the last buy; `1 <= amountIn <= chunkMax`
(100 USDG, admin bound 5,000) and within the UTC day's budget (`max(1 USDG, (balance + spent today) / budgetDivisor)`,
divisor 7, so revenue arriving during the day raises it); the oracle price must be fresh (`maxPriceAge` 1 h) and not
volatile; tokens received (measured by balance) >= `max(minOut, quote x (1 - maxSlippageBps))` (150 bps, admin bound
500). The adapter is approved for exactly `amountIn`, the approval is reset, and spending more is refused. Bought
tokens go to the immutable `recipient` (0x...dEaD by default: buy and burn). The token is set once.

## Trust assumptions and known limits

- The Safe, through the timelock, can still: change pool parameters within the policy; withdraw reserve above the
  keep to any address; list custodians; halt anything; unstake the lane's / vault's free backing (to their locked
  payout only); retune lanes, vaults, router and BuyAndBack within their bounds; point BuyAndBack at another swap
  adapter or oracle; hand the pool back (3 days + timelock delay, public). With the timelock delay set to 0 all of
  this but the handback can run in one block; the policy bounds still hold.
- Lenders' deposits and roots' locked shares are never reachable by governance (the pool has no such power).
- The ERC-8004 registry and USDG are third-party upgradeable contracts (as for the whole protocol).
- Ethos lane: the lane trusts the attester's off-chain checks (profile ownership, score). A leaked attester key can
  open at most `maxLinesPerEpoch` lines per epoch, at most `maxOutstanding` in total, each needing a fresh owner,
  agent and profile id, and each loss is the lane root's own stake (rotate with `setAttester`). Sybils with real
  Ethos profiles of 1400+ are the residual, bounded the same way.
- Token seat vault: the burn deters a self-default only while the stake is worth more than the line. `resize` follows
  the oracle, so the vault trusts the oracle within the cut limit: a price pumped long enough to pass the oracle can
  halve the stake requirement once a day (never below `minStakePerUsd`); a price crash only raises it (and anyone can
  then trim under-covered unused lines). Loans already drawn are never touched, so a borrower who drew the full line
  before a crash keeps it; the loss is the root's stake, bounded by `vouchCap`, `epochCap` and the breaker.
- A seat answers for every loan of its agent, including one taken by a buyer in the same block as a sale (before
  anyone `refresh`es). Sellers should `close` before selling.
- The lane's and vault's breakers use fixed 30-day windows (a burst straddling two windows can lose up to twice the
  limit before tripping); `vouchCap` / `maxOutstanding` remain the hard bound.
- `IPriceOracle` prices are in USDG units per whole token (6 decimals), so a token under $0.000001 cannot be priced;
  the timelock can always set `stakePerUsd` directly.
- BuyAndBack: whoever sandwiches a buy can take at most `maxSlippageBps` of one chunk per `gap`; the oracle bounds the
  rest. The swap adapter is trusted only to perform a swap: a malicious adapter can at worst make `buy` revert.
- Gas: the pool forwards 800k gas to a root's default hook and refuses `markDefault` with less, so keepers must send
  roughly 850k+ gas to `markDefault` on lane / vault loans (wallets using `eth_estimateGas` find it; simulators that
  scale the gas used do not). `distribute` needs about 150k gas left per paying leg.
- Contracts are not upgradeable. Runtime sizes: TokenSeatVault 23.0 kB, EthosLane 19.0 kB, PoolSteward 11.6 kB,
  BuyAndBack 9.2 kB, RevenueRouter 6.4 kB (all under 24,576 B).
- No external audit. Internal tests only (below).

## Tests

```
cd contracts
forge test --match-path 'test/v2/gov/*' --out out-m5b --cache-path cache-m5b
```

132 tests in 10 suites: PoolSteward (35), EthosLane (27), TokenSeatVault (26), RevenueRouter (12), BuyAndBack (12),
GuardianPause (10), DeployV2Gov (2: refuses chain 4663; a local run wires everything to the timelock), and 8 invariants (256 runs x depth 100 each): steward S1 params always inside policy, S2 the
guardian never ends a pause and the pool is paused whenever the steward is, S3 ownership and reserve keep; vault V1
USDG backing >= open lines + locked fees, V2 tokens held == recorded stakes, V3 vouch cap / no bad debt / share price
never falls / repay and default never stuck; lane E1 epoch and outstanding caps, E2 backing and every default processed.

Local end to end on anvil (never a real chain), three phases with time moved in between:

```
anvil --port 8553
FOUNDRY_BROADCAST=/tmp/somewhere forge script script/DeployV2Gov.s.sol:DeployV2Gov --sig "e2ePhase1()" \
  --rpc-url http://127.0.0.1:8553 --broadcast --slow          # prints E2E_* addresses; export them
cast rpc evm_increaseTime 3601 --rpc-url http://127.0.0.1:8553 && cast rpc evm_mine --rpc-url http://127.0.0.1:8553
forge script ... --sig "e2ePhase2()" ...                       # prints E2E_BOB_AGENT; export it
cast rpc evm_increaseTime 1209600 ... && cast rpc evm_mine ...
forge script ... --sig "e2ePhase3()" ...
```

Phase 1 deploys pool + mocks + the set, hands the pool to the steward, funds roots and a lender, schedules a timelock
batch (roots accept ownership, fee 100 -> 150 bps through the steward, split 40/40/20). Phase 2 executes the batch,
opens an Ethos line (attester signs a 1500 score) and a token seat (100,000 tMIRAI for 50 USDG), borrows on both, and
the guardian pauses the pool. Phase 3 lets anyone resume the pool after the pause, marks the seat loan defaulted (75,000
tMIRAI to the sink, 25,000 back), collects the lane's fees, sweeps the reserve, distributes it and buys $MIRAI.

## Mainnet deployment (not done; needs the owner's go-ahead)

`DeployV2Gov.s.sol` refuses chain 4663. Mainnet would need:

1. A real Safe. On 2026-11-30 the deployments file's `safe` (`0xB787…26BE`) is an EOA with an EIP-7702 delegation
   (23 bytes of code) and the pool owner `0xD266…6CeB` is a plain EOA, so a multisig has to be created first.
2. The attester: a dedicated server key (not the invite signer), kept on the server that reads the Ethos API.
3. The $MIRAI token address once it launches (until then: `MIRAI_TOKEN`, `PRICE_ORACLE`, `SWAP_ROUTER` = 0, set
   later by the timelock with `setToken` / `setOracle` / `setSwapRouter` / `setSizing`), a USDG price oracle for it
   implementing `IPriceOracle`, and an `IMiraiSwapRouter` adapter for the venue it trades on.
4. Constructor arguments (Robinhood Chain): `TimelockController(172800, [SAFE], [SAFE], 0x0)`;
   `BuyAndBack(USDG 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168, MIRAI|0, ADAPTER|0, ORACLE|0, RECIPIENT|0, timelock,
   GUARDIAN)`; `RevenueRouter(USDG, pool 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1, treasury
   0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0, buyAndBack, timelock, GUARDIAN)`; `PoolSteward(pool, router,
   timelock, GUARDIAN)`; `EthosLane(pool, USDG, registry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432, ATTESTER,
   deployer, GUARDIAN)`; `TokenSeatVault(pool, USDG, registry, MIRAI|0, ORACLE|0, SINK|0, deployer, GUARDIAN)`.
5. Bootstrap (deployer, then handed over): `registerIdentity()` on the lane and the vault, `setPayout(SAFE)` (fixed
   forever), `setFeeRecipient(router)`, optional `setSizing`, `transferOwnership(timelock)`; the Safe schedules and
   later executes `acceptOwnership()` on both through the timelock.
6. Pool handover: check `steward.isWithinPolicy(pool.getParams())` is true (it is for today's parameters); the pool's
   owner `0xD266…6CeB` calls `pool.transferOwnership(steward)`; anyone calls `steward.acceptPoolOwnership()`; verify
   `pool.owner() == steward`. Until the accept, the owner can cancel with `transferOwnership(itself)`.
7. Fund the roots (`lane.fund`, `vault.fund`; at least the pool's `minStake` of 10 USDG each to enroll), point the
   vault keepers at `processDefault` / `expire` / `refresh` / `resize`, and keepers at `steward.sweep` (daily),
   `router.distribute` and `buyBack.buy`.
