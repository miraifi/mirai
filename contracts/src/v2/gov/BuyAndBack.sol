// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {GuardianPause} from "./GuardianPause.sol";
import {IMiraiSwapRouter, IBuyPrice} from "./interfaces/IGovDeps.sol";

/// @title BuyAndBack
/// @notice Turns the revenue router's buy leg (USDG) into $MIRAI in small, price-bounded chunks and sends every
///         token it buys to a fixed recipient (the burn sink, or the protocol's own holding address).
///
///         `buy(amountIn, minOut)` (anyone) swaps `amountIn` USDG through the configured swap adapter, only when:
///         - at least `gap` passed since the last buy;
///         - `amountIn` is at least MIN_CHUNK, at most `chunkMax`, and within the UTC day's budget (the larger of
///           MIN_CHUNK and 1/`budgetDivisor` of the USDG on hand, counting what the day already spent);
///         - the oracle price is fresh and not flagged volatile; then the tokens received must be at least the
///           oracle quote less `maxSlippageBps` (and at least the caller's `minOut`).
///         BuyAndBack measures what actually arrived and what actually left; it never trusts the adapter's reply.
///         Whoever sandwiches a buy can take at most `maxSlippageBps` of one chunk, at most once per `gap`.
///
///         USDG leaves only into a swap. $MIRAI leaves only to `recipient`. Other tokens can be rescued by the owner.
contract BuyAndBack is GuardianPause, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    /// @notice Oracle prices are USDG base units per whole token, times this.
    uint256 public constant PRICE_SCALE = 1e12;
    /// @notice No buy under this.
    uint256 public constant MIN_CHUNK = 1e6;
    /// @notice `chunkMax` never goes above this.
    uint256 public constant MAX_CHUNK = 5_000e6;
    /// @notice `maxSlippageBps` never goes above this.
    uint256 public constant MAX_SLIPPAGE_BPS = 500;
    uint256 public constant MIN_GAP = 10 minutes;
    uint256 public constant MAX_GAP = 7 days;
    uint256 public constant MIN_PRICE_AGE = 1 minutes;
    uint256 public constant MAX_PRICE_AGE = 1 days;
    uint256 public constant MAX_BUDGET_DIVISOR = 60;
    /// @notice The sink used when the deployer names no recipient.
    address public constant DEFAULT_SINK = 0x000000000000000000000000000000000000dEaD;

    struct BuyParams {
        uint64 chunkMax; // largest single buy (100 USDG)
        uint32 gap; // time between buys (1 hour)
        uint32 maxPriceAge; // older oracle readings are unusable (1 hour)
        uint16 maxSlippageBps; // tolerance under the oracle quote (150)
        uint8 budgetDivisor; // a day spends at most 1/divisor of what is on hand (7)
    }

    /// @notice USDG.
    IERC20 public immutable usdg;
    /// @notice Where every bought token goes (immutable: no owner can redirect them).
    address public immutable recipient;

    /// @notice $MIRAI, set once.
    IERC20 public token;
    uint8 public tokenDecimals;
    /// @notice The swap adapter.
    IMiraiSwapRouter public swapRouter;
    /// @notice USDG price source for $MIRAI (MiraiBuyPrice).
    IBuyPrice public oracle;

    BuyParams internal _bp;

    uint64 public lastBuyAt;
    /// @notice UTC day index of the current budget.
    uint256 public budgetDay;
    uint256 public dayBudget;
    uint256 public daySpent;
    uint256 public totalSpent;
    uint256 public totalBought;

    event Bought(address indexed caller, uint256 usdgSpent, uint256 tokensBought, uint256 price);
    event TokenSet(address indexed token, uint8 decimals);
    event SwapRouterSet(address indexed swapRouter);
    event OracleSet(address indexed oracle);
    event BuyParamsSet(uint256 chunkMax, uint256 gap, uint256 maxPriceAge, uint256 maxSlippageBps, uint256 divisor);
    event Rescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error TokenNotSet();
    error TokenAlreadySet();
    error NotConfigured();
    error TooSoon(uint256 nextAt);
    error ChunkOutOfRange(uint256 amountIn, uint256 maxAllowed);
    error PriceUnusable();
    error PriceVolatile();
    error Slippage(uint256 received, uint256 required);
    error Overspent(uint256 spent, uint256 amountIn);
    error InvalidParams();
    error CannotRescue();

    /// @param usdg_ USDG
    /// @param token_ $MIRAI (0 if not launched yet; then `setToken` once)
    /// @param swapRouter_ swap adapter (may be 0 until set)
    /// @param oracle_ price source (may be 0 until set)
    /// @param recipient_ where bought tokens go (0 = 0x...dEaD)
    /// @param owner_ the TimelockController
    /// @param guardian_ the guardian (pause of `buy` only)
    constructor(
        IERC20 usdg_,
        IERC20 token_,
        IMiraiSwapRouter swapRouter_,
        IBuyPrice oracle_,
        address recipient_,
        address owner_,
        address guardian_
    ) Ownable(owner_) GuardianPause(guardian_) {
        if (address(usdg_) == address(0)) revert ZeroAddress();
        usdg = usdg_;
        recipient = recipient_ == address(0) ? DEFAULT_SINK : recipient_;
        if (address(token_) != address(0)) _setToken(token_);
        swapRouter = swapRouter_;
        oracle = oracle_;
        _bp = BuyParams({chunkMax: 100e6, gap: 1 hours, maxPriceAge: 1 hours, maxSlippageBps: 150, budgetDivisor: 7});
        emit SwapRouterSet(address(swapRouter_));
        emit OracleSet(address(oracle_));
    }

    // ---------------------------------------------------------------------------------------------
    // Anyone
    // ---------------------------------------------------------------------------------------------

    /// @notice Buy $MIRAI with `amountIn` USDG, within every bound above.
    /// @param amountIn USDG to spend
    /// @param minOut the caller's own floor on tokens received (the oracle floor applies anyway)
    /// @return bought tokens bought and sent to `recipient`
    function buy(uint256 amountIn, uint256 minOut) external nonReentrant whenNotPaused returns (uint256 bought) {
        if (address(token) == address(0)) revert TokenNotSet();
        if (address(swapRouter) == address(0) || address(oracle) == address(0)) revert NotConfigured();
        BuyParams memory bp = _bp;
        uint256 last = lastBuyAt;
        if (last != 0 && block.timestamp < last + bp.gap) revert TooSoon(last + bp.gap);

        (uint256 day, uint256 budget, uint256 spentToday, uint256 maxAllowed) = _budgetNow(bp);
        if (amountIn < MIN_CHUNK || amountIn > maxAllowed) revert ChunkOutOfRange(amountIn, maxAllowed);

        (uint256 price, uint256 floorOut) = _quoteFloor(amountIn, bp);
        uint256 spent;
        (spent, bought) = _swap(amountIn, Math.max(floorOut, minOut));

        lastBuyAt = uint64(block.timestamp);
        budgetDay = day;
        dayBudget = budget;
        daySpent = spentToday + spent;
        totalSpent += spent;
        totalBought += bought;
        token.safeTransfer(recipient, bought);
        emit Bought(msg.sender, spent, bought, price);
    }

    /// @dev One exact-input swap through the adapter, judged only by the balances that moved.
    function _swap(uint256 amountIn, uint256 need) internal returns (uint256 spent, uint256 bought) {
        IERC20 t = token;
        address r = address(swapRouter);
        uint256 usdgBefore = usdg.balanceOf(address(this));
        uint256 tokBefore = t.balanceOf(address(this));
        usdg.forceApprove(r, amountIn);
        IMiraiSwapRouter(r).swapExactIn(address(usdg), address(t), amountIn, need, address(this));
        usdg.forceApprove(r, 0);
        uint256 usdgAfter = usdg.balanceOf(address(this));
        spent = usdgBefore > usdgAfter ? usdgBefore - usdgAfter : 0;
        if (spent > amountIn) revert Overspent(spent, amountIn);
        bought = t.balanceOf(address(this)) - tokBefore;
        if (bought < need) revert Slippage(bought, need);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (timelock)
    // ---------------------------------------------------------------------------------------------

    /// @notice Set $MIRAI, once.
    function setToken(IERC20 token_) external onlyOwner {
        if (address(token) != address(0)) revert TokenAlreadySet();
        if (address(token_) == address(0)) revert ZeroAddress();
        _setToken(token_);
    }

    function setSwapRouter(IMiraiSwapRouter swapRouter_) external onlyOwner {
        swapRouter = swapRouter_;
        emit SwapRouterSet(address(swapRouter_));
    }

    function setOracle(IBuyPrice oracle_) external onlyOwner {
        oracle = oracle_;
        emit OracleSet(address(oracle_));
    }

    function setBuyParams(BuyParams calldata bp) external onlyOwner {
        if (
            bp.chunkMax < MIN_CHUNK || bp.chunkMax > MAX_CHUNK || bp.gap < MIN_GAP || bp.gap > MAX_GAP
                || bp.maxPriceAge < MIN_PRICE_AGE || bp.maxPriceAge > MAX_PRICE_AGE
                || bp.maxSlippageBps > MAX_SLIPPAGE_BPS || bp.budgetDivisor == 0
                || bp.budgetDivisor > MAX_BUDGET_DIVISOR
        ) revert InvalidParams();
        _bp = bp;
        emit BuyParamsSet(bp.chunkMax, bp.gap, bp.maxPriceAge, bp.maxSlippageBps, bp.budgetDivisor);
    }

    /// @notice Send a token other than USDG and $MIRAI that reached this contract by mistake.
    function rescue(IERC20 t, address to, uint256 amount) external onlyOwner nonReentrant {
        if (address(t) == address(usdg) || address(t) == address(token)) revert CannotRescue();
        if (to == address(0)) revert ZeroAddress();
        t.safeTransfer(to, amount);
        emit Rescued(address(t), to, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function buyParams() external view returns (BuyParams memory) {
        return _bp;
    }

    /// @notice The oracle price and the least tokens a buy of `amountIn` must return now.
    function quoteFloor(uint256 amountIn) external view returns (uint256 price, uint256 floorOut) {
        return _quoteFloor(amountIn, _bp);
    }

    /// @notice The largest buy allowed right now (0 while waiting for the gap).
    function maxBuyNow() external view returns (uint256) {
        BuyParams memory bp = _bp;
        uint256 last = lastBuyAt;
        if (last != 0 && block.timestamp < last + bp.gap) return 0;
        (,,, uint256 m) = _budgetNow(bp);
        return m < MIN_CHUNK ? 0 : m;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _setToken(IERC20 token_) internal {
        uint8 d = IERC20Metadata(address(token_)).decimals();
        if (d > 24) revert InvalidParams();
        token = token_;
        tokenDecimals = d;
        emit TokenSet(address(token_), d);
    }

    /// @dev The UTC day's budget as of now: the larger of what was set earlier today and 1/divisor of the USDG on
    ///      hand plus what the day already spent (so revenue arriving during the day raises it), never under
    ///      MIN_CHUNK. Returns the largest buy allowed now.
    function _budgetNow(BuyParams memory bp)
        internal
        view
        returns (uint256 day, uint256 budget, uint256 spentToday, uint256 maxAllowed)
    {
        uint256 bal = usdg.balanceOf(address(this));
        day = block.timestamp / 1 days;
        bool sameDay = day == budgetDay;
        spentToday = sameDay ? daySpent : 0;
        uint256 stored = sameDay ? dayBudget : 0;
        budget = Math.max(stored, Math.max(MIN_CHUNK, (bal + spentToday) / bp.budgetDivisor));
        uint256 left = budget > spentToday ? budget - spentToday : 0;
        maxAllowed = Math.min(Math.min(left, bp.chunkMax), bal);
    }

    function _quoteFloor(uint256 amountIn, BuyParams memory bp)
        internal
        view
        returns (uint256 price, uint256 floorOut)
    {
        IBuyPrice o = oracle;
        if (address(o) == address(0) || address(token) == address(0)) revert NotConfigured();
        uint256 updatedAt;
        bool volatile_;
        try o.getPrice(address(token)) returns (uint256 p, uint256 u, bool v) {
            (price, updatedAt, volatile_) = (p, u, v);
        } catch {
            revert PriceUnusable();
        }
        if (price == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > bp.maxPriceAge) {
            revert PriceUnusable();
        }
        if (volatile_) revert PriceVolatile();
        // tokens the oracle says amountIn buys, less the tolerance, rounded up
        uint256 expected = Math.mulDiv(amountIn, 10 ** tokenDecimals * PRICE_SCALE, price);
        floorOut = Math.mulDiv(expected, BPS - bp.maxSlippageBps, BPS, Math.Rounding.Ceil);
    }
}
