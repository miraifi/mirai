// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {TickMath} from "./lib/TickMath.sol";
import {IFeeEscrow, ILaunchFactory, IPoolHook, IPriceRef} from "./MiraiFeeSplitter.sol";
import {IHookOracle, IExtsload} from "./MiraiPoolPrice.sol";
import {IUniversalRouter, V4PoolKey} from "./MiraiSeatFunder.sol";

/// @title MiraiAutoSplit
/// @notice Receives the token's creator fees and splits every claim on fixed rules, with nobody pressing Send:
///           20% the staking side (the seat funder, as in MiraiFeeSplitter after its milestone)
///           10% the stock funder (USDG for the stock vault)
///           10% buys the token and burns it
///           10% the wallet that pays for GPUs
///           50% the team
///         Anyone may claim and split. The shares and the five addresses are fixed at deployment; nothing can
///         redirect them. The owner can only announce, cancel and, `EXIT_DELAY` (30 days) after announcing, carry
///         out a move of the creator fee role to another address.
///
///         The buy is made to be safe when anyone runs it, at any time:
///         - its size per call is at most `maxBuyEth`, and at most what moves the pool's price by `maxImpactBps`
///           at the pool's live depth, so a thin pool gets a smaller buy;
///         - at most one buy per `buyGap`, so a backlog is never bought in one large swap: it drips;
///         - it is held when the pool's live price is more than `maxAboveShortBps` above the 30-minute mean
///           (`priceRef`), or more than `maxAboveLongBps` above the hook's mean over `longWindow` (24 hours),
///           so a pump, even one held up for 30 minutes, gets no buy;
///         - it must get at least the live-price quote less the pool's own buy fee and `maxSlippageBps`.
///         When it cannot be made within these bounds, its ETH stays here as `heldForBurn` for a later call and the
///         rest of the split still goes out. A recipient that refuses ETH never blocks the others: its part waits in
///         `owed` until `retry` delivers it, to that same address only.
contract MiraiAutoSplit is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant STAKING_BPS = 2_000;
    uint256 public constant STOCK_BPS = 1_000;
    uint256 public constant BURN_BPS = 1_000;
    uint256 public constant GPU_BPS = 1_000;
    /// @notice The team's share is the rest, rounding dust included.
    uint256 public constant TEAM_BPS = 5_000;
    uint256 public constant EXIT_DELAY = 30 days;
    /// @notice Gas given to a recipient when its part is pushed with the split; `retry` gives it all.
    uint256 public constant PUSH_GAS = 100_000;
    /// @notice Gas a call must still have before it tries the buy, so a caller cannot make the buy fail by
    ///         sending too little gas.
    uint256 public constant BUY_GAS = 700_000;
    address public constant BURN = 0x000000000000000000000000000000000000dEaD;

    bytes internal constant COMMANDS = hex"10"; // V4_SWAP
    bytes internal constant ACTIONS = hex"060c0f"; // SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL
    uint256 internal constant Q96 = 1 << 96;

    /// @notice Why a buy was not made. `None` means it can be made now.
    enum Hold {
        None,
        Nothing, // no ETH held for the buy
        Wait, // the last buy was less than `buyGap` ago
        NoPool, // the pool's price or depth could not be read, or the buy would be dust
        NoPrice, // no 30-minute reference (a swap in this very second, or the reference failed)
        NoDayPrice, // the hook's long mean is not available (no swap inside the window, or too little history)
        AboveShort, // the live price is too far above the 30-minute mean
        AboveLong, // the live price is too far above the long (24-hour) mean
        LowGas, // the call came with too little gas for the buy
        SwapFailed // the swap reverted or paid less than the floor
    }

    struct Config {
        address token;
        address factory;
        address escrow;
        /// @dev the pool's hook: launch record, price oracle, and the pool key's hooks
        address hook;
        bytes32 poolId;
        /// @dev Uniswap v4 PoolManager, read for the pool's live price and in-range depth
        address poolManager;
        address router;
        uint24 poolFee;
        int24 tickSpacing;
        /// @dev MiraiPoolPrice: the 30-minute reference
        address priceRef;
        address payable staking;
        address payable stock;
        address payable gpu;
        address payable team;
        uint256 maxBuyEth;
        uint256 buyGap;
        uint32 longWindow;
        uint16 buyFeeBps;
        uint16 maxSlippageBps;
        uint16 maxImpactBps;
        uint16 maxAboveShortBps;
        uint16 maxAboveLongBps;
    }

    IERC20 public immutable token;
    ILaunchFactory public immutable factory;
    IFeeEscrow public immutable escrow;
    address public immutable hook;
    bytes32 public immutable poolId;
    IExtsload public immutable poolManager;
    IUniversalRouter public immutable router;
    uint24 public immutable poolFee;
    int24 public immutable tickSpacing;
    IPriceRef public immutable priceRef;
    address payable public immutable staking;
    address payable public immutable stock;
    address payable public immutable gpu;
    address payable public immutable team;
    uint256 public immutable maxBuyEth;
    uint256 public immutable buyGap;
    uint32 public immutable longWindow;
    uint256 public immutable buyFeeBps;
    uint256 public immutable maxSlippageBps;
    uint256 public immutable maxImpactBps;
    uint256 public immutable maxAboveShortBps;
    uint256 public immutable maxAboveLongBps;

    /// @notice ETH set aside for buying and burning the token, not yet spent.
    uint256 public heldForBurn;
    /// @notice Parts a recipient refused, waiting for `retry`.
    mapping(address => uint256) public owed;
    uint256 public totalOwed;
    uint256 public lastBuyAt;

    uint256 public totalSplit;
    uint256 public totalBurnEth;
    uint256 public totalBurned;

    address public exitTo;
    uint256 public exitReadyAt;

    event Received(address indexed from, uint256 amount);
    event Claimed(uint256 amount);
    event Split(uint256 amount, uint256 toStaking, uint256 toStock, uint256 toBurn, uint256 toGpu, uint256 toTeam);
    event Burned(uint256 ethIn, uint256 tokens, uint256 stillHeld);
    event BurnHeld(Hold reason, uint256 held);
    event PushHeld(address indexed to, uint256 amount);
    event Retried(address indexed to, uint256 amount);
    event ExitAnnounced(address indexed to, uint256 readyAt);
    event ExitCancelled(address indexed to);
    event ExitDone(address indexed to);
    event TokenSwept(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error BadParams();
    error SendFailed(address to);
    error NothingOwed();
    error OnlySelf();
    error Slippage(uint256 got, uint256 minOut);
    error NoExit();
    error ExitNotReady();

    constructor(Config memory c, address owner_) Ownable(owner_) {
        if (
            c.token == address(0) || c.factory == address(0) || c.escrow == address(0) || c.hook == address(0)
                || c.poolManager == address(0) || c.router == address(0) || c.priceRef == address(0)
                || c.staking == address(0) || c.stock == address(0) || c.gpu == address(0) || c.team == address(0)
        ) revert ZeroAddress();
        if (
            c.maxBuyEth == 0 || c.maxBuyEth > type(uint128).max || c.buyGap < 1 minutes || c.longWindow < 4 hours
                || c.buyFeeBps > 2_000 || c.maxSlippageBps > 1_000 || c.maxImpactBps == 0 || c.maxImpactBps > 1_000
                || c.maxAboveShortBps == 0 || c.maxAboveShortBps > 2_000 || c.maxAboveLongBps == 0
                || c.maxAboveLongBps > 5_000
        ) revert BadParams();
        token = IERC20(c.token);
        factory = ILaunchFactory(c.factory);
        escrow = IFeeEscrow(c.escrow);
        hook = c.hook;
        poolId = c.poolId;
        poolManager = IExtsload(c.poolManager);
        router = IUniversalRouter(c.router);
        poolFee = c.poolFee;
        tickSpacing = c.tickSpacing;
        priceRef = IPriceRef(c.priceRef);
        staking = c.staking;
        stock = c.stock;
        gpu = c.gpu;
        team = c.team;
        maxBuyEth = c.maxBuyEth;
        buyGap = c.buyGap;
        longWindow = c.longWindow;
        buyFeeBps = c.buyFeeBps;
        maxSlippageBps = c.maxSlippageBps;
        maxImpactBps = c.maxImpactBps;
        maxAboveShortBps = c.maxAboveShortBps;
        maxAboveLongBps = c.maxAboveLongBps;
    }

    /// @notice Fees are ETH: claimed from the escrow, or sent here by anyone. All of it is split.
    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- views

    /// @notice Fees credited to this contract in the launchpad's ledger, not yet claimed.
    function claimable() external view returns (uint256) {
        return escrow.balanceOf(address(this));
    }

    /// @notice Whether this contract holds the token's creator fee role.
    function isRecipient() external view returns (bool) {
        return IPoolHook(hook).launches(poolId).creator == address(this);
    }

    /// @notice ETH here that the next split will share out.
    function unsplit() public view returns (uint256) {
        return address(this).balance - heldForBurn - totalOwed;
    }

    /// @notice The pool's live sqrt price (Q64.96, token per ETH) and in-range liquidity, from the PoolManager.
    function poolState() public view returns (uint160 sqrtPriceX96, uint128 liquidity) {
        // PoolManager keeps pools in the mapping at slot 6: slot0 (sqrtPriceX96 in its low 160 bits), two fee
        // growth words, then liquidity (uint128)
        bytes32 slot = keccak256(abi.encode(poolId, uint256(6)));
        sqrtPriceX96 = uint160(uint256(poolManager.extsload(slot)));
        liquidity = uint128(uint256(poolManager.extsload(bytes32(uint256(slot) + 3))));
    }

    /// @notice The most ETH one buy may spend at the pool's live depth: what moves its price by `maxImpactBps`.
    function depthCap() public view returns (uint256) {
        (uint160 s, uint128 l) = poolState();
        return _depthCap(s, l);
    }

    /// @notice The hook's mean price over `longWindow`, or over half or a quarter of it when the hook's history
    ///         is shorter. 0 when none of the three is available.
    function dayPrice() public view returns (uint256 sqrtPriceX96, uint32 window) {
        window = longWindow;
        for (uint256 i; i < 3; ++i) {
            try IHookOracle(hook).consult(poolId, window) returns (int24 meanTick, bool ready, uint32) {
                if (ready) return (TickMath.getSqrtPriceAtTick(meanTick), window);
            } catch {}
            window /= 2;
        }
        return (0, 0);
    }

    /// @notice The buy the next call would make: its size and floor, or why it would hold.
    function nextBuy() public view returns (uint256 ethIn, uint256 minOut, Hold reason) {
        uint256 held = heldForBurn;
        if (held == 0) return (0, 0, Hold.Nothing);
        if (block.timestamp < lastBuyAt + buyGap) return (0, 0, Hold.Wait);
        (uint160 spot, uint128 liq) = poolState();
        if (spot == 0 || liq == 0) return (0, 0, Hold.NoPool);
        ethIn = Math.min(held, Math.min(maxBuyEth, _depthCap(spot, liq)));
        uint256 q = _quote(ethIn, spot);
        minOut = Math.mulDiv(q, (BPS - buyFeeBps) * (BPS - maxSlippageBps), BPS * BPS);
        if (minOut == 0) return (0, 0, Hold.NoPool);
        (uint256 sShort, uint8 source) = priceRef.referencePrice();
        if (source == 0 || sShort == 0) return (0, 0, Hold.NoPrice);
        (uint256 sLong,) = dayPrice();
        if (sLong == 0) return (0, 0, Hold.NoDayPrice);
        // fewer tokens per ETH than the mean gives means the token is priced above it
        if (q * BPS < _quote(ethIn, sShort) * (BPS - maxAboveShortBps)) return (0, 0, Hold.AboveShort);
        if (q * BPS < _quote(ethIn, sLong) * (BPS - maxAboveLongBps)) return (0, 0, Hold.AboveLong);
        return (ethIn, minOut, Hold.None);
    }

    // ---------------------------------------------------------------- split

    /// @notice Claim this contract's creator fees from the escrow, split everything here, and make the buy if it
    ///         can be made now.
    function claimAndSplit() external nonReentrant returns (uint256 claimed, uint256 amount, uint256 burned) {
        if (escrow.balanceOf(address(this)) != 0) {
            claimed = escrow.claim();
            emit Claimed(claimed);
        }
        amount = _split();
        burned = _burn();
    }

    /// @notice Split the ETH already here, and make the buy if it can be made now.
    function split() external nonReentrant returns (uint256 amount, uint256 burned) {
        amount = _split();
        burned = _burn();
    }

    /// @notice Make the buy from the held ETH if it can be made now. Returns the tokens burned (0 when held).
    function burn() external nonReentrant returns (uint256 burned) {
        return _burn();
    }

    /// @notice Deliver a part `to` refused earlier, with all the gas this call has. Only to that address.
    function retry(address payable to) external nonReentrant returns (uint256 amount) {
        amount = owed[to];
        if (amount == 0) revert NothingOwed();
        owed[to] = 0;
        totalOwed -= amount;
        bool ok;
        assembly ("memory-safe") {
            ok := call(gas(), to, amount, 0, 0, 0, 0)
        }
        if (!ok) revert SendFailed(to);
        emit Retried(to, amount);
    }

    /// @notice Any ERC20 that lands here: the token itself is burned, anything else goes to the team.
    function sweepToken(address erc20) external nonReentrant {
        uint256 bal = IERC20(erc20).balanceOf(address(this));
        if (bal == 0) return;
        address to = erc20 == address(token) ? BURN : team;
        IERC20(erc20).safeTransfer(to, bal);
        emit TokenSwept(erc20, to, bal);
    }

    /// @notice The swap and burn, called by this contract only, so a failure undoes it whole and is caught.
    function swapForBurn(uint256 ethIn, uint256 minOut) external returns (uint256 burned) {
        if (msg.sender != address(this)) revert OnlySelf();
        uint256 before = token.balanceOf(address(this));
        bytes[] memory params = new bytes[](3);
        // This chain's router reads one extra word (minHopPriceX36) after amountOutMinimum; 0 = unused.
        params[0] = abi.encode(
            V4PoolKey(address(0), address(token), poolFee, tickSpacing, hook),
            true,
            // forge-lint: disable-next-line(unsafe-typecast)
            uint128(ethIn),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint128(minOut),
            uint256(0),
            bytes("")
        );
        params[1] = abi.encode(address(0), ethIn);
        params[2] = abi.encode(address(token), minOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(ACTIONS, params);
        router.execute{value: ethIn}(COMMANDS, inputs, block.timestamp);
        burned = token.balanceOf(address(this));
        if (burned - before < minOut) revert Slippage(burned - before, minOut);
        token.safeTransfer(BURN, burned);
    }

    function _split() internal returns (uint256 amount) {
        amount = unsplit();
        if (amount == 0) return 0;
        uint256 toStaking = (amount * STAKING_BPS) / BPS;
        uint256 toStock = (amount * STOCK_BPS) / BPS;
        uint256 toBurn = (amount * BURN_BPS) / BPS;
        uint256 toGpu = (amount * GPU_BPS) / BPS;
        uint256 toTeam = amount - toStaking - toStock - toBurn - toGpu;
        heldForBurn += toBurn;
        totalSplit += amount;
        emit Split(amount, toStaking, toStock, toBurn, toGpu, toTeam);
        _push(staking, toStaking);
        _push(stock, toStock);
        _push(gpu, toGpu);
        _push(team, toTeam);
    }

    function _burn() internal returns (uint256 burned) {
        uint256 held = heldForBurn;
        if (held == 0 || block.timestamp < lastBuyAt + buyGap) return 0;
        uint256 ethIn;
        uint256 minOut;
        Hold reason;
        // a price source that reverts holds the buy; it never stops the split
        try this.nextBuy() returns (uint256 e, uint256 m, Hold r) {
            (ethIn, minOut, reason) = (e, m, r);
        } catch {
            reason = Hold.NoPrice;
        }
        if (reason == Hold.None && gasleft() < BUY_GAS) reason = Hold.LowGas;
        if (reason != Hold.None) {
            emit BurnHeld(reason, held);
            return 0;
        }
        uint256 before = address(this).balance;
        try this.swapForBurn(ethIn, minOut) returns (uint256 b) {
            burned = b;
        } catch {
            emit BurnHeld(Hold.SwapFailed, held);
            return 0;
        }
        uint256 left = address(this).balance;
        uint256 spent = before > left ? before - left : 0;
        heldForBurn = held - spent;
        lastBuyAt = block.timestamp;
        totalBurnEth += spent;
        totalBurned += burned;
        emit Burned(spent, burned, held - spent);
    }

    /// @dev A recipient that reverts, or needs more than `PUSH_GAS`, keeps its part in `owed`; the others are paid.
    function _push(address payable to, uint256 amount) internal {
        if (amount == 0) return;
        bool ok;
        assembly ("memory-safe") {
            ok := call(PUSH_GAS, to, amount, 0, 0, 0, 0)
        }
        if (!ok) {
            owed[to] += amount;
            totalOwed += amount;
            emit PushHeld(to, amount);
        }
    }

    /// @dev ETH in that takes the price down by `maxImpactBps`: 1/sqrtP rises by ethIn/L, so the price falls by
    ///      about 2·ethIn·sqrtP/(L·Q96). Before the pool's fee, so the real move is smaller.
    function _depthCap(uint160 sqrtPriceX96, uint128 liquidity) internal view returns (uint256) {
        if (sqrtPriceX96 == 0) return 0;
        return Math.mulDiv(Math.mulDiv(liquidity, Q96, sqrtPriceX96), maxImpactBps, 2 * BPS);
    }

    /// @dev Tokens for `ethIn` at a sqrt price (token per ETH, Q64.96), before fees.
    function _quote(uint256 ethIn, uint256 sqrtPriceX96) internal pure returns (uint256) {
        return Math.mulDiv(Math.mulDiv(ethIn, sqrtPriceX96, Q96), sqrtPriceX96, Q96);
    }

    // ---------------------------------------------------------------- the way out

    /// @notice Announce a move of the creator fee role to `to`, possible `EXIT_DELAY` from now.
    function announceExit(address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        exitTo = to;
        exitReadyAt = block.timestamp + EXIT_DELAY;
        emit ExitAnnounced(to, exitReadyAt);
    }

    /// @notice Drop an announced move.
    function cancelExit() external onlyOwner {
        address to = exitTo;
        if (to == address(0)) revert NoExit();
        exitTo = address(0);
        exitReadyAt = 0;
        emit ExitCancelled(to);
    }

    /// @notice Move the creator fee role once the announced wait is over. Fees already credited here, ETH held
    ///         for the buy and parts owed stay here and keep going out by the same rules.
    function executeExit() external onlyOwner nonReentrant {
        address to = exitTo;
        if (to == address(0)) revert NoExit();
        if (block.timestamp < exitReadyAt) revert ExitNotReady();
        exitTo = address(0);
        exitReadyAt = 0;
        factory.transferCreatorFeeRecipient(address(token), to);
        emit ExitDone(to);
    }
}
