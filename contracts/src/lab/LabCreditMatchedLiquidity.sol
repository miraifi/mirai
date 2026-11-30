// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ICreditMatchedLiquidity, IPriceFeed, ITradingStatus} from "./interfaces/ICreditMatchedLiquidity.sol";
import {LabRangePositions, LabRangePool} from "./LabRange.sol";
import {LabCalls} from "./LabCalls.sol";

interface IOwnerOfAgent {
    function ownerOf(uint256 agentId) external view returns (address);
}

/// @title MIRAI Lab credit-matched liquidity
/// @notice ERC-8465, made for one lender through the lab factory. A holder pairs base tokens it owns with quote the
///         lender lends, in a position of the lab position manager that this escrow holds. Quote fees repay the
///         lender first. The holder closes by repaying what it owes. Anyone unwinds a position whose value at the
///         feed's price (never the pool's) no longer covers the loan by the margin set at opening, or that is due;
///         the lender's base goes straight to its fallback address. Without a price for the hand-over delay (or a day
///         after the base stops trading for good), anyone hands the position over without a price.
contract LabCreditMatchedLiquidity is ICreditMatchedLiquidity, IERC165, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_PRICE = 1e36;
    uint256 public constant TERMINAL_GRACE = 86_400;
    uint32 public constant MIN_HANDOVER = 14 days;
    uint256 public constant READ_GAS = 100_000;
    uint256 public constant COLLECT_GAS = 400_000;

    struct Terms {
        uint32 maxPriceAge;
        uint16 unwindBps;
        uint16 gapBps;
        uint16 ltvBps;
        uint16 chargeBps;
        uint32 term;
        uint32 handoverDelay;
    }

    bool private _initialized;
    address public lender;
    address private _quote;
    address private _registry;
    address public positionManager;
    address private _fallback;
    Terms public terms;

    mapping(address => address) private _oracle;
    mapping(address => address) public statusSourceOf;
    Position[] private _positions;

    event CmlInitialized(address indexed lender, address quote, address positionManager, address lenderFallback);
    event PoolSet(address indexed pool, address priceFeed, address statusSource);
    event LenderWithdrew(address indexed to, uint256 amount);

    error LabAlreadyInitialized();
    error LabNotLender();
    error LabBadTerms();
    error LabBadPool(address pool);
    error LabPriceNotUsable();
    error LabZeroAmount();
    error LabAboveQuoteLimit(uint256 amount, uint256 limit);
    error LabNotAgentOwner();
    error LabWouldBeUnwindable();
    error LabNotOpen(uint256 positionId);
    error LabNotHolder();
    error LabShortRepayment(uint256 got, uint256 owed);
    error LabNothingOwed();
    error LabNotUnwindable();
    error LabHandoverNotDue();
    error LabZeroAddress();

    constructor() {
        _initialized = true;
    }

    function initialize(address lender_, address quote_, address registry_, address positionManager_, address fallback_, Terms calldata t) external {
        if (_initialized) revert LabAlreadyInitialized();
        if (lender_ == address(0) || quote_ == address(0) || positionManager_ == address(0)) revert LabZeroAddress();
        if (t.unwindBps <= 10_000 || t.gapBps >= 10_000 || t.ltvBps == 0 || t.ltvBps >= 10_000 || t.maxPriceAge == 0 || t.chargeBps > 2_000) {
            revert LabBadTerms();
        }
        if (t.handoverDelay < MIN_HANDOVER) revert LabBadTerms();
        _initialized = true;
        lender = lender_;
        _quote = quote_;
        _registry = registry_;
        positionManager = positionManager_;
        _fallback = fallback_ == address(0) ? lender_ : fallback_;
        terms = t;
        emit CmlInitialized(lender_, quote_, positionManager_, _fallback);
    }

    modifier onlyLender() {
        if (msg.sender != lender) revert LabNotLender();
        _;
    }

    // ── lender ──

    /// @notice Names the price feed (and the status source, zero for a base traded continuously) for new positions in
    ///         a pool of the lab position manager whose quote is this escrow's quote token.
    function setPool(address pool, address priceFeed, address statusSource) external onlyLender {
        LabRangePositions pm = LabRangePositions(positionManager);
        if (!pm.isPool(pool) || LabRangePool(pool).token1() != _quote) revert LabBadPool(pool);
        if (priceFeed != address(0)) {
            (bool ok,) = _usablePrice(pool, priceFeed, statusSource, terms.maxPriceAge, true);
            if (!ok) revert LabPriceNotUsable();
        }
        _oracle[pool] = priceFeed;
        statusSourceOf[pool] = statusSource;
        emit PoolSet(pool, priceFeed, statusSource);
    }

    function withdraw(address to, uint256 amount) external onlyLender nonReentrant {
        if (to == address(0)) revert LabZeroAddress();
        IERC20(_quote).safeTransfer(to, amount);
        emit LenderWithdrew(to, amount);
    }

    // ── ERC-8465 views ──

    function quoteToken() external view returns (address) {
        return _quote;
    }

    function identityRegistry() external view returns (address) {
        return _registry;
    }

    function lenderFallback() external view returns (address) {
        return _fallback;
    }

    function oracleOf(address pool) external view returns (address) {
        return _oracle[pool];
    }

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    function quoteLimit(address pool, uint256 baseIn) public view returns (uint256) {
        address feed = _oracle[pool];
        if (feed == address(0) || baseIn == 0) return 0;
        (bool ok, uint256 p) = _usablePrice(pool, feed, statusSourceOf[pool], terms.maxPriceAge, true);
        if (!ok) return 0;
        uint256 lim = Math.mulDiv(Math.mulDiv(baseIn, p, 1e18), terms.ltvBps, 10_000);
        uint256 bal = IERC20(_quote).balanceOf(address(this));
        return lim < bal ? lim : bal;
    }

    function position(uint256 positionId) public view returns (Position memory p) {
        if (positionId != 0 && positionId <= _positions.length) p = _positions[positionId - 1];
    }

    function health(uint256 positionId) public view returns (uint256 valueInQuote, uint256 owed, bool unwindable) {
        Position memory p = position(positionId);
        if (p.status != Status.Open) return (0, 0, false);
        (bool ok, uint256 price) = _usablePrice(p.pool, p.priceFeed, p.statusSource, p.maxPriceAge, true);
        if (!ok) revert LabPriceNotUsable();
        valueInQuote = _value(p.tokenId, price);
        owed = p.owed;
        unwindable = _unwindable(p, valueInQuote);
    }

    /// @notice Whether a hand-over is due now (the position is open, owes something and has no usable price).
    function handoverDue(uint256 positionId) public view returns (bool) {
        Position memory p = position(positionId);
        if (p.status != Status.Open || p.owed == 0) return false;
        (bool ok,) = _usablePrice(p.pool, p.priceFeed, p.statusSource, p.maxPriceAge, true);
        if (ok) return false;
        (ITradingStatus.TradingStatus st, uint64 since) = _status(p.statusSource);
        if (p.statusSource != address(0) && st == ITradingStatus.TradingStatus.Terminal && since <= block.timestamp && block.timestamp >= since + TERMINAL_GRACE) {
            return true;
        }
        if (p.dueAt == 0 || block.timestamp < uint256(p.dueAt) + p.handoverDelay) return false;
        if (p.statusSource != address(0) && st == ITradingStatus.TradingStatus.Halted) return since <= block.timestamp && block.timestamp - since > p.handoverDelay;
        bool silent = !_feedAnswered(p.pool, p.priceFeed, p.handoverDelay);
        if (!silent) return false;
        return p.statusSource == address(0) || st == ITradingStatus.TradingStatus.Trading || st == ITradingStatus.TradingStatus.Unknown
            || st == ITradingStatus.TradingStatus.Terminal;
    }

    // ── ERC-8465 actions ──

    function open(address pool, uint256 baseIn, uint256 quoteToBorrow, int24 tickLower, int24 tickUpper, uint256 agentId)
        external
        nonReentrant
        returns (uint256 positionId)
    {
        if (baseIn == 0 || quoteToBorrow == 0) revert LabZeroAmount();
        uint256 lim = quoteLimit(pool, baseIn);
        if (quoteToBorrow > lim) revert LabAboveQuoteLimit(quoteToBorrow, lim);
        if (agentId != 0 && IOwnerOfAgent(_registry).ownerOf(agentId) != msg.sender) revert LabNotAgentOwner();
        (uint256 tokenId, uint256 baseUsed, uint256 quoteUsed) = _mint(pool, baseIn, quoteToBorrow, tickLower, tickUpper);
        positionId = _record(pool, agentId, tokenId, baseUsed, quoteUsed);
        _checkGap(_positions[positionId - 1]);
        emit PositionOpened(positionId, msg.sender, agentId, pool, baseUsed, quoteUsed);
    }

    function applyFees(uint256 positionId) external nonReentrant returns (uint256 toLender, uint256 toHolder) {
        Position storage p = _open(positionId);
        IERC20 q = IERC20(_quote);
        uint256 before = q.balanceOf(address(this));
        LabRangePositions(p.positionManager).collect(p.tokenId, address(this), 0, type(uint256).max);
        uint256 got = q.balanceOf(address(this)) - before;
        toLender = got < p.owed ? got : p.owed;
        p.owed -= toLender;
        uint256 rest = got - toLender;
        if (rest != 0) {
            uint256 hb = q.balanceOf(p.holder);
            q.safeTransfer(p.holder, rest);
            toHolder = q.balanceOf(p.holder) - hb;
        }
        emit FeesApplied(positionId, toLender, toHolder);
    }

    function close(uint256 positionId) external nonReentrant {
        Position storage p = _open(positionId);
        if (msg.sender != p.holder) revert LabNotHolder();
        uint256 owed = p.owed;
        uint256 got;
        if (owed != 0) {
            uint256 before = IERC20(_quote).balanceOf(address(this));
            IERC20(_quote).safeTransferFrom(msg.sender, address(this), owed);
            got = IERC20(_quote).balanceOf(address(this)) - before;
            if (got < owed) revert LabShortRepayment(got, owed);
        }
        p.owed = 0;
        p.status = Status.Closed;
        LabRangePositions(p.positionManager).transferFrom(address(this), p.holder, p.tokenId);
        emit PositionClosed(positionId, got);
    }

    function unwind(uint256 positionId) external nonReentrant {
        Position storage p = _open(positionId);
        if (p.owed == 0) revert LabNothingOwed();
        (bool ok, uint256 price) = _usablePrice(p.pool, p.priceFeed, p.statusSource, p.maxPriceAge, true);
        if (ok) {
            if (!_unwindable(p, _value(p.tokenId, price))) revert LabNotUnwindable();
            _unwindAt(positionId, p, price);
        } else {
            if (!handoverDue(positionId)) revert LabHandoverNotDue();
            _handOver(positionId, p);
        }
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(ICreditMatchedLiquidity).interfaceId;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    // ── internals: opening ──

    function _mint(address pool, uint256 baseIn, uint256 quoteToBorrow, int24 tickLower, int24 tickUpper)
        private
        returns (uint256 tokenId, uint256 baseUsed, uint256 quoteUsed)
    {
        address base = LabRangePool(pool).token0();
        uint256 baseGot = _pull(base, baseIn);
        uint256 b0 = IERC20(base).balanceOf(address(this));
        uint256 q0 = IERC20(_quote).balanceOf(address(this));
        tokenId = _mintPosition(base, LabRangePositions.MintParams(pool, baseGot, quoteToBorrow, tickLower, tickUpper, address(this)));
        baseUsed = b0 - IERC20(base).balanceOf(address(this));
        quoteUsed = q0 - IERC20(_quote).balanceOf(address(this));
        if (baseGot > baseUsed) IERC20(base).safeTransfer(msg.sender, baseGot - baseUsed);
    }

    function _pull(address token, uint256 amount) private returns (uint256 got) {
        uint256 b0 = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        got = IERC20(token).balanceOf(address(this)) - b0;
    }

    function _mintPosition(address base, LabRangePositions.MintParams memory mp) private returns (uint256 tokenId) {
        IERC20(base).forceApprove(positionManager, mp.amount0Max);
        IERC20(_quote).forceApprove(positionManager, mp.amount1Max);
        (tokenId,,,) = LabRangePositions(positionManager).mint(mp);
        IERC20(base).forceApprove(positionManager, 0);
        IERC20(_quote).forceApprove(positionManager, 0);
    }

    function _record(address pool, uint256 agentId, uint256 tokenId, uint256 baseUsed, uint256 quoteUsed) private returns (uint256 positionId) {
        Terms memory t = terms;
        Position storage p = _positions.push();
        p.holder = msg.sender;
        p.agentId = agentId;
        p.pool = pool;
        p.positionManager = positionManager;
        p.tokenId = tokenId;
        p.priceFeed = _oracle[pool];
        p.statusSource = statusSourceOf[pool];
        p.maxPriceAge = t.maxPriceAge;
        p.unwindBps = t.unwindBps;
        p.gapBps = t.gapBps;
        p.openedAt = uint64(block.timestamp);
        p.dueAt = t.term == 0 ? 0 : uint64(block.timestamp) + t.term;
        p.handoverDelay = t.handoverDelay;
        p.baseIn = baseUsed;
        p.quoteLent = quoteUsed;
        p.owed = quoteUsed + Math.mulDiv(quoteUsed, t.chargeBps, 10_000, Math.Rounding.Ceil);
        p.status = Status.Open;
        positionId = _positions.length;
    }

    function _checkGap(Position storage p) private view {
        (, uint256 price) = _usablePrice(p.pool, p.priceFeed, p.statusSource, p.maxPriceAge, true);
        uint256 gapped = Math.mulDiv(price, 10_000 - p.gapBps, 10_000);
        if (_unwindable(p, _value(p.tokenId, gapped))) revert LabWouldBeUnwindable();
    }

    // ── internals: unwinding ──

    function _unwindAt(uint256 positionId, Position storage p, uint256 price) private {
        LabRangePositions pm = LabRangePositions(p.positionManager);
        (, uint128 liq) = pm.positionInfo(p.tokenId);
        if (liq != 0) pm.decreaseLiquidity(p.tokenId, liq);
        uint256 owed = p.owed;
        uint256 gotQuote = _takeQuote(p, owed);
        uint256 baseValue;
        address to = p.holder;
        if (gotQuote < owed) {
            (uint256 owed0,) = pm.owedNow(p.tokenId);
            uint256 need = Math.mulDiv(owed - gotQuote, 1e18, price, Math.Rounding.Ceil);
            uint256 take = need < owed0 ? need : owed0;
            if (take != 0) {
                address base = LabRangePool(p.pool).token0();
                uint256 fb0 = _balanceOf(base, _fallback);
                // a fixed allowance: only the base token itself, not a caller short of gas, can make this payout fail
                if (gasleft() < (COLLECT_GAS * 64) / 63 + 20_000) revert LabCalls.LabNotEnoughGasForCall(COLLECT_GAS);
                try pm.collect{gas: COLLECT_GAS}(p.tokenId, _fallback, take, 0) {
                    uint256 fb1 = _balanceOf(base, _fallback);
                    baseValue = Math.mulDiv(fb1 > fb0 ? fb1 - fb0 : 0, price, 1e18);
                } catch {
                    to = _fallback;
                }
            }
        }
        uint256 recovered = gotQuote + baseValue;
        if (recovered > owed) recovered = owed;
        p.owed = 0;
        p.status = Status.Unwound;
        pm.transferFrom(address(this), to, p.tokenId);
        emit PositionUnwound(positionId, recovered, owed - recovered);
    }

    function _handOver(uint256 positionId, Position storage p) private {
        LabRangePositions pm = LabRangePositions(p.positionManager);
        (, uint128 liq) = pm.positionInfo(p.tokenId);
        if (liq != 0) pm.decreaseLiquidity(p.tokenId, liq);
        uint256 owed = p.owed;
        uint256 got = _takeQuote(p, owed);
        uint256 recovered = got < owed ? got : owed;
        p.owed = 0;
        p.status = Status.HandedOver;
        pm.transferFrom(address(this), recovered == owed ? p.holder : _fallback, p.tokenId);
        emit PositionHandedOver(positionId, recovered, owed - recovered);
    }

    function _takeQuote(Position storage p, uint256 owed) private returns (uint256 got) {
        uint256 before = IERC20(_quote).balanceOf(address(this));
        LabRangePositions(p.positionManager).collect(p.tokenId, address(this), 0, owed);
        got = IERC20(_quote).balanceOf(address(this)) - before;
    }

    // ── internals: prices ──

    function _open(uint256 positionId) private view returns (Position storage p) {
        if (positionId == 0 || positionId > _positions.length) revert LabNotOpen(positionId);
        p = _positions[positionId - 1];
        if (p.status != Status.Open) revert LabNotOpen(positionId);
    }

    function _value(uint256 tokenId, uint256 price) private view returns (uint256) {
        (uint256 b, uint256 q) = LabRangePositions(positionManager).amountsAt(tokenId, price);
        return q + Math.mulDiv(b, price, 1e18);
    }

    function _unwindable(Position memory p, uint256 value) private view returns (bool) {
        if (p.owed == 0) return false;
        if (p.dueAt != 0 && block.timestamp >= p.dueAt) return true;
        return value * 10_000 < p.owed * p.unwindBps;
    }

    /// @dev A usable price per the draft: positive answer, fresh within `maxAge`, not from the future, taken while the
    ///      base trades (when it has a status source) and after that session began, and within (0, MAX_PRICE].
    function _usablePrice(address pool, address feed, address src, uint256 maxAge, bool checkStatus) private view returns (bool, uint256) {
        (bool ok, int256 answer, uint256 updatedAt, uint8 fd) = _readFeed(feed);
        if (!ok || answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) return (false, 0);
        if (checkStatus && src != address(0)) {
            (ITradingStatus.TradingStatus st, uint64 since) = _status(src);
            if (st != ITradingStatus.TradingStatus.Trading || updatedAt < since) return (false, 0);
        }
        uint8 bd = _decimals(LabRangePool(pool).token0());
        uint8 qd = _decimals(_quote);
        if (fd > 36 || bd > 36 || qd > 36) return (false, 0);
        uint256 maxAnswer = Math.mulDiv(MAX_PRICE, 10 ** (uint256(fd) + bd), 10 ** (18 + uint256(qd)));
        if (uint256(answer) > maxAnswer) return (false, 0);
        uint256 price = Math.mulDiv(uint256(answer), 10 ** (18 + uint256(qd)), 10 ** (uint256(fd) + bd));
        if (price == 0 || price > MAX_PRICE) return (false, 0);
        return (true, price);
    }

    /// @dev The feed answered within `window` with an answer the contract could price (status left aside).
    function _feedAnswered(address pool, address feed, uint256 window) private view returns (bool ok) {
        (ok,) = _usablePrice(pool, feed, address(0), window, false);
    }

    /// @dev Feed and status reads get a fixed gas allowance and revert without it: a read starved of gas must not pass
    ///      for a silent feed or an Unknown status, which could make a hand-over due early.
    function _readFeed(address feed) private view returns (bool ok, int256 answer, uint256 updatedAt, uint8 fd) {
        if (feed == address(0) || feed.code.length == 0) return (false, 0, 0, 0);
        (bool okD, bytes memory d) = LabCalls.staticCopy(feed, abi.encodeCall(IPriceFeed.decimals, ()), READ_GAS, 32);
        if (!okD || d.length != 32) return (false, 0, 0, 0);
        uint256 dec = uint256(bytes32(d));
        if (dec > 255) return (false, 0, 0, 0);
        (bool okR, bytes memory r) = LabCalls.staticCopy(feed, abi.encodeCall(IPriceFeed.latestRoundData, ()), READ_GAS, 160);
        if (!okR || r.length != 160) return (false, 0, 0, 0);
        assembly ("memory-safe") {
            answer := mload(add(r, 0x40))
            updatedAt := mload(add(r, 0x80))
        }
        return (true, answer, updatedAt, uint8(dec));
    }

    function _status(address src) private view returns (ITradingStatus.TradingStatus st, uint64 since) {
        if (src == address(0) || src.code.length == 0) return (ITradingStatus.TradingStatus.Unknown, 0);
        (bool ok, bytes memory r) = LabCalls.staticCopy(src, abi.encodeCall(ITradingStatus.tradingStatus, ()), READ_GAS, 64);
        if (!ok || r.length != 64) return (ITradingStatus.TradingStatus.Unknown, 0);
        uint256 s;
        uint256 t;
        assembly ("memory-safe") {
            s := mload(add(r, 0x20))
            t := mload(add(r, 0x40))
        }
        if (s > uint256(type(ITradingStatus.TradingStatus).max) || t > type(uint64).max) return (ITradingStatus.TradingStatus.Unknown, 0);
        return (ITradingStatus.TradingStatus(s), uint64(t));
    }

    function _decimals(address token) private view returns (uint8) {
        uint256 d = LabCalls.readUintAll(token, abi.encodeCall(IERC20Metadata.decimals, ()));
        return d > 255 ? 255 : uint8(d);
    }

    function _balanceOf(address token, address who) private view returns (uint256) {
        return LabCalls.readUintAll(token, abi.encodeCall(IERC20.balanceOf, (who)));
    }
}
