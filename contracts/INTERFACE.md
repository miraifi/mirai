# MIRAI contracts: interface reference

USDG credit lines for ERC-8004 AI agents on Robinhood Chain (chain id 4663). This file is the contract
surface for the web app and the indexer. The per-contract tables further down are generated from the
compiled ABIs in `abi/` (solc 0.8.24, shanghai, optimizer 500 runs).

## Contracts

| contract | role |
|---|---|
| `MiraiPool` | the one USDG pool: lenders, root sponsors (backers), agent lines, loans, defaults, reserve |
| `MiraiLens` | pure views: `score`, `creditReport`, `poolStats`, `quoteFee` |
| `InviteBond` | the 5 USDG bond an agent owner posts before a treasury first line |
| `TreasurySponsor` | the treasury as a root sponsor: `sweep`, `firstLine`, `raise`, `reclaim`, `collect` |
| `StockVault` | a root sponsor that vouches lines against stock tokens priced by Chainlink feeds |
| `SeatVault` | a root sponsor that vouches lines behind an owner's platform-token stake, tiers T1..T5 |

All three sponsor contracts expose `sponsorId()` (and `hasSponsorId()`, because registry ids start at 0).

## Units

- USDG amounts: 6 decimals (`5e6` = $5). Every `assets`, `amount`, `principal`, `fee`, `line`, `owed` is USDG base units.
- Pool shares: 12 decimals. Conversions use a virtual offset of `1e6` shares and `1` asset:
  `shares = assets * (totalShares + 1e6) / (totalAssets + 1)` (rounded down).
  `sharePrice()` = USDG per `1e12` shares; it starts at `1e6` (1.000000) and never falls.
- `totalAssets() = liquid + totalPrincipalOut`. The reserve and unclaimed sponsor fees are not lender assets.
- Times are unix seconds; `term` is seconds. bps = 1/10,000.
- `dollarDaysRepaid` = sum of `principal * min(heldSeconds, term) / 86400` in USDG base units (so `455e6` = 455 $-days).

## Addresses

- Robinhood Chain: identity registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`.
- MIRAI mainnet addresses: not deployed yet (`script/Deploy.s.sol` writes `deployments/<chainId>.json` on broadcast).
- Local anvil: `script/DeployLocal.s.sol` writes `deployments/local.json` with every address (`registry`, `usdg`,
  `pool`, `lens`, `inviteBond`, `treasury`, `stockVault`, `seatVault`, `stockToken`, `stockFeed`, `seatToken`,
  `seatOracle`), the three sponsor ids, `deployer`, `safe`, `inviteSigner`, `chainId` and `deployBlock`.

## EIP-712

Signatures are 65 bytes `r || s || v`. Both checks use OpenZeppelin `SignatureChecker`, so a smart-wallet owner
(ERC-1271) works too. Each domain is also readable on chain through ERC-5267 `eip712Domain()`.

### Consent (signed by the agent NFT owner, verified by `MiraiPool`)

```
domain = { name: "MiraiPool", version: "1", chainId, verifyingContract: <MiraiPool address> }
Consent(uint256 agentId,uint256 sponsorId,address owner,uint256 maxPremiumBps,uint256 nonce,uint256 deadline)
CONSENT_TYPEHASH = 0xbca583b13bf534166be723efb7365f166c39ae7b28705b4bf122ac7f1b756d39
```

- `owner` must equal `registry.ownerOf(agentId)` when the consent is used, so it dies when the NFT is sold.
- `sponsorId` names the one sponsor that may use it (`ConsentMismatch` otherwise); the caller must be that
  sponsor's owner or operator. `premiumBps` passed to `vouchWithConsent` must be `<= maxPremiumBps` and `<= 200`.
- `nonce` is single use per owner (any value; `consentNonceUsed(owner, nonce)`); `cancelConsentNonce(nonce)` burns one.
- Valid while `block.timestamp <= deadline`.
- `pool.hashConsent(Consent)` returns the digest to sign, for checks.

```js
// viem
const consent = { agentId, sponsorId, owner, maxPremiumBps: 0n, nonce, deadline };
const sig = await wallet.signTypedData({
  domain: { name: "MiraiPool", version: "1", chainId: 4663, verifyingContract: POOL },
  types: { Consent: [
    { name: "agentId", type: "uint256" }, { name: "sponsorId", type: "uint256" },
    { name: "owner", type: "address" }, { name: "maxPremiumBps", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ] },
  primaryType: "Consent", message: consent });
```

### Invite (signed by the treasury's `inviteSigner`, verified by `TreasurySponsor`)

```
domain = { name: "MiraiTreasury", version: "1", chainId, verifyingContract: <TreasurySponsor address> }
Invite(uint256 agentId,address owner,uint256 expiry)
INVITE_TYPEHASH = 0xdc14c279e54ec276582e5bbde6d5922616067fd1ab6e4e9e22e16e3f6e4e0e53
```

`owner` is the agent's current owner; `expiry` is the same value passed to `firstLine` (uint64 there).
`treasury.hashInvite(agentId, owner, expiry)` returns the digest.

Both typed-data shapes above were signed with `cast wallet sign --data` in the anvil run and matched the
on-chain digests exactly.

## Parameters and defaults

### MiraiPool `getParams()` (owner `setParams(Params)`, emits `ParamsUpdated()`)

| field | type | default | hard bound in `setParams` |
|---|---|---|---|
| minLoan | uint64 | 5e6 ($5) | >= 1, <= maxLoan |
| maxLoan | uint64 | 500e6 ($500) | <= 100,000e6 |
| minTerm | uint32 | 86400 (1 d) | >= 1 h, <= maxTerm |
| maxTerm | uint32 | 2592000 (30 d) | <= 365 d |
| grace | uint32 | 259200 (3 d) | 1 d .. 30 d |
| feeBps | uint16 | 100 (1% per 30 d) | 1 .. 500 |
| sponsorFeeBps | uint16 | 2500 | sponsor + protocol <= 7500 |
| protocolFeeBps | uint16 | 2500 | (lenders keep the rest, >= 25%) |
| minStake | uint64 | 10e6 ($10) | <= 1,000,000e6 |
| maxUtilizationBps | uint16 | 10000 | <= 10000 |
| keeperBounty | uint64 | 0 | <= 100e6 (paid from the reserve, capped by it) |
| minScoreTerm | uint32 | 604800 (7 d) | <= 30 d |
| earlyExitBps | uint16 | 50 (0.5%) | <= 200 |
| earlyExitWindow | uint32 | 604800 (7 d) | <= 30 d |
| reserveFloor | uint64 | 25e6 | `withdrawReserve` never leaves less than this |

Constants: `MAX_PREMIUM_BPS = 200` (2% per 30 d), `FEE_PERIOD = 30 days`, `HOOK_GAS = 800000`,
`VIRTUAL_SHARES = 1e6`, `VIRTUAL_ASSETS = 1`, `ONE_SHARE = 1e12`.

### InviteBond

`bondAmount = 5e6`, `minHold = 4 days`, `safe` (slash destination). Owner: `setParams(bondAmount, minHold)`, `setSafe`.

### TreasurySponsor `treasuryParams()` (owner `setTreasuryParams`)

`firstLineAmount 5e6`, `raiseAmount 25e6`, `epochCap 1000e6` (new first lines per 7-day epoch),
`raiseEpochCap 500e6`, `reserveBps 0`, `maxFirstLinesPerOwner 2`, `raiseMinQualified 3`, `raiseMinAge 14 d`,
`idlePeriod 30 d`, `raiseMinScore 100`. Epoch index = `block.timestamp / 604800`; `epochRoom()` gives what is left.

### StockVault `vaultParams()` (owner `setVaultParams`)

`maxLine 500e6`, `maxAge 2 days` (older feed answer = stale), `maxMoveBps 1000` (a >10% move between the last
two feed rounds holds new lines), `seizeBps 12000` (keep 120% of owed on default), `epochCap 1000e6` per 7 days.
Per token (`listToken(token, feed, ltvBps, status)`): `ltvBps` 2500..7000, status `0 Open / 1 Hold / 2 Closed`.

### SeatVault `seatParams()` (owner `setSeatParams`)

`maxPriceAge 45 min`, `baseCoverBps 20000` (stake >= 2x line), `stressCoverBps 30000` (3x when the oracle says
volatile or the price is stale), `minOpenLine 25e6`, `tierWait 14 d`, `loansPerTier 3`, `minCountedTerm 8 d`,
`maxCountedTerm 10 d`, `minHeld 7 d`, `maxLoanTerm 10 d` (set as the pool term cap of the vault's sponsor id),
`ownerCooldown 7 d`, `releaseDelay 7 d`, `burnBps 7500`, `bookFeeBps 7500`.
Tier ceilings (`tierCeiling(t)`): T1 50e6, T2 100e6, T3 175e6, T4 300e6, T5 500e6.
Oracle: `IPriceOracle.getPrice(token) returns (uint256 price, uint256 updatedAt, bool volatile_)`, price = USDG
base units per one whole token.

## Pool events the indexer reads (exact)

```
Deposited(address indexed lender, address indexed receiver, uint256 assets, uint256 shares)
Withdrawn(address indexed owner, address indexed receiver, uint256 assets, uint256 shares, uint256 fee)
RootEnrolled(uint256 indexed sponsorId, address indexed owner, uint256 assets, uint256 shares)
StakeAdded(uint256 indexed sponsorId, uint256 assets, uint256 shares)
StakeRemoved(uint256 indexed sponsorId, uint256 assets, uint256 shares)
Vouched(uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 premiumBps, uint256 newLine)
Unvouched(uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 newLine)
Borrowed(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 principal, uint256 fee, uint256 term, uint256 dueAt, address to)
Repaid(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 principal, uint256 fee, address payer, bool late)
Defaulted(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 owed, uint256 sharesBurned)
Left(uint256 indexed agentId, uint256 indexed sponsorId)
SponsorFeesClaimed(uint256 indexed sponsorId, address indexed to, uint256 amount)
ParamsUpdated()
OperatorSet(uint256 indexed identityId, address indexed operator, bool allowed)
```

Meaning of the amounts:
- `Borrowed.fee` and `Repaid.fee` = base fee + premium (everything the agent pays on top of principal).
  `loans(id)` has them apart (`fee` = base fee, `premium`).
- `Withdrawn.assets` / `StakeRemoved.assets` are net of the early-exit fee; `Withdrawn.fee` is the part kept by the pool.
- `Defaulted.owed` = principal + base fee + premium; `sharesBurned` are the sponsor's locked shares burned to
  cover principal + base fee.
- `Unvouched.newLine == 0` means the line was cleared (the agent has no sponsor any more).

Auxiliary pool events: `CustodianSet`, `ReserveFunded`, `ReserveWithdrawn`, `KeeperBountyPaid`, `SponsorHookSet`,
`SponsorMaxTermSet`, `SponsorHookCalled(loanId, hook, success)`, `ConsentNonceCancelled`, plus OpenZeppelin
`Paused`/`Unpaused`/`OwnershipTransferStarted`/`OwnershipTransferred`.

## Formulas

- `free(r) = backing(r) - delegatedOut(r) - feeLocked(r)` (floored at 0); `backing(r)` = value of r's locked shares.
- `available(a) = delegatedIn(a) - principalOut(a)` (`lineOf(a)` returns `(sponsorId, line, principalOut, available)`, all 0 without a line).
- Borrow: `fee = ceil(P * feeBps * term / (10000 * 30 d))`, `premium = ceil(P * premiumBps * term / (10000 * 30 d))`,
  both fixed at borrow and due in full even on early repay; requires `fee <= free(sponsor)` (the fee is locked in the
  sponsor's stake), `(principalOut + P) <= totalAssets * maxUtilizationBps / 10000`, `fee + premium <= maxFee`.
  `lens.quoteFee(agentId, amount, term)` returns `(fee, premium)`.
- Repay: sponsor gets `floor(fee * sponsorFeeBps / 10000) + premium`, reserve gets `floor(fee * protocolFeeBps / 10000)`,
  lenders keep the rest inside the pool (share price rises). Due = `principal + fee + premium`.
- Default (anyone, when `block.timestamp > defaultableAt = dueAt + grace`): burn
  `ceil((P + fee) * (totalShares + 1e6) / (totalAssets + 1))` of the sponsor's shares; `delegatedOut/In -= P`;
  `childrenDefaulted(sponsor) += 1`; agent `defaulted = true` forever; `ownerDefaults(owner at borrow) += 1` (that
  owner's agents cannot borrow unless `isCustodian(owner)`); keeper bounty from the reserve; then the sponsor hook.
- Early exit: `withdraw` within `earlyExitWindow` of the receiver's `lastDepositAt`, and `removeStake` within the
  window of the sponsor's `lastStakeAt`, keep `ceil(gross * earlyExitBps / 10000)` in the pool.
- Score (`lens.score`): `defaulted ? 0 : max(0, min(400, dollarDays/$10) + min(200, 20*qualified) + min(150, line/$5)
  + min(150, 2*daysEnrolled) - 75*childrenDefaulted - 10*lateCount)`; `daysEnrolled` counts from the agent's first line.

## Payout lock (sponsor contracts)

`TreasurySponsor`, `StockVault` and `SeatVault` each have `payout`: the only address unlocked capital or fees may
ever be sent to. The owner sets it once with `setPayout(address)` (`PayoutSet`); a second call reverts `PayoutLocked`,
so a leaked admin key cannot redirect the money. `unstake(shares, to)`, `StockVault.collectFees(to)` and
`SeatVault.withdrawBuffer(to, amount)` revert `PayoutNotSet` before it is set and `NotPayout` for any other `to`.
`unstake` only releases idle capital: the pool refuses what still backs a line or a locked fee (`InsufficientFree`)
and more than its cash (`InsufficientLiquidity`); within `earlyExitWindow` of the last stake it keeps `earlyExitBps`.
`script/Deploy.s.sol` locks `PAYOUT` (default `SAFE`) on all three and refuses to run on chain 4663 while `SAFE` or
`PAYOUT` is the deployer.

## Who may call what

- Sponsor actions (`enrollRoot`, `addStake`, `removeStake`, `vouch*`, `unvouch`, `claimSponsorFees`,
  `setSponsorHook`, `setSponsorMaxTerm`): `ownerOf(sponsorId)` or an operator that owner approved with
  `setOperator(id, operator, true)`. Approvals are stored per owner, so they lapse when the NFT changes hands.
- Agent actions (`borrow`, `leave`): `ownerOf(agentId)`, `registry.getAgentWallet(agentId)`, or an operator.
- Anyone: `repay`, `markDefault`, `fundReserve`, `bond.slash`, `treasury.sweep/collect/firstLine/raise/reclaim`,
  `stockVault.processDefault/finalize`, `seatVault.recordLoan/promote/processDefault/finalize`, `*.fund`.
- `pause()` stops `deposit`, `enrollRoot`, `addStake`, `borrow`; `withdraw`, `removeStake`, `repay`, `markDefault`,
  vouching and claims always work.
- Sponsor hook: after a default the pool calls `ISponsorHook(hook).onDefault(loanId, agentId, owed)` with exactly
  `HOOK_GAS` gas and ignores failure (no return data is copied). `hook` = `sponsorInfo(id).hook` if set, otherwise the
  sponsor identity's owner when it is a contract. The vaults set themselves as hook and also expose
  `processDefault(loanId)` for anyone to settle a default whose hook did not run.

## Flows (frontend cheat sheet)

1. Lend: `usdg.approve(pool, x)` then `pool.deposit(x, me, minShares)`; exit with `pool.withdraw(shares, me, minAssets)`.
2. Back agents: `registry.register()` -> `usdg.approve` -> `pool.enrollRoot(id, >= 10e6)` -> get the agent owner's
   Consent signature -> `pool.vouchWithConsent(id, agentId, amount, premiumBps, consent, sig)`.
3. Treasury first line: owner `usdg.approve(bond, 5e6)` + `bond.postBond(agentId)` -> backend signs Invite ->
   owner signs Consent naming `treasury.sponsorId()` -> anyone `treasury.firstLine(agentId, expiry, invite, consent, consentSig)`.
4. Borrow: `pool.borrow(agentId, amount, term, to, maxFee)`; repay: `usdg.approve(pool, due)` + `pool.repay(loanId, agentId, due)`.
5. Stock line: `stock.approve(stockVault, n)` + `stockVault.deposit(agentId, stock, n, consent, sig)` (consent names
   `stockVault.sponsorId()`; top-ups may pass an empty consent) -> `stockVault.close(agentId)` when no loan is open.
6. Seat line: `token.approve(seatVault, n)` + `seatVault.open(agentId, n, line, consent, sig)`; after each repaid loan
   anyone may call `seatVault.recordLoan(loanId)`; `requestRelease` then `release` after 7 days.

## Generated ABI listing

### MiraiPool

constructor: `constructor(address /*IERC20*/ asset_, address /*IIdentityRegistry*/ registry_, address owner_)`

**Write functions**

| selector | signature |
|---|---|
| `0x79ba5097` | `acceptOwnership()` |
| `0xfd2b5202` | `addStake(uint256 sponsorId, uint256 assets) returns (uint256 shares)` |
| `0x1a29492b` | `borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee) returns (uint256 loanId)` |
| `0x478ad065` | `cancelConsentNonce(uint256 nonce)` |
| `0x0d9f8914` | `claimSponsorFees(uint256 sponsorId, address to) returns (uint256 amount)` |
| `0xbc157ac1` | `deposit(uint256 assets, address receiver, uint256 minShares) returns (uint256 shares)` |
| `0x913768be` | `enrollRoot(uint256 sponsorId, uint256 assets) returns (uint256 shares)` |
| `0x75c54224` | `fundReserve(uint256 amount)` |
| `0x67dfd4c9` | `leave(uint256 agentId)` |
| `0xe1d927c8` | `markDefault(uint256 loanId)` |
| `0x8456cb59` | `pause()` |
| `0x2d67f0b9` | `removeStake(uint256 sponsorId, uint256 shares) returns (uint256 assets)` |
| `0x715018a6` | `renounceOwnership()` |
| `0x895a7485` | `repay(uint256 loanId, uint256 expectedAgentId, uint256 maxDue)` |
| `0x1f49d1f1` | `setCustodian(address account, bool allowed)` |
| `0x16d4b2ed` | `setOperator(uint256 identityId, address operator, bool allowed)` |
| `0x7dd8af88` | `setParams(Params p)` |
| `0x3c85c980` | `setSponsorHook(uint256 sponsorId, address hook)` |
| `0xaa08acac` | `setSponsorMaxTerm(uint256 sponsorId, uint32 maxTerm)` |
| `0xf2fde38b` | `transferOwnership(address newOwner)` |
| `0x3f4ba83a` | `unpause()` |
| `0x7785f295` | `unvouch(uint256 agentId, uint256 amount)` |
| `0x6f300cc5` | `vouch(uint256 sponsorId, uint256 agentId, uint256 amount)` |
| `0xeb25e1ea` | `vouchWithConsent(uint256 sponsorId, uint256 agentId, uint256 amount, uint256 premiumBps, Consent c, bytes sig)` |
| `0xe63697c8` | `withdraw(uint256 shares, address receiver, uint256 minAssets) returns (uint256 assets)` |
| `0x1c58ce14` | `withdrawReserve(address to, uint256 amount)` |

**Views**

| selector | signature |
|---|---|
| `0x249d39e9` | `BPS() view returns (uint256)` |
| `0x6a86ac38` | `CONSENT_TYPEHASH() view returns (bytes32)` |
| `0x4b79bc06` | `FEE_PERIOD() view returns (uint256)` |
| `0x4006522b` | `HOOK_GAS() view returns (uint256)` |
| `0x711b7a0c` | `MAX_PREMIUM_BPS() view returns (uint256)` |
| `0xb7d122b5` | `ONE_SHARE() view returns (uint256)` |
| `0xb6608409` | `VIRTUAL_ASSETS() view returns (uint256)` |
| `0x88c47f68` | `VIRTUAL_SHARES() view returns (uint256)` |
| `0xad9975e5` | `agentRecord(uint256 agentId) view returns (AgentRecord)` |
| `0x38d52e0f` | `asset() view returns (address /*IERC20*/)` |
| `0x389c1824` | `consentNonceUsed(address, uint256) view returns (bool)` |
| `0x07a2d13a` | `convertToAssets(uint256 shares) view returns (uint256)` |
| `0xc6e6f592` | `convertToShares(uint256 assets) view returns (uint256)` |
| `0xe8fe7bff` | `defaultCount() view returns (uint256)` |
| `0xa04d7a3e` | `defaultsUnder(uint256, uint256) view returns (uint256)` |
| `0x84b0196e` | `eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)` |
| `0xd8ccd0f3` | `free(uint256 sponsorId) view returns (uint256)` |
| `0x5e615a6b` | `getParams() view returns (Params)` |
| `0x2235f998` | `hashConsent(Consent c) view returns (bytes32)` |
| `0x609c6d7f` | `isAuthorized(uint256 identityId, address account) view returns (bool)` |
| `0xb0aa98c7` | `isBlocked(uint256 agentId) view returns (bool)` |
| `0x35c80c8c` | `isCustodian(address) view returns (bool)` |
| `0x4c12a791` | `isOperator(uint256 identityId, address owner_, address operator) view returns (bool)` |
| `0xc31295d4` | `lastDepositAt(address) view returns (uint256)` |
| `0xf0a73d60` | `lineOf(uint256 agentId) view returns (uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available)` |
| `0x1c86bc85` | `lines(uint256 agentId) view returns (Line)` |
| `0xa68fee87` | `liquid() view returns (uint256)` |
| `0xce63094d` | `loanCount() view returns (uint256)` |
| `0xe1ec3c68` | `loans(uint256 loanId) view returns (Loan)` |
| `0x8da5cb5b` | `owner() view returns (address)` |
| `0x2176181c` | `ownerDefaults(address) view returns (uint256)` |
| `0x5c975abb` | `paused() view returns (bool)` |
| `0xe30c3978` | `pendingOwner() view returns (address)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0x1a06be14` | `repaidCount() view returns (uint256)` |
| `0xcd3293de` | `reserve() view returns (uint256)` |
| `0x87269729` | `sharePrice() view returns (uint256)` |
| `0xf5eb42dc` | `sharesOf(address) view returns (uint256)` |
| `0xbe0eb5bc` | `sponsorInfo(uint256 sponsorId) view returns (SponsorView v)` |
| `0x01e1d114` | `totalAssets() view returns (uint256)` |
| `0x4986bd50` | `totalBadDebt() view returns (uint256)` |
| `0x6d7c218b` | `totalLent() view returns (uint256)` |
| `0xeff173f2` | `totalPrincipalOut() view returns (uint256)` |
| `0xa72dad05` | `totalRepaid() view returns (uint256)` |
| `0x3a98ef39` | `totalShares() view returns (uint256)` |
| `0x0973c293` | `totalSponsorFees() view returns (uint256)` |

**Events**

| topic0 | event |
|---|---|
| `0xb2c13c311115201067df774f06453476476f0bc8cd6c6f57e51df4d124779aee` | `Borrowed(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 principal, uint256 fee, uint256 term, uint256 dueAt, address to)` |
| `0x96ed7153a72d6d2bf7b3461ff48d5d0cfab87a6a4838d12789190fafa28e2d37` | `ConsentNonceCancelled(address indexed owner, uint256 nonce)` |
| `0x8ba69cfc061bc5317ea26989000c52d230a731bb6a8ba331663b306aa0df20d8` | `CustodianSet(address indexed account, bool allowed)` |
| `0xd6a6b52ee2df8249725949467db2bc1eea9361f5f13704314b2b8dcc5356dd14` | `Defaulted(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 owed, uint256 sharesBurned)` |
| `0xf5681f9d0db1b911ac18ee83d515a1cf1051853a9eae418316a2fdf7dea427c5` | `Deposited(address indexed lender, address indexed receiver, uint256 assets, uint256 shares)` |
| `0x0a6387c9ea3628b88a633bb4f3b151770f70085117a15f9bf3787cda53f13d31` | `EIP712DomainChanged()` |
| `0x660239ef5daac295c5ff0a1cb79f07d9b42d2de681cd972c84d43291c3870753` | `KeeperBountyPaid(uint256 indexed loanId, address indexed keeper, uint256 amount)` |
| `0x1b609b76d26520d2c33559204784d169af1ca663b3d62afa7dd461efd0fee4fc` | `Left(uint256 indexed agentId, uint256 indexed sponsorId)` |
| `0x945f365bff09a1c476058e813dbc90d95181b646d4761d8695c78a96a815f3c4` | `OperatorSet(uint256 indexed identityId, address indexed operator, bool allowed)` |
| `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` |
| `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` |
| `0x4e5005547c24dfd12003c2845fd20f2071c49fa3cd30b0be7a064e3f4c3f8d2a` | `ParamsUpdated()` |
| `0x62e78cea01bee320cd4e420270b5ea74000d11b0c9f74754ebdbfc544b05a258` | `Paused(address account)` |
| `0xfbf1206e512c60a4dd31605bdca067249a7aaf73bb0be8ae6360e6ebe01a3e14` | `Repaid(uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 principal, uint256 fee, address payer, bool late)` |
| `0xb52b99b9e83551fcbd069b559cc3e823e2a1a3bad8ece46561ea77524394c850` | `ReserveFunded(address indexed from, uint256 amount)` |
| `0xcf3e2ed8c545de2d902ea60194df2faa514dad26e69937899d836f775b6973a8` | `ReserveWithdrawn(address indexed to, uint256 amount)` |
| `0x1dc27020cdfa892ad2529bfbd7775d35d62780a7e2c06632f3d039a894dcd4fb` | `RootEnrolled(uint256 indexed sponsorId, address indexed owner, uint256 assets, uint256 shares)` |
| `0xaa4b7f3d0b9b24b7f4b6904f50299bca407e9e106d6cdf23ded6d8ee11f45863` | `SponsorFeesClaimed(uint256 indexed sponsorId, address indexed to, uint256 amount)` |
| `0xe4e305d2781522f96ee620d5715aa0d3d10f3c235ee46e1c3d5f03913fe84bf4` | `SponsorHookCalled(uint256 indexed loanId, address indexed hook, bool success)` |
| `0xa1edc752b7150793c198db2d3a6515f6871d3f09643146f0964ec75fe3f52531` | `SponsorHookSet(uint256 indexed sponsorId, address hook)` |
| `0x2b363a4df2ca739f3dcd5f174d305f1be3fc90d4a87e332822bdbcd6dfe75f41` | `SponsorMaxTermSet(uint256 indexed sponsorId, uint256 maxTerm)` |
| `0x4edac3f1611b36f1e0066481b28d8165ccae68a50fae8607f08545ab21112e61` | `StakeAdded(uint256 indexed sponsorId, uint256 assets, uint256 shares)` |
| `0xc5eed6c11d5f3be60c98f05a1b832b452c6295f9abee839f2202d0f7c37bc276` | `StakeRemoved(uint256 indexed sponsorId, uint256 assets, uint256 shares)` |
| `0x5db9ee0a495bf2e6ff9c91a7834c1ba4fdd244a5e8aa4e537bd38aeae4b073aa` | `Unpaused(address account)` |
| `0x8b28de604075dff119c6b0dfaacbdb9785e71214b6494176e4f821a265f2585d` | `Unvouched(uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 newLine)` |
| `0xa8c32c8d41712c25f951dc34a8740489675d881c099b5a1641efdec4d7a957d9` | `Vouched(uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 premiumBps, uint256 newLine)` |
| `0x3cae9923fd3c2f468aa25a8ef687923e37f957459557c0380fd06526c0b8cdbc` | `Withdrawn(address indexed owner, address indexed receiver, uint256 assets, uint256 shares, uint256 fee)` |

**Errors** (selector: name)

`0x9561659b` AgentDefaulted() · `0xfdde5dce` AgentHasOtherSponsor() · `0xc506f361` AgentMismatch() · `0x6d6d97d9` AlreadyEnrolled() · `0x5cd5d233` BadSignature() · `0x389f7e11` BelowMinStake() · `0x54c658ed` BelowReserveFloor() · `0xc479e86d` ConsentExpired() · `0x6be477ad` ConsentMismatch() · `0xc5e190e7` ConsentOwnerChanged() · `0xceb96f29` ConsentReplayed() · `0xf12187e2` DueTooHigh() · `0xd93c0665` EnforcedPause() · `0xbb1e8fa7` ExceedsAvailable() · `0x5bac6ff8` ExceedsUnused() · `0x8dfc202b` ExpectedPause() · `0xcd4e6167` FeeTooHigh() · `0xfa9ec973` InsufficientFree() · `0x4206fa3c` InsufficientGasForHook() · `0xbb55fd27` InsufficientLiquidity() · `0x39996567` InsufficientShares() · `0xa86b6512` InvalidParams() · `0xb3512b0c` InvalidShortString() · `0x9ba35f96` LoanNotOpen() · `0x2b6f36e3` LoanOpen() · `0x621b3f4f` LoanOutOfBounds() · `0x4f4eaaee` NoLine() · `0xea8e4eb5` NotAuthorized() · `0x77e951e4` NotDefaultable() · `0xc950bf92` NotEnrolled() · `0x12bc81f2` NotLineSponsor() · `0x1e4fbdf7` OwnableInvalidOwner(address owner) · `0x118cdaa7` OwnableUnauthorizedAccount(address account) · `0x673d6eed` OwnerDefaulted() · `0x80b11bc6` PremiumNotConsented() · `0x6a435c3f` PremiumTooHigh() · `0x3ee5aeb5` ReentrancyGuardReentrantCall() · `0x6dfcc650` SafeCastOverflowedUintDowncast(uint8 bits, uint256 value) · `0x5274afe7` SafeERC20FailedOperation(address token) · `0x7dd37f70` Slippage() · `0x305a27a9` StringTooLong(string str) · `0xc81fec7d` TermOutOfBounds() · `0xaa579ecb` UtilizationCap() · `0xd92e233d` ZeroAddress() · `0x1f2a2005` ZeroAmount() · `0x9811e0c7` ZeroShares()

### MiraiLens

constructor: `constructor(address /*IMiraiPool*/ pool_, address /*IIdentityRegistry*/ registry_)`

**Write functions**

| selector | signature |
|---|---|

**Views**

| selector | signature |
|---|---|
| `0xb12a0070` | `AGE_CAP() view returns (uint256)` |
| `0x562eb644` | `BACKING_CAP() view returns (uint256)` |
| `0x0dea72cb` | `CHILD_DEFAULT_PENALTY() view returns (uint256)` |
| `0xab7f557d` | `DOLLAR_DAYS_CAP() view returns (uint256)` |
| `0x177fb4f2` | `LATE_PENALTY() view returns (uint256)` |
| `0x27ff6223` | `MAX_SCORE() view returns (uint256)` |
| `0xb23eed98` | `QUALIFIED_CAP() view returns (uint256)` |
| `0xfff59127` | `creditReport(uint256 agentId) view returns (MiraiLens.Report rep)` |
| `0x16f0115b` | `pool() view returns (address /*IMiraiPool*/)` |
| `0xf540a21f` | `poolStats() view returns (MiraiLens.PoolStats s)` |
| `0xf0ec8aae` | `quoteFee(uint256 agentId, uint256 amount, uint256 term) view returns (uint256 fee, uint256 premium)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0xd1730f1f` | `score(uint256 agentId) view returns (uint256)` |

### InviteBond

constructor: `constructor(address /*IMiraiPool*/ pool_, address /*IERC20*/ usdg_, address /*IIdentityRegistry*/ registry_, address safe_, address owner_)`

**Write functions**

| selector | signature |
|---|---|
| `0x79ba5097` | `acceptOwnership()` |
| `0xd89b73d0` | `postBond(uint256 agentId)` |
| `0x715018a6` | `renounceOwnership()` |
| `0xc0324c77` | `setParams(uint256 bondAmount_, uint256 minHold_)` |
| `0x5db0cb94` | `setSafe(address safe_)` |
| `0x45bc4d10` | `slash(uint256 agentId)` |
| `0xf2fde38b` | `transferOwnership(address newOwner)` |
| `0xc3daab96` | `withdrawBond(uint256 agentId)` |

**Views**

| selector | signature |
|---|---|
| `0x80f323a7` | `bondAmount() view returns (uint256)` |
| `0xc60df258` | `bondOf(uint256 agentId) view returns (InviteBond.Bond)` |
| `0xdd6914e5` | `hasBond(uint256 agentId) view returns (bool)` |
| `0xd471ed75` | `minHold() view returns (uint256)` |
| `0x8da5cb5b` | `owner() view returns (address)` |
| `0xe30c3978` | `pendingOwner() view returns (address)` |
| `0x16f0115b` | `pool() view returns (address /*IMiraiPool*/)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0x186f0354` | `safe() view returns (address)` |
| `0xf5b91b7b` | `usdg() view returns (address /*IERC20*/)` |

**Events**

| topic0 | event |
|---|---|
| `0x7e8024c10e79076fc983395ae5e281756a6dd941b2f596a47b4131be679f8f68` | `BondParamsUpdated(uint256 bondAmount, uint256 minHold)` |
| `0xafde4e40131ac495ebb0e64c79232bb8e3829156d0fba713d597c0735865d873` | `BondPosted(uint256 indexed agentId, address indexed poster, uint256 amount)` |
| `0x24dbd32e6f90c7f45350b3fa0cf8614b4e2a6418e9584821852b346dd86ae5e3` | `BondSlashed(uint256 indexed agentId, address indexed to, uint256 amount)` |
| `0x379aa75a3ce753638a787f85ad8655bba22deba4d9746a0f907b88ab44d18df9` | `BondWithdrawn(uint256 indexed agentId, address indexed to, uint256 amount)` |
| `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` |
| `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` |
| `0x0ba726854996c35c3b65654380d718bfc2515d517bc26790fc8051b1d8da5485` | `SafeUpdated(address safe)` |

**Errors** (selector: name)

`0x9561659b` AgentDefaulted() · `0x2e01e311` BondExists() · `0xa86b6512` InvalidParams() · `0xa5922b8b` LineActive() · `0xdfc19f8e` NoBond() · `0x390772fc` NotAgentOwner() · `0x1c65ea58` NotDefaulted() · `0x1dba048e` NotPoster() · `0x1e4fbdf7` OwnableInvalidOwner(address owner) · `0x118cdaa7` OwnableUnauthorizedAccount(address account) · `0x3ee5aeb5` ReentrancyGuardReentrantCall() · `0x6dfcc650` SafeCastOverflowedUintDowncast(uint8 bits, uint256 value) · `0x5274afe7` SafeERC20FailedOperation(address token) · `0x085de625` TooEarly() · `0xd92e233d` ZeroAddress()

### TreasurySponsor

constructor: `constructor(address /*IMiraiPool*/ pool_, address /*IERC20*/ usdg_, address /*IIdentityRegistry*/ registry_, address /*IInviteBond*/ bond_, address /*IScoreLens*/ lens_, address inviteSigner_, address owner_)`

**Write functions**

| selector | signature |
|---|---|
| `0x79ba5097` | `acceptOwnership()` |
| `0xe5225381` | `collect()` |
| `0xd03b67d3` | `firstLine(uint256 agentId, uint64 expiry, bytes invite, Consent c, bytes consentSig)` |
| `0x004f4803` | `raise(uint256 agentId)` |
| `0x2dabbeed` | `reclaim(uint256 agentId)` |
| `0xcb2f34a4` | `registerIdentity() returns (uint256 id)` |
| `0x715018a6` | `renounceOwnership()` |
| `0xd959fb2e` | `setBond(address /*IInviteBond*/ bond_)` |
| `0xd8d0d1fd` | `setInviteSigner(address signer)` |
| `0x6f338582` | `setLens(address /*IScoreLens*/ lens_)` |
| `0x3a993b40` | `setSponsorId(uint256 id)` |
| `0x75fc3665` | `setTreasuryParams(TreasurySponsor.TreasuryParams tp)` |
| `0x35faa416` | `sweep()` |
| `0xf2fde38b` | `transferOwnership(address newOwner)` |
| `0x8381e182` | `unstake(uint256 shares, address to) returns (uint256 assets)` |

**Views**

| selector | signature |
|---|---|
| `0x249d39e9` | `BPS() view returns (uint256)` |
| `0x3644e515` | `DOMAIN_SEPARATOR() view returns (bytes32)` |
| `0xa0dc2758` | `EPOCH() view returns (uint256)` |
| `0xf4ec87d3` | `INVITE_TYPEHASH() view returns (bytes32)` |
| `0x64c9ec6f` | `bond() view returns (address /*IInviteBond*/)` |
| `0x84b0196e` | `eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)` |
| `0x2f52529a` | `epochRoom() view returns (uint256 epoch, uint256 firstLineRoom, uint256 raiseRoom)` |
| `0x0f466216` | `epochUsed(uint256) view returns (uint256)` |
| `0x00a182e3` | `firstLineUsed(uint256) view returns (bool)` |
| `0x88f28487` | `firstLinesByOwner(address) view returns (uint256)` |
| `0x9d840251` | `hasSponsorId() view returns (bool)` |
| `0xbba65957` | `hashInvite(uint256 agentId, address agentOwner, uint256 expiry) view returns (bytes32)` |
| `0x5e05066b` | `inviteSigner() view returns (address)` |
| `0x112666b7` | `lens() view returns (address /*IScoreLens*/)` |
| `0x4b77a35f` | `lineOpenedAt(uint256) view returns (uint256)` |
| `0x08f6ca6a` | `lineTouchedAt(uint256) view returns (uint256)` |
| `0x150b7a02` | `onERC721Received(address, address, uint256, bytes) pure returns (bytes4)` |
| `0x8da5cb5b` | `owner() view returns (address)` |
| `0xe30c3978` | `pendingOwner() view returns (address)` |
| `0x16f0115b` | `pool() view returns (address /*IMiraiPool*/)` |
| `0x8331bc2a` | `raiseEpochUsed(uint256) view returns (uint256)` |
| `0xfbcd166a` | `raised(uint256) view returns (bool)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0xd5e227b6` | `sponsorId() view returns (uint256)` |
| `0x1a8df654` | `treasuryParams() view returns (TreasurySponsor.TreasuryParams)` |
| `0xf5b91b7b` | `usdg() view returns (address /*IERC20*/)` |

**Events**

| topic0 | event |
|---|---|
| `0x3153d002b244d7427874a391fcd3b7723d75a7a083c9f0aa057ff38d1c23ebce` | `BondSet(address bond)` |
| `0x0a6387c9ea3628b88a633bb4f3b151770f70085117a15f9bf3787cda53f13d31` | `EIP712DomainChanged()` |
| `0x860c0aa5520013080c2f65981705fcdea474d9f7c3daf954656ed5e65d692d1f` | `FeesCollected(uint256 amount)` |
| `0x03a0e0ef16de61085a24c8aa87f84eaebd09339d642ecb6d46cb2a8192f63446` | `FirstLineOpened(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 epoch)` |
| `0x6aab5f45ce8d4cde24fcf9e2ce228a3aeb1e86ac41faacab96ee97a2ef5fe05d` | `InviteSignerSet(address signer)` |
| `0x519e8a8e55654d5847a7c3ccb55a841c2baf1cf351c760a16453d598beda1fda` | `LensSet(address lens)` |
| `0x90f48ddc8ff3fdf38fb18ba5919ed73f51747eff190c7c38a8fe4b3b9d44a2d3` | `LineRaised(uint256 indexed agentId, uint256 added, uint256 newLine)` |
| `0xe2d1fced52ab0a14b470828c44bf75022fd1df8e981e8771d037306925863e04` | `LineReclaimed(uint256 indexed agentId, uint256 amount)` |
| `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` |
| `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` |
| `0xfde04b24b7c12cebb985c0b556183c8717a734158da6fc2eb0978f10c33d3d03` | `SponsorIdSet(uint256 indexed sponsorId)` |
| `0xffad7049c22a3d02f15aeb55a6c09939286949fb38d0b0b4224deb0c4e5da9d3` | `StakeFunded(address indexed from, uint256 assets, uint256 shares)` |
| `0xdf5af837f66db7762831413c3f9b4c182c93a5aea5d464a102fba9581a9421c0` | `StakeUnlocked(address indexed to, uint256 shares, uint256 assets)` |
| `0xe213df20ee37452a08615246f1020ccd3a6e34ff5f6d1ee68368482dd8a26043` | `Swept(uint256 amount, uint256 toReserve, uint256 staked)` |
| `0xf91f1a3b744fedf06b26a416069c7a4930da797c8da631bca237862d6f0a5122` | `TreasuryParamsUpdated()` |

**Errors** (selector: name)

`0x1bb78d8c` AlreadyHadFirstLine() · `0x64f14887` AlreadyRaised() · `0xaab7c7d1` BadInvite() · `0x3f2b1511` EpochCapReached() · `0xa86b6512` InvalidParams() · `0xb3512b0c` InvalidShortString() · `0xf22988b4` InviteExpired() · `0x2b6f36e3` LoanOpen() · `0xdfc19f8e` NoBond() · `0x3f016710` NoSponsorId() · `0x390772fc` NotAgentOwner() · `0xf8eb54de` NotEligible() · `0xea2a938f` NotIdle() · `0x98a94bd6` NotOurLine() · `0x6f61f641` NotPool() · `0x2c90032c` NotTreasuryLine() · `0x351261fc` NothingToSweep() · `0x1e4fbdf7` OwnableInvalidOwner(address owner) · `0x118cdaa7` OwnableUnauthorizedAccount(address account) · `0x3b67d90c` OwnerLimit() · `0x3ee5aeb5` ReentrancyGuardReentrantCall() · `0x5274afe7` SafeERC20FailedOperation(address token) · `0x99c02092` SponsorNotAuthorized() · `0x305a27a9` StringTooLong(string str) · `0xd92e233d` ZeroAddress() · `0x1f2a2005` ZeroAmount()

### StockVault

constructor: `constructor(address /*IMiraiPool*/ pool_, address /*IERC20*/ usdg_, address /*IIdentityRegistry*/ registry_, address treasury_, address owner_)`

**Write functions**

| selector | signature |
|---|---|
| `0x79ba5097` | `acceptOwnership()` |
| `0x0aebeb4e` | `close(uint256 agentId)` |
| `0xa480ca79` | `collectFees(address to) returns (uint256 amount)` |
| `0x7e6f1b1d` | `deposit(uint256 agentId, address token, uint256 amount, Consent c, bytes sig)` |
| `0x05261aea` | `finalize(uint256 agentId)` |
| `0xca1d209d` | `fund(uint256 assets)` |
| `0x786d79db` | `listToken(address token, address /*IAggregatorV3*/ feed, uint16 ltvBps, StockVault.TokenStatus /*uint8*/ status)` |
| `0x34cbc3d6` | `onDefault(uint256 loanId, uint256, uint256)` |
| `0x61385602` | `processDefault(uint256 loanId)` |
| `0xcb2f34a4` | `registerIdentity() returns (uint256 id)` |
| `0x715018a6` | `renounceOwnership()` |
| `0x3a993b40` | `setSponsorId(uint256 id)` |
| `0x15d95a00` | `setTokenStatus(address token, StockVault.TokenStatus /*uint8*/ status)` |
| `0xf0f44260` | `setTreasury(address treasury_)` |
| `0x99fd5a83` | `setVaultParams(StockVault.VaultParams vp)` |
| `0xf2fde38b` | `transferOwnership(address newOwner)` |
| `0x8381e182` | `unstake(uint256 shares, address to) returns (uint256 assets)` |

**Views**

| selector | signature |
|---|---|
| `0x249d39e9` | `BPS() view returns (uint256)` |
| `0xa0dc2758` | `EPOCH() view returns (uint256)` |
| `0x1bfaae1d` | `MAX_LTV_BPS() view returns (uint16)` |
| `0x9cd74eaa` | `MIN_LTV_BPS() view returns (uint16)` |
| `0x9b2cf1a9` | `canOpen(address token) view returns (bool ok)` |
| `0x2328b6aa` | `defaultProcessed(uint256) view returns (bool)` |
| `0x0f466216` | `epochUsed(uint256) view returns (uint256)` |
| `0x9d840251` | `hasSponsorId() view returns (bool)` |
| `0x150b7a02` | `onERC721Received(address, address, uint256, bytes) pure returns (bytes4)` |
| `0x8da5cb5b` | `owner() view returns (address)` |
| `0xe30c3978` | `pendingOwner() view returns (address)` |
| `0x16f0115b` | `pool() view returns (address /*IMiraiPool*/)` |
| `0x99fbab88` | `positions(uint256 agentId) view returns (StockVault.Position)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0xd5e227b6` | `sponsorId() view returns (uint256)` |
| `0xe4860339` | `tokens(address) view returns (address /*IAggregatorV3*/ feed, uint16 ltvBps, StockVault.TokenStatus /*uint8*/ status, uint8 tokenDecimals, uint8 feedDecimals, bool listed)` |
| `0x61d027b3` | `treasury() view returns (address)` |
| `0xf5b91b7b` | `usdg() view returns (address /*IERC20*/)` |
| `0x1eec5a9a` | `valueOf(address token, uint256 amount) view returns (uint256)` |
| `0x9fcc2d75` | `vaultParams() view returns (StockVault.VaultParams)` |

**Events**

| topic0 | event |
|---|---|
| `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` |
| `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` |
| `0xfde04b24b7c12cebb985c0b556183c8717a734158da6fc2eb0978f10c33d3d03` | `SponsorIdSet(uint256 indexed sponsorId)` |
| `0xffad7049c22a3d02f15aeb55a6c09939286949fb38d0b0b4224deb0c4e5da9d3` | `StakeFunded(address indexed from, uint256 assets, uint256 shares)` |
| `0xdf5af837f66db7762831413c3f9b4c182c93a5aea5d464a102fba9581a9421c0` | `StakeUnlocked(address indexed to, uint256 shares, uint256 assets)` |
| `0x291bc8c6238c39ca6a2febf68f6ed5e2cefb6feda97f92874114248d8523fd43` | `StockDeposited(uint256 indexed agentId, address indexed depositor, address indexed token, uint256 amount)` |
| `0x0e30fddab82b2dc5a3911ec963c58dd683c27665bb4b715ea61ca1549a4f4b44` | `StockLineOpened(uint256 indexed agentId, address indexed token, uint256 line, uint256 value)` |
| `0x5606a20d25835a077558288d67725b2397179fb6630019e3b5c3931876117c3c` | `StockReturned(uint256 indexed agentId, address indexed to, address indexed token, uint256 amount)` |
| `0x9b858f9e974bc5b42d88909199d99ecedb2350d95755052f85010b2b11f4548f` | `StockSeized(uint256 indexed agentId, uint256 indexed loanId, address indexed token, uint256 amount, uint256 owed)` |
| `` | `TokenListed(address indexed token, address feed, uint256 ltvBps, StockVault.TokenStatus /*uint8*/ status)` |
| `` | `TokenStatusSet(address indexed token, StockVault.TokenStatus /*uint8*/ status)` |
| `0x3c864541ef71378c6229510ed90f376565ee42d9c5e0904a984a9e863e6db44f` | `TreasurySet(address treasury)` |
| `0xcd74a90c75cc873f6e92de7392eb7ff9750cd7bf6098d0ae71e407ae29881459` | `VaultParamsUpdated()` |

**Errors** (selector: name)

`0x0b581404` AgentBlocked() · `0x2837849d` DefaultPending() · `0x3f2b1511` EpochCapReached() · `0xa86b6512` InvalidParams() · `0x41b7e14c` LineTooSmall() · `0x2b6f36e3` LoanOpen() · `0xe6ce835f` NoDefault() · `0xabf0f034` NoPosition() · `0x3f016710` NoSponsorId() · `0x390772fc` NotAgentOwner() · `0x3cc50b45` NotDepositor() · `0x98a94bd6` NotOurLine() · `0xabe8305f` NotOurLoan() · `0x6f61f641` NotPool() · `0x1e4fbdf7` OwnableInvalidOwner(address owner) · `0x118cdaa7` OwnableUnauthorizedAccount(address account) · `0x3ee5aeb5` ReentrancyGuardReentrantCall() · `0xa8ce4432` SafeCastOverflowedIntToUint(int256 value) · `0x5274afe7` SafeERC20FailedOperation(address token) · `0x99c02092` SponsorNotAuthorized() · `0xbf29203f` TokenNotOpen() · `0xa0f3feea` WrongToken() · `0xd92e233d` ZeroAddress() · `0x1f2a2005` ZeroAmount()

### SeatVault

constructor: `constructor(address /*IMiraiPool*/ pool_, address /*IERC20*/ usdg_, address /*IIdentityRegistry*/ registry_, address owner_)`

**Write functions**

| selector | signature |
|---|---|
| `0x79ba5097` | `acceptOwnership()` |
| `0xac68a748` | `claimFees(uint256 agentId) returns (uint256 amount)` |
| `0x05261aea` | `finalize(uint256 agentId)` |
| `0xca1d209d` | `fund(uint256 assets)` |
| `0x34cbc3d6` | `onDefault(uint256 loanId, uint256, uint256)` |
| `0x9ddcd826` | `open(uint256 agentId, uint256 stakeAmount, uint256 line, Consent c, bytes sig)` |
| `0x61385602` | `processDefault(uint256 loanId)` |
| `0x5455429e` | `promote(uint256 agentId)` |
| `0x826ab747` | `recordLoan(uint256 loanId)` |
| `0xcb2f34a4` | `registerIdentity() returns (uint256 id)` |
| `0x37bdc99b` | `release(uint256 agentId)` |
| `0x715018a6` | `renounceOwnership()` |
| `0x30be5944` | `requestRelease(uint256 agentId, uint256 amount)` |
| `0xea1e6951` | `restakeBuffer(uint256 amount)` |
| `0x7adbf973` | `setOracle(address /*IPriceOracle*/ oracle_)` |
| `0x5acd3b89` | `setPlatformToken(address /*IERC20*/ token, address /*IPriceOracle*/ oracle_)` |
| `0x080f6744` | `setSeatParams(SeatVault.SeatParams sp)` |
| `0x3a993b40` | `setSponsorId(uint256 id)` |
| `0x7b0472f0` | `stake(uint256 agentId, uint256 amount)` |
| `0xf2fde38b` | `transferOwnership(address newOwner)` |
| `0x8381e182` | `unstake(uint256 shares, address to) returns (uint256 assets)` |
| `0x0dce7244` | `withdrawBuffer(address to, uint256 amount)` |

**Views**

| selector | signature |
|---|---|
| `0x249d39e9` | `BPS() view returns (uint256)` |
| `0x03fd2a45` | `DEAD() view returns (address)` |
| `0xaf3a19c7` | `MAX_TIER() view returns (uint8)` |
| `0x68744046` | `books(uint256 agentId) view returns (SeatVault.Book)` |
| `0xedaafe20` | `buffer() view returns (uint256)` |
| `0x2328b6aa` | `defaultProcessed(uint256) view returns (bool)` |
| `0x9d840251` | `hasSponsorId() view returns (bool)` |
| `0x4f339295` | `lastOpenAt(address) view returns (uint256)` |
| `0x81e95138` | `loanRecorded(uint256) view returns (bool)` |
| `0x150b7a02` | `onERC721Received(address, address, uint256, bytes) pure returns (bytes4)` |
| `0x7dc0d1d0` | `oracle() view returns (address /*IPriceOracle*/)` |
| `0x8da5cb5b` | `owner() view returns (address)` |
| `0xe30c3978` | `pendingOwner() view returns (address)` |
| `0xe84deb12` | `platformDecimals() view returns (uint8)` |
| `0xd1b812cd` | `platformToken() view returns (address /*IERC20*/)` |
| `0x16f0115b` | `pool() view returns (address /*IMiraiPool*/)` |
| `0x7b103999` | `registry() view returns (address /*IIdentityRegistry*/)` |
| `0x290c6397` | `seatParams() view returns (SeatVault.SeatParams)` |
| `0xd5e227b6` | `sponsorId() view returns (uint256)` |
| `0x0db960db` | `stakeValue(uint256 amount) view returns (uint256 value, uint256 coverBps)` |
| `0xece4d41d` | `supportedLine(uint256 agentId) view returns (uint256)` |
| `0x4444b41c` | `tierCeiling(uint8 tier) pure returns (uint256)` |
| `0xa63dc919` | `totalBookFees() view returns (uint256)` |
| `0x817b1cd2` | `totalStaked() view returns (uint256)` |
| `0xf5b91b7b` | `usdg() view returns (address /*IERC20*/)` |

**Events**

| topic0 | event |
|---|---|
| `0xf4402ff76f17d187bd95d9a10c9439048c86f82e3ec3087c70fd707e76ce579c` | `BufferRestaked(uint256 amount)` |
| `0x62ca0d7de15cc068977ffa227dead16c52bfdc4120fbe6db81c8d36c305895ee` | `BufferWithdrawn(address indexed to, uint256 amount)` |
| `0x3f32684a32a11dabdbb8c0177de80aa3ae36a004d75210335b49e544e48cd0aa` | `OracleSet(address oracle)` |
| `0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700` | `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)` |
| `0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0` | `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` |
| `0xe9b6b808ecb1f33076d2bd63aedd59cb32e23114008ae966c97fac52673e5eee` | `PlatformTokenSet(address token, address oracle)` |
| `0xc24f7c6c0a10994dffdb7427c030b6afb9c14c588849036190776cacbbdaa084` | `SeatBurned(uint256 indexed agentId, uint256 indexed loanId, uint256 burned, uint256 returned)` |
| `0x149bd48364426c45c138849c9f8b650a23d641de943cf665e87556c55d51a300` | `SeatFeesClaimed(uint256 indexed agentId, address indexed to, uint256 amount)` |
| `0x43432da47f1f352cc7bf04400f45fd1e7ee4e0207d37009f51ae1476a338cda8` | `SeatLineOpened(uint256 indexed agentId, address indexed owner, uint256 line, uint8 tier)` |
| `0xa7804f9e580aa90f1057d91256cb4e7c9ee249ab093cbc21af41fd0c0cff879d` | `SeatLoanRecorded(uint256 indexed loanId, uint256 indexed agentId, bool counted, bool late, uint256 bookFee)` |
| `0x47ff0376399407a61fe9e7508372d1c5c92a1b6adec54ac08d1be2c972aafa18` | `SeatParamsUpdated()` |
| `0x459d5129e700d2465a11f683de5c10daadca8ebc2e6e61ec6c67754c43e225e3` | `SeatReleaseRequested(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 releaseAt)` |
| `0x63d6a23f7f119740226cc14194268e3799fd02b0c992be6bd5c0f565275bc283` | `SeatReleased(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 remaining)` |
| `0x032a55658e328def6c214304d9e9a5bb3aad06232e4b676660ff776dcbf26ae8` | `SeatStaked(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 totalStake)` |
| `0xe9e2d360fa63291b7383e3d3a80526deaaf32ce285be17f9a106a33ab83ed5dd` | `SeatTierChanged(uint256 indexed agentId, uint8 oldTier, uint8 newTier)` |
| `0xfde04b24b7c12cebb985c0b556183c8717a734158da6fc2eb0978f10c33d3d03` | `SponsorIdSet(uint256 indexed sponsorId)` |
| `0xffad7049c22a3d02f15aeb55a6c09939286949fb38d0b0b4224deb0c4e5da9d3` | `StakeFunded(address indexed from, uint256 assets, uint256 shares)` |
| `0xdf5af837f66db7762831413c3f9b4c182c93a5aea5d464a102fba9581a9421c0` | `StakeUnlocked(address indexed to, uint256 shares, uint256 assets)` |

**Errors** (selector: name)

`0x0b581404` AgentBlocked() · `0x103b4afe` AlreadyRecorded() · `0x42f0d4d4` BookOpen() · `0xb0782df7` Cooldown() · `0x2837849d` DefaultPending() · `0x2654bdfd` ExceedsBuffer() · `0x5cef583a` InsufficientCapacity() · `0xf1bc94d2` InsufficientStake() · `0xa86b6512` InvalidParams() · `0xc03f278b` LineOutOfRange() · `0x2b6f36e3` LoanOpen() · `0x005ba38d` NoBook() · `0xe6ce835f` NoDefault() · `0x3213531c` NoRelease() · `0x3f016710` NoSponsorId() · `0x390772fc` NotAgentOwner() · `0xe48cd1ff` NotBookOwner() · `0xf8eb54de` NotEligible() · `0x98a94bd6` NotOurLine() · `0xabe8305f` NotOurLoan() · `0x6f61f641` NotPool() · `0xbdce25bb` NotRepaid() · `0x1e4fbdf7` OwnableInvalidOwner(address owner) · `0x118cdaa7` OwnableUnauthorizedAccount(address account) · `0x3ee5aeb5` ReentrancyGuardReentrantCall() · `0x6dfcc650` SafeCastOverflowedUintDowncast(uint8 bits, uint256 value) · `0x5274afe7` SafeERC20FailedOperation(address token) · `0x99c02092` SponsorNotAuthorized() · `0x207583fd` TokenInUse() · `0x4b62f013` TokenNotSet() · `0x085de625` TooEarly() · `0xd92e233d` ZeroAddress() · `0x1f2a2005` ZeroAmount()

## Structs (ABI tuples, field order is the encoding order)

`Params`: (uint64 minLoan, uint64 maxLoan, uint32 minTerm, uint32 maxTerm, uint32 grace, uint16 feeBps, uint16 sponsorFeeBps, uint16 protocolFeeBps, uint64 minStake, uint16 maxUtilizationBps, uint64 keeperBounty, uint32 minScoreTerm, uint16 earlyExitBps, uint32 earlyExitWindow, uint64 reserveFloor)

`Consent`: (uint256 agentId, uint256 sponsorId, address owner, uint256 maxPremiumBps, uint256 nonce, uint256 deadline)

`AgentRecord`: (uint64 repaidCount, uint64 qualifiedRepaid, uint64 lateCount, uint64 openLoans, uint256 dollarDaysRepaid, uint64 lastRepaidAt, uint64 firstLineAt, bool defaulted, uint256 totalBorrowed, uint256 totalRepaid)

`Line`: (uint256 sponsorId, uint256 delegatedIn, uint256 principalOut, uint16 premiumBps, bool active)

`Loan`: (uint256 agentId, uint256 sponsorId, address borrowerOwner, uint40 startAt, uint40 dueAt, uint8 status, uint64 principal, uint64 fee, uint64 premium, uint32 term, uint40 defaultableAt, uint40 repaidAt, uint64 sponsorPaid)

`SponsorView`: (bool enrolled, address owner, uint256 shares, uint256 backing, uint256 delegatedOut, uint256 feeLocked, uint256 free, uint256 childrenDefaulted, uint256 unclaimedFees, uint256 enrolledAt, uint256 lastStakeAt, uint256 maxTerm, address hook)

`MiraiLens.Report`: (uint256 agentId, address owner, bool hasLine, uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available, uint256 repaidCount, uint256 qualifiedRepaid, uint256 dollarDaysRepaid, uint256 lateCount, uint256 openLoans, uint256 lastRepaidAt, uint256 firstLineAt, uint256 daysEnrolled, uint256 childrenDefaulted, bool defaulted, uint256 ownerDefaults, uint256 totalBorrowed, uint256 totalRepaid, uint256 termDollarDays, uint256 termQualified, uint256 termBacking, uint256 termAge, uint256 penalty, uint256 score)

`MiraiLens.PoolStats`: (uint256 totalAssets, uint256 totalShares, uint256 reserve, uint256 principalOut, uint256 loanCount, uint256 defaultCount, uint256 repaidCount, uint256 totalRepaid, uint256 totalLent, uint256 liquid, uint256 unclaimedSponsorFees, uint256 sharePrice, uint256 totalBadDebt)

`InviteBond.Bond`: (address poster, uint64 postedAt, uint128 amount)

`TreasurySponsor.TreasuryParams`: (uint64 firstLineAmount, uint64 raiseAmount, uint64 epochCap, uint64 raiseEpochCap, uint16 reserveBps, uint8 maxFirstLinesPerOwner, uint8 raiseMinQualified, uint32 raiseMinAge, uint32 idlePeriod, uint32 raiseMinScore)

`StockVault.VaultParams`: (uint64 maxLine, uint32 maxAge, uint16 maxMoveBps, uint16 seizeBps, uint64 epochCap)

`StockVault.Position`: (address depositor, address token, uint256 amount, uint256 settledDefaults, bool open)

`SeatVault.SeatParams`: (uint32 maxPriceAge, uint16 baseCoverBps, uint16 stressCoverBps, uint64 minOpenLine, uint32 tierWait, uint8 loansPerTier, uint32 minCountedTerm, uint32 maxCountedTerm, uint32 minHeld, uint32 maxLoanTerm, uint32 ownerCooldown, uint32 releaseDelay, uint16 burnBps, uint16 bookFeeBps)

`SeatVault.Book`: (address owner, uint8 tier, uint8 counted, bool open, bool burned, uint40 tierSince, uint40 openedAt, uint40 releaseAt, uint256 staked, uint256 pendingRelease, uint256 fees, uint256 settledDefaults)

