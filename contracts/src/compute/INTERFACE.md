# MIRAI Compute: interface reference

Prepaid GPU hours as tokens on Robinhood Chain (chain id 4663), settled in USDG. A buyer pays USDG today at a
locked hourly price and receives hour tokens (1 token = 1 hour on one GPU model, one expiry). Hours are spent
on GPU sessions, transferred or sold like any ERC-20, or swapped back to USDG after expiry. Every hour sold is
backed by USDG held in the desk.

This file is the contract surface for the web app and the server. ABIs: `abi/compute/ComputeDesk.json`,
`abi/compute/HourToken.json` (solc 0.8.24, shanghai, optimizer 500 runs).

## Contracts

| contract | role |
|---|---|
| `ComputeDesk` | the desk: GPUs and prices, series, buy, sessions, swap-back, reserves, fees |
| `HourToken` | one ERC-20 per series (EIP-1167 clone of `ComputeDesk.hourTokenImpl()`), minted and burned only by the desk |

## Units

- USDG amounts: 6 decimals (`5e6` = $5). `cost`, `paid`, `reserve`, `paidBase`, `amount`, `providerPaid`, fees.
- Prices: USD per GPU hour with 6 decimals (`4450000` = $4.45 per hour). Same scale as USDG, so
  `usdg = hoursWad * price / 1e18`.
- Hours: 18 decimals, called `hoursWad` (`1e18` = 1 hour, `5e17` = 30 minutes). Hour tokens have 18 decimals, so
  a token balance is a number of hours. Minimum buy and minimum session: `MIN_HOURS = 1e18 / 60` (one minute,
  `16666666666666666`).
- bps = 1/10,000. Times are unix seconds.
- Ids: `gpuId`, `seriesId` and `sessionId` all start at 0 and count up (`gpuCount`, `seriesCount`, `sessionCount`).
- GPU `key`: a `bytes32` chosen by the owner. The deploy scripts use the ASCII name left-aligned, for example
  `bytes32("h100")` (ethers: `encodeBytes32String("h100")`).

## Roles

| role | who | can |
|---|---|---|
| owner | `owner()` (Ownable2Step: `transferOwnership` then the new owner calls `acceptOwnership`) | list GPUs, set any price, open series, change caps and parameters, pause, set poster / operator / providerPayout, lock the payout once, withdraw fees and release reserves (to the payout only) |
| poster | `poster()` | `postPrices`, each move limited to `maxMoveBps` of the previous price and at most one post per GPU per `MIN_POST_INTERVAL` (1 hour, else `PostTooSoon`); cannot set a first price |
| operator | `operator()` | `settle` and `cancel` sessions |
| payout | `payout()` | receives fees and released reserves. Set once with `setPayout`; can never be changed afterwards |
| providerPayout | `providerPayout()` | receives the USDG that pays the GPU provider on `settle`. Owner can change it |
| anyone | | `buy`, `start`, `reclaim` (own session), `swapBack`, `topUp`, token transfers |

Pause (`setPaused(true)`, owner): blocks `buy` and `start` only. `settle`, `cancel`, `reclaim`, `swapBack`,
`topUp`, `withdrawFees`, `releaseSurplus` and all token transfers keep working while paused.

What the owner cannot do: move a series' reserve before every hour of that series is burned or before the
series' `sweepAt`; send fees or reserves anywhere but the locked payout; mint hours without paying; change a
series' expiry, premium or sweep time; shorten the reclaim time of a session that already started.

## Parameters

| name | default | range | setter | applies to |
|---|---|---|---|---|
| `markupBps` | 500 | 0..2000 | `setMarkupBps(uint16)` | buys from now on |
| `swapFeeBps` | 500 | 0..2000 | `setSwapFeeBps(uint16)` | every swap-back from now on |
| `maxMoveBps` | 3000 | 1..5000 | `setMaxMoveBps(uint16)` | poster posts from now on |
| `maxPriceAge` | 36 hours (129600) | 1 hour..7 days | `setMaxPriceAge(uint32)` | buys |
| `sessionTimeout` | 3 days (259200) | 1 hour..30 days | `setSessionTimeout(uint32)` | sessions started from now on (`reclaimAt` is fixed at start) |
| `sweepDelay` | 180 days (15552000) | 30..730 days | `setSweepDelay(uint32)` | series opened from now on (`sweepAt` is fixed at open) |

Constants: `BPS = 10000`, `WAD = 1e18`, `MIN_HOURS = 1e18 / 60`, `MAX_MARKUP_BPS = 2000`,
`MAX_PREMIUM_BPS = 3000`, `MAX_SWAP_FEE_BPS = 2000`, `MAX_MOVE_BPS = 5000`, `MAX_PRICE = 1e12` ($1,000,000 per
hour), `MAX_EXPIRY = 4102444800` (2100-01-01 UTC).

## Pricing and accounting

Buy (`market` = the GPU's posted price, must be set and at most `maxPriceAge` old):

```
pricePerHour = ceil(market * (10000 + markupBps + premiumBps) / 10000)
cost         = ceil(hoursWad * pricePerHour / 1e18)                 USDG pulled from the caller
fee          = floor(hoursWad * market * markupBps / (1e18 * 10000))  -> feesAccrued
base         = floor(hoursWad * market / 1e18)                       -> series.paidBase
series.reserve += cost - fee        (base + premium + rounding dust; always >= base)
series.soldHours += hoursWad;  series.outstanding += hoursWad;  hoursWad tokens minted to recipient
```

Per series the desk keeps:

- `soldHours`: every hour ever sold. Never decreases. The cap (`capHours`) is checked against it.
- `outstanding`: hours that exist now. Always equal to the token's `totalSupply()`. Hours escrowed in open
  sessions are included.
- `escrowed`: the part of `outstanding` held by the desk for open sessions.
- `reserve`: USDG backing the outstanding hours.
- `paidBase`: the base parts paid for the outstanding hours. `paidBase / outstanding` is the series' average base
  price. Always `reserve >= paidBase`.

Settle a session with `usedWad` hours used:

```
baseShare    = floor(usedWad * paidBase / outstanding)     (all of paidBase when usedWad == outstanding)
providerPaid = min(baseShare, reserve)                      USDG sent to providerPayout
paidBase -= baseShare;  reserve -= providerPaid;  outstanding -= usedWad
usedWad tokens burned, the rest of the escrow returned to the user
```

The average base price of the remaining hours is unchanged (up to rounding in their favour).

Swap-back, after expiry, of `hoursWad`:

```
byMarket  = floor(hoursWad * market * (10000 - swapFeeBps) / (1e18 * 10000))
baseShare = floor(hoursWad * paidBase / outstanding)       (all of paidBase when hoursWad == outstanding)
byReserve = floor(hoursWad * reserve / outstanding)
paid      = min(byMarket, baseShare, byReserve)             USDG sent to the caller
paidBase -= baseShare;  reserve -= paid;  outstanding -= hoursWad;  hoursWad tokens burned
```

So per hour a holder gets the lowest of: the market price less the swap fee, the average base price paid in the
series, and reserve per outstanding hour. A holder is never paid more than the base that was paid in, and never
more than the reserve holds per hour.

Swap-back never checks price freshness or the pause: after expiry it uses the last posted price, however old, so
holders can always leave. Pass `minPayout` to refuse a payout below what the app quoted.

What is left in a reserve (premiums, unused swap-back room, top-ups, dust) is the surplus. The owner can send
it to the payout with `releaseSurplus` only when the series has no outstanding hours, or from `sweepAt`
(`expiry` + the `sweepDelay` in force when the series was opened). A release at `sweepAt` takes the whole
reserve and clears `paidBase`: hours not swapped back by then pay 0. Show `sweepAt` to holders as the last day
to swap back.

Cash invariant: `usdg.balanceOf(desk) >= totalReserve() + feesAccrued()`, and `totalReserve()` is the sum of all
series reserves. USDG sent to the desk directly (not through `buy` or `topUp`) is not booked and cannot be
withdrawn.

## Worked example

H100 posted at $4.45 (`4450000`), `markupBps` 500, series premium 200 bps, `swapFeeBps` 500.

1. Alice calls `quote(seriesId, 10e18)` -> `(47615000, 4761500)`: $4.7615 per hour, $47.615 for 10 hours.
   She approves USDG and calls `buy(seriesId, 10e18, 47615000, alice, -1)`.
   - fee = 10 * 4.45 * 5% = `2225000` ($2.225) -> `feesAccrued`
   - reserve = 47.615 - 2.225 = `45390000` ($45.39); paidBase = `44500000` ($44.50)
   - Alice holds `10e18` hour tokens; `coverageBps` = 10200
2. Alice calls `start(seriesId, 4e18)` (no token approval needed) -> `sessionId` 0. The desk holds 4 hours,
   Alice 6. `reclaimAt` = now + 3 days.
3. The operator calls `settle(0, 1.5e18)`: 1.5 hours burned, 2.5 hours back to Alice (she holds 8.5).
   - providerPaid = 1.5 * 44.5 / 10 = `6675000` ($6.675) to `providerPayout`
   - paidBase = `37825000`, reserve = `38715000`, outstanding = `8.5e18`, soldHours stays `10e18`
4. After expiry Alice calls `swapBack(seriesId, 8.5e18, minPayout)`:
   - market still $4.45: per hour = min(4.2275, 37.825 / 8.5 = 4.45, 38.715 / 8.5 = 4.5547) = $4.2275;
     paid = `35933750` ($35.93375). Reserve left: `2781250`.
   - market at $6.00: per hour = min(5.70, 4.45, 4.5547) = $4.45; paid = `37825000`. Reserve left: `890000`.
   - market at $2.00: per hour = min(1.90, 4.45, 4.5547) = $1.90; paid = `16150000`. Reserve left: `22565000`.
5. No hours are left, so the owner may call `releaseSurplus(seriesId)`: the reserve left goes to the payout.
   In the first case every dollar is accounted for: 47.615 = 2.225 (fee) + 6.675 (provider) + 35.93375 (Alice)
   + 2.78125 (surplus).

## ComputeDesk: functions

### Buyers and holders

| function | notes |
|---|---|
| `buy(uint256 seriesId, uint256 hoursWad, uint256 maxCost, address recipient, int256 agentId) returns (uint256 cost)` | Caller pays `cost` USDG (needs USDG allowance to the desk), `hoursWad` tokens are minted to `recipient`. `agentId` is only a tag in the event (-1 = none); nothing is checked. Reverts: `IsPaused`, `ZeroAddress` (recipient), `UnknownSeries`, `SeriesClosed`, `SeriesExpired` (now >= expiry), `GpuInactive`, `BelowMinimum` (< `MIN_HOURS`), `PriceNotSet`, `PriceStale`, `CapExceeded` (soldHours + hoursWad > capHours), `CostAboveMax` |
| `start(uint256 seriesId, uint256 hoursWad) returns (uint256 sessionId)` | Escrows the caller's hours in the desk for a GPU session. No token approval needed. Only before expiry. Reverts: `IsPaused`, `UnknownSeries`, `SeriesExpired`, `BelowMinimum`, `HourToken.InsufficientBalance` |
| `reclaim(uint256 sessionId)` | The session's user takes back all escrowed hours once `block.timestamp >= reclaimAt` and the session is still open. Reverts: `UnknownSession`, `SessionNotOpen`, `NotSessionUser`, `TooEarly` |
| `swapBack(uint256 seriesId, uint256 hoursWad, uint256 minPayout) returns (uint256 paid)` | After expiry: burns the caller's hours, pays USDG (see the formula). Works while paused and with a stale price. Reverts: `UnknownSeries`, `NotExpired` (now < expiry), `ZeroAmount`, `InsufficientHours` (more than outstanding), `PayoutBelowMin`, `HourToken.InsufficientBalance` |
| `topUp(uint256 seriesId, uint256 amount)` | Anyone adds USDG to a series' reserve (needs USDG allowance). It raises `reserve`, not `paidBase`. Reverts: `UnknownSeries`, `ZeroAmount` |

### Operator

| function | notes |
|---|---|
| `settle(uint256 sessionId, uint256 usedWad)` | Burns `usedWad`, returns the rest to the user, pays the provider (see the formula). Allowed at any time while the session is open, also after expiry, after `reclaimAt` and while paused. Reverts: `NotOperator`, `UnknownSession`, `SessionNotOpen`, `UsedAboveEscrow` |
| `cancel(uint256 sessionId)` | `settle(sessionId, 0)`: everything returns to the user. Emits `SessionSettled` with `usedWad` 0 |

The user can reclaim the whole escrow from `reclaimAt` on, used or not. The operator must settle before then;
a session that runs longer than `sessionTimeout` has to be settled and started again.

### Poster

| function | notes |
|---|---|
| `postPrices(uint256[] gpuIds, uint256[] prices)` | Poster or owner. From the poster each price must satisfy `abs(price - previous) * 10000 <= previous * maxMoveBps` and the GPU must already have a price. From the owner there is no limit. Each price must be 1..`MAX_PRICE`. Sets `updatedAt` to now. Reverts: `NotPoster`, `LengthMismatch`, `UnknownGpu`, `OutOfRange`, `PriceNotSet`, `PriceMoveTooLarge` (the whole call reverts) |

### Owner

| function | notes |
|---|---|
| `setPayout(address payout_)` | Once. Reverts `PayoutLocked` afterwards, `ZeroAddress` |
| `setProviderPayout(address)`, `setPoster(address)`, `setOperator(address)` | Revert `ZeroAddress` |
| `setPaused(bool paused_)` | |
| `setMarkupBps`, `setSwapFeeBps`, `setMaxMoveBps`, `setMaxPriceAge`, `setSessionTimeout`, `setSweepDelay` | See Parameters. Revert `OutOfRange` |
| `addGpu(bytes32 key, string name, string symbol) returns (uint256 gpuId)` | `name` is used in token names, `symbol` in token symbols. Starts active with no price. Reverts: `ZeroAmount` (empty key, name or symbol), `GpuExists` |
| `setGpuActive(uint256 gpuId, bool active)` | Inactive: no buys, no new series. Sessions and swap-back are not affected |
| `setPrice(uint256 gpuId, uint256 price)` | First price or a correction, no move limit. 1..`MAX_PRICE` |
| `openSeries(uint256 gpuId, uint64 expiry, uint16 premiumBps, uint256 capHours) returns (uint256 seriesId)` | Deploys the series token. `expiry` must be in the future and <= `MAX_EXPIRY`; `premiumBps` <= 3000; `capHours` in hoursWad. The token name and symbol are built on-chain from the GPU's name and symbol and the UTC date of `expiry`: name `MIRAI <name> hours YYYY-MM-DD`, symbol `c<symbol>-YYMMDD` (for example `MIRAI H100 hours 2027-03-18`, `cH100-270318`). Reverts: `UnknownGpu`, `GpuInactive`, `BadExpiry`, `OutOfRange` |
| `setSeriesCap(uint256 seriesId, uint256 capHours)` | Raise or lower. A cap below `soldHours` only stops buys |
| `setSeriesOpen(uint256 seriesId, bool open)` | Close to new buys, or reopen |
| `withdrawFees() returns (uint256 amount)` | All of `feesAccrued` to the payout. Reverts: `PayoutNotSet`, `ZeroAmount` |
| `releaseSurplus(uint256 seriesId) returns (uint256 amount)` | The series' whole reserve to the payout, only if `outstanding == 0` or `block.timestamp >= sweepAt`. Reverts: `PayoutNotSet`, `UnknownSeries`, `ReserveLocked`, `ZeroAmount` |
| `transferOwnership(address)`, `acceptOwnership()`, `renounceOwnership()` | OpenZeppelin Ownable2Step |

### Views

| function | returns |
|---|---|
| `usdg()`, `hourTokenImpl()`, `owner()`, `pendingOwner()`, `poster()`, `operator()`, `payout()`, `providerPayout()` | `address` |
| `paused()` | `bool` |
| `markupBps()`, `swapFeeBps()`, `maxMoveBps()` | `uint16` |
| `maxPriceAge()`, `sessionTimeout()`, `sweepDelay()` | `uint32` seconds |
| `feesAccrued()`, `totalReserve()` | `uint256` USDG |
| `gpuCount()`, `seriesCount()`, `sessionCount()` | `uint256` |
| `gpuIdOf(bytes32 key)` | `uint256 gpuId`; reverts `UnknownGpu` |
| `gpuInfo(uint256 gpuId)` | `GpuInfo`; reverts `UnknownGpu` |
| `seriesInfo(uint256 seriesId)` | `SeriesInfo`; reverts `UnknownSeries` |
| `sessionInfo(uint256 sessionId)` | `Session`; reverts `UnknownSession` |
| `sessionsOf(address user)` | `uint256[]`: ids of the user's open sessions. Order is not stable. Closed sessions stay readable by id; list them from events |
| `quote(uint256 seriesId, uint256 hoursWad)` | `(uint256 cost, uint256 pricePerHour)`: arithmetic on the last posted price only. It does not check pause, open, cap, expiry, minimum or freshness; check `gpuInfo.fresh` and `seriesInfo` before offering a buy. `(0, 0)` while the price is unset |
| `swapQuote(uint256 seriesId, uint256 hoursWad)` | `(uint256 payout, uint256 pricePerHour)`: what `swapBack` would pay now and the per-hour price in force (the lowest of the three). It does not check expiry. `(0, 0)` when nothing is outstanding; `payout` is 0 when `hoursWad` is 0 or exceeds `outstanding` |
| `coverageBps(uint256 seriesId)` | `reserve * 10000 / (outstanding * market / 1e18)`: 10000 = the reserve equals the market value of all outstanding hours. `type(uint256).max` when nothing is outstanding or the price is unset |

Structs (tuple order as in the ABI):

```solidity
struct GpuInfo {
    bytes32 key;
    string name;
    string symbol;
    bool active;
    uint256 price;      // USD per hour, 6 decimals; 0 = never set
    uint256 updatedAt;  // unix seconds of the last post
    bool fresh;         // price set and now - updatedAt <= maxPriceAge
}

struct SeriesInfo {
    address token;        // the series' HourToken
    uint256 gpuId;
    uint256 expiry;       // buys and session starts stop here; swap-back starts here
    uint256 premiumBps;
    uint256 capHours;     // hoursWad
    uint256 soldHours;    // hoursWad, every hour ever sold
    uint256 outstanding;  // hoursWad, = token totalSupply (escrowed included)
    uint256 reserve;      // USDG
    uint256 paidBase;     // USDG
    bool open;
    uint256 escrowed;     // hoursWad in open sessions
    uint256 sweepAt;      // from here the owner may release the whole reserve
}

struct Session {
    address user;
    uint32 seriesId;
    uint64 startedAt;
    uint64 reclaimAt;      // the user may reclaim from here
    SessionStatus status;  // 0 None, 1 Open, 2 Settled (also cancelled), 3 Reclaimed
    uint256 hoursWad;      // escrowed at start
    uint256 usedWad;       // burned at settle (0 until then)
}
```

## ComputeDesk: events

| event | when |
|---|---|
| `HoursBought(uint256 indexed seriesId, address indexed buyer, address indexed recipient, int256 agentId, uint256 hoursWad, uint256 cost, uint256 pricePerHour)` | `buy`. `buyer` paid, `recipient` got the tokens |
| `SessionStarted(uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 hoursWad, uint256 reclaimAt)` | `start` |
| `SessionSettled(uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 usedWad, uint256 returnedWad, uint256 providerPaid)` | `settle` and `cancel` (`usedWad` 0) |
| `SessionReclaimed(uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 hoursWad)` | `reclaim` |
| `SwappedBack(uint256 indexed seriesId, address indexed holder, uint256 hoursWad, uint256 paid, uint256 marketPrice)` | `swapBack`. `marketPrice` is the posted price used |
| `ReserveToppedUp(uint256 indexed seriesId, address indexed from, uint256 amount)` | `topUp` |
| `SurplusReleased(uint256 indexed seriesId, address indexed to, uint256 amount)` | `releaseSurplus` |
| `FeesWithdrawn(address indexed to, uint256 amount)` | `withdrawFees` |
| `PricePosted(uint256 indexed gpuId, uint256 price, address indexed by)` | `postPrices` (one per GPU) and `setPrice` |
| `GpuAdded(uint256 indexed gpuId, bytes32 indexed key, string name, string symbol)` | `addGpu` |
| `GpuActiveSet(uint256 indexed gpuId, bool active)` | `setGpuActive` |
| `SeriesOpened(uint256 indexed seriesId, uint256 indexed gpuId, address indexed token, uint256 expiry, uint256 premiumBps, uint256 capHours, uint256 sweepAt)` | `openSeries` |
| `SeriesCapSet(uint256 indexed seriesId, uint256 capHours)` | `setSeriesCap` |
| `SeriesOpenSet(uint256 indexed seriesId, bool open)` | `setSeriesOpen` |
| `PayoutSet(address indexed payout)` | `setPayout` |
| `ProviderPayoutSet(address indexed providerPayout)`, `PosterSet(address indexed poster)`, `OperatorSet(address indexed operator)` | constructor and the setters |
| `PausedSet(bool paused)` | `setPaused` |
| `ParamSet(bytes32 indexed param, uint256 value)` | the six parameter setters. `param` is the ASCII name left-aligned: `"markupBps"`, `"swapFeeBps"`, `"maxMoveBps"`, `"maxPriceAge"`, `"sessionTimeout"`, `"sweepDelay"` |
| `OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner)`, `OwnershipTransferred(address indexed previousOwner, address indexed newOwner)` | Ownable2Step |

## ComputeDesk: errors

All without arguments unless shown.

| error | meaning |
|---|---|
| `ZeroAddress()` | an address argument is zero |
| `ZeroAmount()` | an amount is zero (also: nothing to withdraw or release; empty GPU key, name or symbol) |
| `PayoutLocked()` | `setPayout` was already called |
| `PayoutNotSet()` | `withdrawFees` / `releaseSurplus` before `setPayout` |
| `NotPoster()` | `postPrices` from someone who is neither poster nor owner |
| `NotOperator()` | `settle` / `cancel` from someone else |
| `IsPaused()` | `buy` / `start` while paused |
| `OutOfRange()` | a parameter, premium or price outside its range |
| `LengthMismatch()` | `postPrices` arrays differ in length |
| `UnknownGpu()`, `UnknownSeries()`, `UnknownSession()` | the id does not exist |
| `GpuExists()` | `addGpu` with a key already listed |
| `GpuInactive()` | buy or new series on an inactive GPU |
| `PriceNotSet()` | the GPU has no price yet (buy, or a poster's first post) |
| `PriceStale()` | buy with a price older than `maxPriceAge` |
| `PriceMoveTooLarge()` | a poster's price moves more than `maxMoveBps` |
| `BadExpiry()` | `openSeries` with an expiry not in the future or past `MAX_EXPIRY` |
| `SeriesClosed()` | buy on a series closed by the owner |
| `SeriesExpired()` | buy or start at or after expiry |
| `NotExpired()` | swap-back before expiry |
| `BelowMinimum()` | buy or start below `MIN_HOURS` |
| `CapExceeded()` | the buy would take `soldHours` above `capHours` |
| `CostAboveMax()` | `cost > maxCost` |
| `PayoutBelowMin()` | swap-back would pay less than `minPayout` |
| `InsufficientHours()` | swap-back of more hours than the series has outstanding |
| `SessionNotOpen()` | the session was already settled, cancelled or reclaimed |
| `NotSessionUser()` | `reclaim` from someone who is not the session's user |
| `TooEarly()` | `reclaim` before `reclaimAt` |
| `UsedAboveEscrow()` | `settle` with `usedWad` above the escrowed hours |
| `ReserveLocked()` | `releaseSurplus` while hours exist and `sweepAt` has not come |
| `OwnableUnauthorizedAccount(address account)`, `OwnableInvalidOwner(address owner)` | OpenZeppelin Ownable |
| `ReentrancyGuardReentrantCall()` | OpenZeppelin ReentrancyGuard |
| `SafeERC20FailedOperation(address token)` | a USDG transfer failed (for example no allowance or balance) |
| `FailedDeployment()`, `InsufficientBalance(uint256 balance, uint256 needed)` | OpenZeppelin Clones, on `openSeries` (not expected) |

## HourToken

A standard ERC-20 with 18 decimals and no owner. One per series; its address is `seriesInfo(id).token`.

| function | notes |
|---|---|
| `name()`, `symbol()`, `decimals()` (18), `totalSupply()`, `balanceOf(address)`, `allowance(address owner, address spender)` | ERC-20 views. `totalSupply()` equals the series' `outstanding` |
| `transfer(address to, uint256 amount) returns (bool)` | Reverts `ZeroAddress`, `InsufficientBalance` |
| `approve(address spender, uint256 amount) returns (bool)` | Reverts `ZeroAddress` |
| `transferFrom(address from, address to, uint256 amount) returns (bool)` | Standard, with one exception: the desk needs no allowance. The desk uses this only inside `start`, to move the caller's own hours into escrow. An allowance of `type(uint256).max` is not decreased. Reverts `InsufficientAllowance`, `InsufficientBalance`, `ZeroAddress` |
| `desk()` | the `ComputeDesk` that owns this series |
| `mint(address to, uint256 amount)`, `burn(address from, uint256 amount)` | Desk only (`NotDesk`). The desk burns without an allowance, only in `settle` (from its own escrow) and `swapBack` (from the caller) |
| `initialize(string name_, string symbol_)` | Called once by the desk when the series opens (`AlreadyInitialized` afterwards) |

Events: `Transfer(address indexed from, address indexed to, uint256 value)` (mint: `from` = 0, burn: `to` = 0),
`Approval(address indexed owner, address indexed spender, uint256 value)`.

Errors: `AlreadyInitialized()`, `NotDesk()`, `ZeroAddress()`,
`InsufficientBalance(address from, uint256 balance, uint256 needed)`,
`InsufficientAllowance(address spender, uint256 allowance, uint256 needed)`.

Hours sent to the desk's own address by a plain transfer are not a session and cannot be recovered.

## Typical flows for the app

- List the market: `gpuCount` + `gpuInfo(i)`, `seriesCount` + `seriesInfo(i)`. A series can be bought when
  `!paused && open && now < expiry && gpu.active && gpu.fresh && soldHours < capHours`.
- Buy: `quote` -> USDG `approve(desk, cost)` -> `buy(seriesId, hoursWad, cost, recipient, agentId)`. Use the
  quoted `cost` (or a little above it) as `maxCost`; the price can move between quote and buy.
- Use: `start(seriesId, hoursWad)` -> server watches `SessionStarted`, runs the GPU, then the operator calls
  `settle(sessionId, usedWad)` before `reclaimAt`. Show `reclaimAt` and a Reclaim button once it has passed.
- Open sessions of a user: `sessionsOf(user)` + `sessionInfo(id)`.
- After expiry: `swapQuote(seriesId, balance)` -> `swapBack(seriesId, hoursWad, minPayout)`. Hours still in an
  open session must be settled, cancelled or reclaimed first. Show `sweepAt` as the deadline.

## Deployment

- `script/DeployCompute.s.sol`: env `USDG`, `OWNER`, `PAYOUT`, `POSTER`, `OPERATOR`, `PROVIDER_PAYOUT` (all
  required). The broadcaster deploys as first owner, locks `PAYOUT`, and offers ownership to `OWNER`
  (`OWNER` must call `acceptOwnership()`). On chain 4663 it refuses when `PAYOUT` is the broadcaster. Writes
  `deployments/compute-<chainid>.json` (`chainId`, `deployBlock`, `deployer`, `usdg`, `computeDesk`,
  `hourTokenImpl`, `owner`, `payout`, `poster`, `operator`, `providerPayout`) on broadcast only. The desk
  starts empty: the owner then calls `addGpu`, `setPrice` and `openSeries`.
- `script/DeployComputeLocal.s.sol` (anvil, chain 31337 only): mock USDG, the desk, GPUs `rtx4090` ($0.66),
  `a100` ($1.54), `h100` ($4.45) with ids 0, 1, 2, and for each a 30, 90 and 180 day series (premium 0, 200,
  500 bps, cap 10,000 hours, expiry at 00:00 UTC), so series ids are 0..2 rtx4090, 3..5 a100, 6..8 h100.
  Anvil account 0 is owner, poster and operator, account 5 the provider payout, account 6 the payout;
  accounts 0..4 get 100,000 test USDG. `maxPriceAge` is set to 7 days. Writes `deployments/compute-local.json`
  with the fields above plus `gpuRtx4090`, `gpuA100`, `gpuH100`, `seriesGpuIds[]`, `seriesExpiries[]`,
  `seriesTokens[]` (indexed by series id).
- Robinhood Chain USDG: `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`. The desk is not deployed on mainnet yet.
