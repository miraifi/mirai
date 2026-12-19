// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

import {HourToken} from "./HourToken.sol";

/// @title ComputeDesk
/// @notice Prepaid GPU hours as tokens. A buyer pays USDG today at a locked hourly price and gets
///         hour tokens of one series (one GPU model, one expiry). Hours are spent on GPU sessions
///         (escrowed, then the operator settles the time actually used), transferred like any
///         ERC-20, or swapped back to USDG after expiry. Every hour sold is backed by USDG the desk
///         holds in that series' reserve; the owner cannot touch a reserve until every hour of the
///         series is burned or the series' sweep time has passed.
/// @dev Units: USDG and prices have 6 decimals (price = USDG base units per hour), hours have 18
///      decimals (`hoursWad`, 1e18 = 1 hour), bps = 1/10,000, times are unix seconds.
///      See src/compute/INTERFACE.md.
contract ComputeDesk is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant WAD = 1e18;
    /// @notice Smallest buy and smallest session: one minute.
    uint256 public constant MIN_HOURS = WAD / 60;
    uint256 public constant MAX_MARKUP_BPS = 2_000;
    uint256 public constant MAX_PREMIUM_BPS = 3_000;
    uint256 public constant MAX_SWAP_FEE_BPS = 2_000;
    uint256 public constant MAX_MOVE_BPS = 5_000;
    /// @dev the least time between two price posts of the poster for one GPU
    uint256 public constant MIN_POST_INTERVAL = 1 hours;
    /// @notice Highest price that can be posted: $1,000,000 per hour.
    uint256 public constant MAX_PRICE = 1e12;
    /// @notice Latest expiry a series can have (2100-01-01 UTC), so the symbol's YYMMDD stays unambiguous.
    uint256 public constant MAX_EXPIRY = 4_102_444_800;

    enum SessionStatus {
        None,
        Open,
        Settled,
        Reclaimed
    }

    struct Gpu {
        bytes32 key;
        string name;
        string symbol;
        bool active;
        uint64 updatedAt;
        uint128 price;
    }

    struct Series {
        HourToken token;
        uint32 gpuId;
        uint64 expiry;
        uint64 sweepAt;
        uint16 premiumBps;
        bool open;
        uint256 capHours;
        uint256 soldHours;
        uint256 outstanding;
        uint256 escrowed;
        uint256 reserve;
        uint256 paidBase;
    }

    struct Session {
        address user;
        uint32 seriesId;
        uint64 startedAt;
        uint64 reclaimAt;
        SessionStatus status;
        uint256 hoursWad;
        uint256 usedWad;
    }

    struct GpuInfo {
        bytes32 key;
        string name;
        string symbol;
        bool active;
        uint256 price; // USD per hour, 6 decimals; 0 = never set
        uint256 updatedAt;
        bool fresh; // price is set and not older than maxPriceAge
    }

    struct SeriesInfo {
        address token;
        uint256 gpuId;
        uint256 expiry;
        uint256 premiumBps;
        uint256 capHours;
        uint256 soldHours; // every hour ever sold in this series (never decreases)
        uint256 outstanding; // hours that exist now = token totalSupply, escrowed hours included
        uint256 reserve; // USDG backing the outstanding hours
        uint256 paidBase; // sum of the base parts paid for the outstanding hours
        bool open;
        uint256 escrowed; // hours held by the desk for open sessions
        uint256 sweepAt; // from this time the owner may release the whole reserve
    }

    IERC20 public immutable usdg;
    /// @notice The HourToken implementation every series token is a clone of.
    address public immutable hourTokenImpl;

    /// @notice Posts GPU prices (bounded moves).
    address public poster;
    /// @notice Settles and cancels sessions.
    address public operator;
    /// @notice The only address fees and released reserves can go to. Set once with setPayout, then fixed forever.
    address public payout;
    /// @notice Receives the USDG that pays the GPU provider when a session is settled.
    address public providerPayout;
    /// @notice True while buys and session starts are halted.
    bool public paused;

    uint16 public markupBps = 500;
    uint16 public swapFeeBps = 500;
    uint16 public maxMoveBps = 3_000;
    uint32 public maxPriceAge = 36 hours;
    uint32 public sessionTimeout = 3 days;
    uint32 public sweepDelay = 180 days;

    /// @notice Markup collected and not yet withdrawn (USDG).
    uint256 public feesAccrued;
    /// @notice Sum of every series' reserve (USDG).
    uint256 public totalReserve;

    Gpu[] internal _gpus;
    Series[] internal _series;
    Session[] internal _sessions;
    mapping(bytes32 => uint256) internal _gpuIdPlusOne;
    mapping(address => uint256[]) internal _openSessions;
    mapping(uint256 => uint256) internal _openIndex;

    event PayoutSet(address indexed payout);
    event ProviderPayoutSet(address indexed providerPayout);
    event PosterSet(address indexed poster);
    event OperatorSet(address indexed operator);
    event PausedSet(bool paused);
    event ParamSet(bytes32 indexed param, uint256 value);
    event GpuAdded(uint256 indexed gpuId, bytes32 indexed key, string name, string symbol);
    event GpuActiveSet(uint256 indexed gpuId, bool active);
    event PricePosted(uint256 indexed gpuId, uint256 price, address indexed by);
    event SeriesOpened(
        uint256 indexed seriesId,
        uint256 indexed gpuId,
        address indexed token,
        uint256 expiry,
        uint256 premiumBps,
        uint256 capHours,
        uint256 sweepAt
    );
    event SeriesCapSet(uint256 indexed seriesId, uint256 capHours);
    event SeriesOpenSet(uint256 indexed seriesId, bool open);
    event HoursBought(
        uint256 indexed seriesId,
        address indexed buyer,
        address indexed recipient,
        int256 agentId,
        uint256 hoursWad,
        uint256 cost,
        uint256 pricePerHour
    );
    event SessionStarted(
        uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 hoursWad, uint256 reclaimAt
    );
    event SessionSettled(
        uint256 indexed sessionId,
        address indexed user,
        uint256 indexed seriesId,
        uint256 usedWad,
        uint256 returnedWad,
        uint256 providerPaid
    );
    event SessionReclaimed(uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 hoursWad);
    event SwappedBack(
        uint256 indexed seriesId, address indexed holder, uint256 hoursWad, uint256 paid, uint256 marketPrice
    );
    event ReserveToppedUp(uint256 indexed seriesId, address indexed from, uint256 amount);
    event SurplusReleased(uint256 indexed seriesId, address indexed to, uint256 amount);
    event FeesWithdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error PayoutLocked();
    error PayoutNotSet();
    error NotPoster();
    error NotOperator();
    error IsPaused();
    error OutOfRange();
    error LengthMismatch();
    error UnknownGpu();
    error UnknownSeries();
    error UnknownSession();
    error GpuExists();
    error GpuInactive();
    error PriceNotSet();
    error PriceStale();
    error PriceMoveTooLarge();
    error PostTooSoon();
    error BadExpiry();
    error SeriesClosed();
    error SeriesExpired();
    error NotExpired();
    error BelowMinimum();
    error CapExceeded();
    error CostAboveMax();
    error PayoutBelowMin();
    error InsufficientHours();
    error SessionNotOpen();
    error NotSessionUser();
    error TooEarly();
    error UsedAboveEscrow();
    error ReserveLocked();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(IERC20 usdg_, address owner_, address poster_, address operator_, address providerPayout_)
        Ownable(owner_)
    {
        if (
            address(usdg_) == address(0) || poster_ == address(0) || operator_ == address(0)
                || providerPayout_ == address(0)
        ) revert ZeroAddress();
        usdg = usdg_;
        hourTokenImpl = address(new HourToken());
        poster = poster_;
        operator = operator_;
        providerPayout = providerPayout_;
        emit PosterSet(poster_);
        emit OperatorSet(operator_);
        emit ProviderPayoutSet(providerPayout_);
    }

    // ---------------------------------------------------------------------------------------------
    // Roles and parameters (owner)
    // ---------------------------------------------------------------------------------------------

    /// @notice Set, once, the only wallet fees and released reserves can ever be sent to. After that
    ///         nobody can change it, so even a leaked owner key cannot send the money elsewhere.
    function setPayout(address payout_) external onlyOwner {
        if (payout_ == address(0)) revert ZeroAddress();
        if (payout != address(0)) revert PayoutLocked();
        payout = payout_;
        emit PayoutSet(payout_);
    }

    /// @notice Set the address that receives the provider's share when sessions are settled.
    function setProviderPayout(address providerPayout_) external onlyOwner {
        if (providerPayout_ == address(0)) revert ZeroAddress();
        providerPayout = providerPayout_;
        emit ProviderPayoutSet(providerPayout_);
    }

    function setPoster(address poster_) external onlyOwner {
        if (poster_ == address(0)) revert ZeroAddress();
        poster = poster_;
        emit PosterSet(poster_);
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice Halt or resume buys and session starts. Settle, cancel, reclaim, swap-back, top-up
    ///         and token transfers keep working while paused.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Markup on the market price, kept as fees. Applies to buys from now on. Max 2000.
    function setMarkupBps(uint16 bps) external onlyOwner {
        if (bps > MAX_MARKUP_BPS) revert OutOfRange();
        markupBps = bps;
        emit ParamSet("markupBps", bps);
    }

    /// @notice Discount to the market price at swap-back. Max 2000.
    function setSwapFeeBps(uint16 bps) external onlyOwner {
        if (bps > MAX_SWAP_FEE_BPS) revert OutOfRange();
        swapFeeBps = bps;
        emit ParamSet("swapFeeBps", bps);
    }

    /// @notice Largest move, up or down, the poster may make in one post. 1..5000.
    function setMaxMoveBps(uint16 bps) external onlyOwner {
        if (bps == 0 || bps > MAX_MOVE_BPS) revert OutOfRange();
        maxMoveBps = bps;
        emit ParamSet("maxMoveBps", bps);
    }

    /// @notice Oldest price a buy accepts. 1 hour..7 days.
    function setMaxPriceAge(uint32 age) external onlyOwner {
        if (age < 1 hours || age > 7 days) revert OutOfRange();
        maxPriceAge = age;
        emit ParamSet("maxPriceAge", age);
    }

    /// @notice Time after a session start from which its user may reclaim. Applies to sessions
    ///         started from now on. 1 hour..30 days.
    function setSessionTimeout(uint32 timeout) external onlyOwner {
        if (timeout < 1 hours || timeout > 30 days) revert OutOfRange();
        sessionTimeout = timeout;
        emit ParamSet("sessionTimeout", timeout);
    }

    /// @notice Time after expiry from which the owner may release a series' reserve. Applies to
    ///         series opened from now on. 30..730 days.
    function setSweepDelay(uint32 delay) external onlyOwner {
        if (delay < 30 days || delay > 730 days) revert OutOfRange();
        sweepDelay = delay;
        emit ParamSet("sweepDelay", delay);
    }

    // ---------------------------------------------------------------------------------------------
    // GPUs and prices
    // ---------------------------------------------------------------------------------------------

    /// @notice List a GPU model. `name` goes into series token names ("H100"), `symbol` into their
    ///         symbols ("H100"). The price starts unset; the owner sets the first one with setPrice.
    function addGpu(bytes32 key, string calldata name, string calldata symbol)
        external
        onlyOwner
        returns (uint256 gpuId)
    {
        if (key == bytes32(0) || bytes(name).length == 0 || bytes(symbol).length == 0) revert ZeroAmount();
        if (_gpuIdPlusOne[key] != 0) revert GpuExists();
        gpuId = _gpus.length;
        _gpus.push(Gpu({key: key, name: name, symbol: symbol, active: true, updatedAt: 0, price: 0}));
        _gpuIdPlusOne[key] = gpuId + 1;
        emit GpuAdded(gpuId, key, name, symbol);
    }

    /// @notice An inactive GPU cannot be bought and gets no new series. Hours already sold stay
    ///         usable and swappable.
    function setGpuActive(uint256 gpuId, bool active) external onlyOwner {
        _gpu(gpuId).active = active;
        emit GpuActiveSet(gpuId, active);
    }

    /// @notice Set a GPU's price with no move limit: the first price, or a correction.
    function setPrice(uint256 gpuId, uint256 price) external onlyOwner {
        _setPrice(gpuId, price, false);
    }

    /// @notice Post prices for several GPUs. From the poster, each price must be within maxMoveBps of
    ///         the previous one, at least MIN_POST_INTERVAL after it, and a first price cannot be set;
    ///         the owner is not limited. So a poster key can move a price at most maxMoveBps per hour.
    function postPrices(uint256[] calldata gpuIds, uint256[] calldata prices) external {
        bool limited = msg.sender != owner();
        if (limited && msg.sender != poster) revert NotPoster();
        if (gpuIds.length != prices.length) revert LengthMismatch();
        for (uint256 i; i < gpuIds.length; i++) {
            _setPrice(gpuIds[i], prices[i], limited);
        }
    }

    function _setPrice(uint256 gpuId, uint256 price, bool limited) internal {
        Gpu storage g = _gpu(gpuId);
        if (price == 0 || price > MAX_PRICE) revert OutOfRange();
        if (limited) {
            uint256 prev = g.price;
            if (prev == 0) revert PriceNotSet();
            if (block.timestamp < uint256(g.updatedAt) + MIN_POST_INTERVAL) revert PostTooSoon();
            uint256 diff = price > prev ? price - prev : prev - price;
            if (diff * BPS > prev * maxMoveBps) revert PriceMoveTooLarge();
        }
        g.price = uint128(price);
        g.updatedAt = uint64(block.timestamp);
        emit PricePosted(gpuId, price, msg.sender);
    }

    // ---------------------------------------------------------------------------------------------
    // Series
    // ---------------------------------------------------------------------------------------------

    /// @notice Open a series of hours for `gpuId` that expires at `expiry`, and deploy its token.
    ///         The token is named "MIRAI <gpu name> hours YYYY-MM-DD" with symbol
    ///         "c<gpu symbol>-YYMMDD" (the UTC date of `expiry`).
    /// @param premiumBps extra over market + markup that buyers of this series pay; it goes to the reserve. Max 3000.
    /// @param capHours most hours (18 decimals) the series may ever sell
    function openSeries(uint256 gpuId, uint64 expiry, uint16 premiumBps, uint256 capHours)
        external
        onlyOwner
        returns (uint256 seriesId)
    {
        Gpu storage g = _gpu(gpuId);
        if (!g.active) revert GpuInactive();
        if (expiry <= block.timestamp || expiry > MAX_EXPIRY) revert BadExpiry();
        if (premiumBps > MAX_PREMIUM_BPS) revert OutOfRange();

        seriesId = _series.length;
        HourToken token = HourToken(Clones.clone(hourTokenImpl));
        uint64 sweepAt = expiry + sweepDelay;
        Series storage s = _series.push();
        s.token = token;
        s.gpuId = uint32(gpuId);
        s.expiry = expiry;
        s.sweepAt = sweepAt;
        s.premiumBps = premiumBps;
        s.open = true;
        s.capHours = capHours;

        (uint256 y, uint256 m, uint256 d) = _civil(expiry);
        token.initialize(
            string.concat("MIRAI ", g.name, " hours ", Strings.toString(y), "-", _two(m), "-", _two(d)),
            string.concat("c", g.symbol, "-", _two(y % 100), _two(m), _two(d))
        );
        emit SeriesOpened(seriesId, gpuId, address(token), expiry, premiumBps, capHours, sweepAt);
    }

    /// @notice Change the most hours a series may ever sell. A cap below soldHours just stops buys.
    function setSeriesCap(uint256 seriesId, uint256 capHours) external onlyOwner {
        _ser(seriesId).capHours = capHours;
        emit SeriesCapSet(seriesId, capHours);
    }

    /// @notice Close a series to new buys, or reopen it. Sessions and swap-back are not affected.
    function setSeriesOpen(uint256 seriesId, bool open) external onlyOwner {
        _ser(seriesId).open = open;
        emit SeriesOpenSet(seriesId, open);
    }

    // ---------------------------------------------------------------------------------------------
    // Buy
    // ---------------------------------------------------------------------------------------------

    /// @notice Buy `hoursWad` hours of a series at today's locked price and mint them to `recipient`.
    ///         The caller pays USDG (approve the desk first). The markup goes to fees; everything
    ///         else, base and premium, goes to the series reserve.
    /// @param maxCost revert if the cost (USDG, rounded up) would be higher
    /// @param agentId a tag for off-chain records only (-1 = none); nothing is checked on-chain
    function buy(uint256 seriesId, uint256 hoursWad, uint256 maxCost, address recipient, int256 agentId)
        external
        nonReentrant
        returns (uint256 cost)
    {
        if (paused) revert IsPaused();
        if (recipient == address(0)) revert ZeroAddress();
        Series storage s = _ser(seriesId);
        Gpu storage g = _gpus[s.gpuId];
        if (!s.open) revert SeriesClosed();
        if (block.timestamp >= s.expiry) revert SeriesExpired();
        if (!g.active) revert GpuInactive();
        if (hoursWad < MIN_HOURS) revert BelowMinimum();
        uint256 market = g.price;
        if (market == 0) revert PriceNotSet();
        if (block.timestamp - g.updatedAt > maxPriceAge) revert PriceStale();
        if (s.soldHours + hoursWad > s.capHours) revert CapExceeded();

        uint256 pricePerHour = _lockedPrice(market, s.premiumBps);
        cost = Math.mulDiv(hoursWad, pricePerHour, WAD, Math.Rounding.Ceil);
        if (cost > maxCost) revert CostAboveMax();
        _bookSale(s, hoursWad, market, cost);

        usdg.safeTransferFrom(msg.sender, address(this), cost);
        s.token.mint(recipient, hoursWad);
        emit HoursBought(seriesId, msg.sender, recipient, agentId, hoursWad, cost, pricePerHour);
    }

    // ---------------------------------------------------------------------------------------------
    // Sessions
    // ---------------------------------------------------------------------------------------------

    /// @notice Escrow `hoursWad` of the caller's hours for a GPU session. No token approval is
    ///         needed: the desk moves its own series tokens. Only before the series expires.
    function start(uint256 seriesId, uint256 hoursWad) external nonReentrant returns (uint256 sessionId) {
        if (paused) revert IsPaused();
        Series storage s = _ser(seriesId);
        if (block.timestamp >= s.expiry) revert SeriesExpired();
        if (hoursWad < MIN_HOURS) revert BelowMinimum();

        sessionId = _sessions.length;
        uint64 reclaimAt = uint64(block.timestamp) + sessionTimeout;
        _sessions.push(
            Session({
                user: msg.sender,
                seriesId: uint32(seriesId),
                startedAt: uint64(block.timestamp),
                reclaimAt: reclaimAt,
                status: SessionStatus.Open,
                hoursWad: hoursWad,
                usedWad: 0
            })
        );
        _openIndex[sessionId] = _openSessions[msg.sender].length;
        _openSessions[msg.sender].push(sessionId);
        s.escrowed += hoursWad;

        s.token.transferFrom(msg.sender, address(this), hoursWad);
        emit SessionStarted(sessionId, msg.sender, seriesId, hoursWad, reclaimAt);
    }

    /// @notice Close a session: burn the `usedWad` hours, return the rest to the user, and pay the
    ///         provider `usedWad` times the series' average base price out of its reserve.
    function settle(uint256 sessionId, uint256 usedWad) external onlyOperator nonReentrant {
        _settle(sessionId, usedWad);
    }

    /// @notice Close a session with nothing used: every escrowed hour returns to the user.
    function cancel(uint256 sessionId) external onlyOperator nonReentrant {
        _settle(sessionId, 0);
    }

    /// @notice Take back all escrowed hours of a session the operator did not settle in time.
    function reclaim(uint256 sessionId) external nonReentrant {
        Session storage x = _openSession(sessionId);
        if (msg.sender != x.user) revert NotSessionUser();
        if (block.timestamp < x.reclaimAt) revert TooEarly();
        Series storage s = _series[x.seriesId];
        uint256 amount = x.hoursWad;

        x.status = SessionStatus.Reclaimed;
        s.escrowed -= amount;
        _dropOpen(msg.sender, sessionId);

        s.token.transfer(msg.sender, amount);
        emit SessionReclaimed(sessionId, msg.sender, x.seriesId, amount);
    }

    function _settle(uint256 sessionId, uint256 usedWad) internal {
        Session storage x = _openSession(sessionId);
        uint256 escrow = x.hoursWad;
        if (usedWad > escrow) revert UsedAboveEscrow();
        Series storage s = _series[x.seriesId];
        address user = x.user;

        uint256 release = usedWad == 0 ? 0 : _retireUsed(s, usedWad);
        x.status = SessionStatus.Settled;
        x.usedWad = usedWad;
        s.escrowed -= escrow;
        _dropOpen(user, sessionId);

        if (usedWad != 0) s.token.burn(address(this), usedWad);
        if (escrow != usedWad) s.token.transfer(user, escrow - usedWad);
        if (release != 0) usdg.safeTransfer(providerPayout, release);
        emit SessionSettled(sessionId, user, x.seriesId, usedWad, escrow - usedWad, release);
    }

    /// @dev Book a sale: the markup goes to fees, the rest of `cost` to the reserve. fee and base
    ///      round down, so cost - fee >= base: the reserve always covers paidBase.
    function _bookSale(Series storage s, uint256 hoursWad, uint256 market, uint256 cost) internal {
        uint256 fee = Math.mulDiv(hoursWad, market * markupBps, WAD * BPS);
        uint256 toReserve = cost - fee;
        s.soldHours += hoursWad;
        s.outstanding += hoursWad;
        s.paidBase += Math.mulDiv(hoursWad, market, WAD);
        s.reserve += toReserve;
        totalReserve += toReserve;
        feesAccrued += fee;
    }

    /// @dev Book `usedWad` hours as consumed: retire their share of paidBase and release the same
    ///      USDG (never more than the reserve) for the provider.
    function _retireUsed(Series storage s, uint256 usedWad) internal returns (uint256 release) {
        uint256 baseShare = _baseShare(s, usedWad);
        release = Math.min(baseShare, s.reserve);
        s.paidBase -= baseShare;
        s.reserve -= release;
        s.outstanding -= usedWad;
        totalReserve -= release;
    }

    // ---------------------------------------------------------------------------------------------
    // Swap-back
    // ---------------------------------------------------------------------------------------------

    /// @notice After expiry, burn `hoursWad` of the caller's hours for USDG. The price per hour is
    ///         the lowest of: the market price less swapFeeBps, the series' average base price paid,
    ///         and reserve / outstanding hours. Rounded down. Never blocked by the pause or by a
    ///         stale price: the last posted price is used whatever its age.
    /// @param minPayout revert if the USDG paid would be lower
    function swapBack(uint256 seriesId, uint256 hoursWad, uint256 minPayout)
        external
        nonReentrant
        returns (uint256 paid)
    {
        Series storage s = _ser(seriesId);
        if (block.timestamp < s.expiry) revert NotExpired();
        if (hoursWad == 0) revert ZeroAmount();
        if (hoursWad > s.outstanding) revert InsufficientHours();

        uint256 market = _gpus[s.gpuId].price;
        uint256 baseShare;
        (paid, baseShare) = _swapMath(s, hoursWad, market);
        if (paid < minPayout) revert PayoutBelowMin();

        s.paidBase -= baseShare;
        s.reserve -= paid;
        s.outstanding -= hoursWad;
        totalReserve -= paid;

        s.token.burn(msg.sender, hoursWad);
        if (paid != 0) usdg.safeTransfer(msg.sender, paid);
        emit SwappedBack(seriesId, msg.sender, hoursWad, paid, market);
    }

    // ---------------------------------------------------------------------------------------------
    // Reserve and fees
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to a series' reserve. Anyone can call (approve the desk first).
    function topUp(uint256 seriesId, uint256 amount) external nonReentrant {
        Series storage s = _ser(seriesId);
        if (amount == 0) revert ZeroAmount();
        s.reserve += amount;
        totalReserve += amount;
        usdg.safeTransferFrom(msg.sender, address(this), amount);
        emit ReserveToppedUp(seriesId, msg.sender, amount);
    }

    /// @notice Send a series' whole reserve to the payout wallet. Only when every hour of the series
    ///         has been burned, or from the series' sweepAt (expiry + the sweepDelay in force when it
    ///         was opened). After a release at sweepAt, hours still unswapped pay nothing.
    function releaseSurplus(uint256 seriesId) external onlyOwner nonReentrant returns (uint256 amount) {
        address to = _payout();
        Series storage s = _ser(seriesId);
        if (s.outstanding != 0 && block.timestamp < s.sweepAt) revert ReserveLocked();
        amount = s.reserve;
        if (amount == 0) revert ZeroAmount();
        s.reserve = 0;
        s.paidBase = 0;
        totalReserve -= amount;
        usdg.safeTransfer(to, amount);
        emit SurplusReleased(seriesId, to, amount);
    }

    /// @notice Send all collected markup to the payout wallet.
    function withdrawFees() external onlyOwner nonReentrant returns (uint256 amount) {
        address to = _payout();
        amount = feesAccrued;
        if (amount == 0) revert ZeroAmount();
        feesAccrued = 0;
        usdg.safeTransfer(to, amount);
        emit FeesWithdrawn(to, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function gpuCount() external view returns (uint256) {
        return _gpus.length;
    }

    /// @notice The id of the GPU listed under `key`. Reverts if there is none.
    function gpuIdOf(bytes32 key) external view returns (uint256) {
        uint256 p = _gpuIdPlusOne[key];
        if (p == 0) revert UnknownGpu();
        return p - 1;
    }

    function gpuInfo(uint256 gpuId) external view returns (GpuInfo memory info) {
        Gpu storage g = _gpu(gpuId);
        info = GpuInfo({
            key: g.key,
            name: g.name,
            symbol: g.symbol,
            active: g.active,
            price: g.price,
            updatedAt: g.updatedAt,
            fresh: g.price != 0 && block.timestamp - g.updatedAt <= maxPriceAge
        });
    }

    function seriesCount() external view returns (uint256) {
        return _series.length;
    }

    function seriesInfo(uint256 seriesId) external view returns (SeriesInfo memory info) {
        Series storage s = _ser(seriesId);
        info = SeriesInfo({
            token: address(s.token),
            gpuId: s.gpuId,
            expiry: s.expiry,
            premiumBps: s.premiumBps,
            capHours: s.capHours,
            soldHours: s.soldHours,
            outstanding: s.outstanding,
            reserve: s.reserve,
            paidBase: s.paidBase,
            open: s.open,
            escrowed: s.escrowed,
            sweepAt: s.sweepAt
        });
    }

    function sessionCount() external view returns (uint256) {
        return _sessions.length;
    }

    function sessionInfo(uint256 sessionId) external view returns (Session memory) {
        if (sessionId >= _sessions.length) revert UnknownSession();
        return _sessions[sessionId];
    }

    /// @notice Ids of `user`'s open sessions (not yet settled, cancelled or reclaimed). Order is not stable.
    function sessionsOf(address user) external view returns (uint256[] memory) {
        return _openSessions[user];
    }

    /// @notice What `hoursWad` of a series costs right now, and the locked price per hour. Pure
    ///         arithmetic on the last posted price: it does not check pause, cap, expiry or freshness
    ///         (see gpuInfo.fresh and seriesInfo). Returns zeros while the price is unset.
    function quote(uint256 seriesId, uint256 hoursWad) external view returns (uint256 cost, uint256 pricePerHour) {
        Series storage s = _ser(seriesId);
        uint256 market = _gpus[s.gpuId].price;
        if (market == 0) return (0, 0);
        pricePerHour = _lockedPrice(market, s.premiumBps);
        cost = Math.mulDiv(hoursWad, pricePerHour, WAD, Math.Rounding.Ceil);
    }

    /// @notice What swapping back `hoursWad` would pay right now, and the price per hour in force.
    ///         It does not check expiry. `payout` is 0 if `hoursWad` exceeds the outstanding hours.
    function swapQuote(uint256 seriesId, uint256 hoursWad)
        external
        view
        returns (uint256 payout_, uint256 pricePerHour)
    {
        Series storage s = _ser(seriesId);
        uint256 o = s.outstanding;
        if (o == 0) return (0, 0);
        uint256 market = _gpus[s.gpuId].price;
        pricePerHour = Math.min(
            market * (BPS - swapFeeBps) / BPS, Math.min(Math.mulDiv(s.paidBase, WAD, o), Math.mulDiv(s.reserve, WAD, o))
        );
        if (hoursWad != 0 && hoursWad <= o) (payout_,) = _swapMath(s, hoursWad, market);
    }

    /// @notice reserve / (outstanding hours * market price), in bps. type(uint256).max when the
    ///         series has no outstanding hours or the price is unset.
    function coverageBps(uint256 seriesId) external view returns (uint256) {
        Series storage s = _ser(seriesId);
        uint256 market = _gpus[s.gpuId].price;
        uint256 value = Math.mulDiv(s.outstanding, market, WAD);
        if (value == 0) return type(uint256).max;
        return Math.mulDiv(s.reserve, BPS, value);
    }

    // ---------------------------------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------------------------------

    function _gpu(uint256 gpuId) internal view returns (Gpu storage) {
        if (gpuId >= _gpus.length) revert UnknownGpu();
        return _gpus[gpuId];
    }

    function _ser(uint256 seriesId) internal view returns (Series storage) {
        if (seriesId >= _series.length) revert UnknownSeries();
        return _series[seriesId];
    }

    function _openSession(uint256 sessionId) internal view returns (Session storage x) {
        if (sessionId >= _sessions.length) revert UnknownSession();
        x = _sessions[sessionId];
        if (x.status != SessionStatus.Open) revert SessionNotOpen();
    }

    function _payout() internal view returns (address to) {
        to = payout;
        if (to == address(0)) revert PayoutNotSet();
    }

    /// @dev market * (1 + markup + premium), rounded up.
    function _lockedPrice(uint256 market, uint256 premiumBps) internal view returns (uint256) {
        return Math.mulDiv(market, BPS + markupBps + premiumBps, BPS, Math.Rounding.Ceil);
    }

    /// @dev The part of paidBase that belongs to `hoursWad` of the outstanding hours (rounded down;
    ///      the last hours out take whatever is left).
    function _baseShare(Series storage s, uint256 hoursWad) internal view returns (uint256) {
        uint256 o = s.outstanding;
        return hoursWad == o ? s.paidBase : Math.mulDiv(hoursWad, s.paidBase, o);
    }

    /// @dev Swap-back payout for `hoursWad` (<= outstanding, > 0) and the paidBase it retires.
    function _swapMath(Series storage s, uint256 hoursWad, uint256 market)
        internal
        view
        returns (uint256 paid, uint256 baseShare)
    {
        baseShare = _baseShare(s, hoursWad);
        uint256 byMarket = Math.mulDiv(hoursWad, market * (BPS - swapFeeBps), WAD * BPS);
        uint256 byReserve = Math.mulDiv(hoursWad, s.reserve, s.outstanding);
        paid = Math.min(byMarket, Math.min(baseShare, byReserve));
    }

    function _dropOpen(address user, uint256 sessionId) internal {
        uint256[] storage list = _openSessions[user];
        uint256 i = _openIndex[sessionId];
        uint256 last = list[list.length - 1];
        if (last != sessionId) {
            list[i] = last;
            _openIndex[last] = i;
        }
        list.pop();
        delete _openIndex[sessionId];
    }

    /// @dev UTC calendar date of a unix time (days-to-civil).
    function _civil(uint256 ts) internal pure returns (uint256 y, uint256 m, uint256 d) {
        uint256 z = ts / 1 days + 719_468;
        uint256 era = z / 146_097;
        uint256 doe = z - era * 146_097;
        uint256 yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        d = doy - (153 * mp + 2) / 5 + 1;
        m = mp < 10 ? mp + 3 : mp - 9;
        y = yoe + era * 400 + (m <= 2 ? 1 : 0);
    }

    /// @dev `n` (0..99) as two digits.
    function _two(uint256 n) internal pure returns (string memory) {
        bytes memory b = new bytes(2);
        b[0] = bytes1(uint8(48 + n / 10));
        b[1] = bytes1(uint8(48 + n % 10));
        return string(b);
    }
}
