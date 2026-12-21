// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {ISeatMarket} from "../interfaces/ISeatMarket.sol";
import {IExtsload} from "../buyback/MiraiPoolPrice.sol";

/// @title SeatMarket
/// @notice The price of the stake token, with a memory. A keeper posts the lowest pool price of the last hour;
///         this contract keeps the low and the high of each day, reads the live pool itself, and answers with
///         the most careful number of the three. A pump cannot raise what a stake counts for: the seven-day low
///         holds it down. A crash counts at once: the live pool price is part of the answer.
/// @dev The token trades against ETH in one Uniswap v4 pool, ETH against USDG in another. In both, ETH is
///      currency0, so sqrt prices read "currency1 per ETH".
contract SeatMarket is ISeatMarket, Ownable2Step {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant Q96 = 2 ** 96;
    /// @notice Prices are USDG base units per whole token, times this.
    uint256 public constant SCALE = 1e12;
    /// @notice The most one post may raise the price over the last one (50%). Falls are not limited.
    uint256 public constant MAX_UP_BPS = 5_000;
    /// @notice The least time between two posts.
    uint256 public constant MIN_INTERVAL = 5 minutes;
    /// @notice Days that count toward the low and the range: today and the seven before it.
    uint256 public constant WINDOW_DAYS = 8;
    /// @notice A day counts as recorded with at least this many posts.
    uint256 public constant MIN_POSTS_PER_DAY = 12;

    address public immutable token;
    uint256 internal immutable _unit; // 10 ** token decimals
    IExtsload public immutable poolManager;
    bytes32 public immutable tokenPoolId;
    bytes32 public immutable usdgPoolId;

    struct Day {
        uint112 low;
        uint112 high;
        uint32 posts;
    }

    struct Limits {
        uint32 maxAge; // a posted price older than this lends nothing (2 hours)
        uint16 maxDropBps; // a live price this far under the posted one lends nothing (20%)
        uint16 calmRangeBps; // the week's high over its low, at most this, counts as calm (15000 = 1.5x)
    }

    address public keeper;
    uint256 public price;
    uint256 public updatedAt;
    mapping(uint256 => Day) public dayOf;
    Limits internal _limits;

    event KeeperSet(address indexed keeper);
    event PricePosted(uint256 price, uint256 updatedAt);
    event LimitsSet(uint32 maxAge, uint16 maxDropBps, uint16 calmRangeBps);

    error ZeroAddress();
    error ZeroPrice();
    error NotKeeper();
    error TooSoon();
    error JumpTooLarge();
    error BadLimits();

    constructor(
        address token_,
        uint8 tokenDecimals,
        address poolManager_,
        bytes32 tokenPoolId_,
        bytes32 usdgPoolId_,
        address owner_,
        address keeper_
    ) Ownable(owner_) {
        if (token_ == address(0) || poolManager_ == address(0) || keeper_ == address(0)) revert ZeroAddress();
        token = token_;
        _unit = 10 ** tokenDecimals;
        poolManager = IExtsload(poolManager_);
        tokenPoolId = tokenPoolId_;
        usdgPoolId = usdgPoolId_;
        keeper = keeper_;
        _limits = Limits({maxAge: 2 hours, maxDropBps: 2_000, calmRangeBps: 15_000});
        emit KeeperSet(keeper_);
    }

    // ---------------------------------------------------------------------------------------------
    // Posting
    // ---------------------------------------------------------------------------------------------

    /// @notice Post the lowest price of the last hour. Keeper only.
    /// @dev A stolen keeper key cannot lift the price fast: +50% per post, and the seven-day low does not
    ///      move up until the old days drop out of the window.
    function post(uint256 price_) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (price_ == 0) revert ZeroPrice();
        uint256 last = price;
        if (last != 0) {
            if (block.timestamp < updatedAt + MIN_INTERVAL) revert TooSoon();
            if (price_ * BPS > last * (BPS + MAX_UP_BPS)) revert JumpTooLarge();
        }
        if (price_ > type(uint112).max) revert JumpTooLarge();
        price = price_;
        updatedAt = block.timestamp;
        Day storage d = dayOf[block.timestamp / 1 days];
        // forge-lint: disable-next-line(unsafe-typecast)
        uint112 p = uint112(price_);
        if (d.posts == 0 || p < d.low) d.low = p;
        if (p > d.high) d.high = p;
        d.posts += 1;
        emit PricePosted(price_, block.timestamp);
    }

    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setLimits(Limits calldata l) external onlyOwner {
        if (
            l.maxAge < 30 minutes || l.maxAge > 1 days || l.maxDropBps == 0 || l.maxDropBps > 5_000
                || l.calmRangeBps < BPS || l.calmRangeBps > 30_000
        ) revert BadLimits();
        _limits = l;
        emit LimitsSet(l.maxAge, l.maxDropBps, l.calmRangeBps);
    }

    // ---------------------------------------------------------------------------------------------
    // Reading
    // ---------------------------------------------------------------------------------------------

    function limits() external view returns (Limits memory) {
        return _limits;
    }

    /// @inheritdoc ISeatMarket
    function postedPrice() external view returns (uint256, uint256) {
        return (price, updatedAt);
    }

    /// @inheritdoc ISeatMarket
    function steadyPrice() public view returns (uint256) {
        (uint256 low,,) = week();
        return Math.min(price, low);
    }

    /// @inheritdoc ISeatMarket
    function lendingPrice() external view returns (uint256 p, bool calm, bool live) {
        uint256 posted = price;
        if (posted == 0) return (0, false, false);
        (uint256 low, uint256 high, bool full) = week();
        uint256 spot = spotPrice();
        p = Math.min(Math.min(posted, low), spot);
        calm = full && high * BPS <= low * _limits.calmRangeBps;
        live = p != 0 && block.timestamp - updatedAt <= _limits.maxAge && spot * BPS >= posted * (BPS - _limits.maxDropBps);
    }

    /// @notice The low and the high of the last seven days and today.
    /// @return low the lowest post of the window
    /// @return high the highest post of the window
    /// @return full true when each of the seven days before today has enough posts
    function week() public view returns (uint256 low, uint256 high, bool full) {
        uint256 today = block.timestamp / 1 days;
        low = type(uint256).max;
        full = true;
        for (uint256 i; i < WINDOW_DAYS; ++i) {
            Day memory d = dayOf[today - i];
            if (i != 0 && d.posts < MIN_POSTS_PER_DAY) full = false;
            if (d.posts == 0) continue;
            if (d.low < low) low = d.low;
            if (d.high > high) high = d.high;
        }
        // nothing posted for a week: the last price is all there is
        if (high == 0) return (price, price, false);
    }

    /// @inheritdoc ISeatMarket
    function spotPrice() public view returns (uint256) {
        uint256 t = _sqrtPrice(tokenPoolId);
        uint256 u = _sqrtPrice(usdgPoolId);
        if (t == 0 || u == 0) return 0;
        // USDG per token = (u / t)^2, both "per ETH" in base units
        uint256 r = Math.mulDiv(u, Q96, t);
        return Math.mulDiv(Math.mulDiv(r, r, Q96), _unit * SCALE, Q96);
    }

    /// @inheritdoc ISeatMarket
    /// @dev With liquidity L at sqrt price s (token per ETH), selling until the token is 20% cheaper pays out
    ///      L / s * (1 - sqrt(0.8)) ETH. The pool's liquidity in its current range is taken to reach that far.
    function depth() external view returns (uint256) {
        uint256 t = _sqrtPrice(tokenPoolId);
        uint256 u = _sqrtPrice(usdgPoolId);
        if (t == 0 || u == 0) return 0;
        uint256 l = uint128(uint256(poolManager.extsload(bytes32(uint256(_stateSlot(tokenPoolId)) + 3))));
        uint256 eth = Math.mulDiv(Math.mulDiv(l, Q96, t), 1_055, BPS);
        return Math.mulDiv(Math.mulDiv(eth, u, Q96), u, Q96);
    }

    function _sqrtPrice(bytes32 id) internal view returns (uint256) {
        return uint160(uint256(poolManager.extsload(_stateSlot(id))));
    }

    /// @dev PoolManager keeps pools in the mapping at slot 6.
    function _stateSlot(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, uint256(6)));
    }
}
