// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IUniversalRouter, V4PoolKey} from "./MiraiSeatFunder.sol";

/// @notice The live creator-fee splitter: the count of every fee it has split, in ETH.
interface ISplitTotals {
    function totalSplit() external view returns (uint256);
}

/// @notice The token's reference price, live: token per ETH as a Q64.96 sqrt price, and where it came from (0 = none).
interface ITokenPerEth {
    function referencePrice() external view returns (uint256 sqrtPriceX96, uint8 source);
}

/// @title MiraiDailySplit
/// @notice The team's part of the $MIRAI creator fee, shared out once a day in one transaction. The fee splitter pays
///         20% of every fee to the staking vault by itself and the rest to the team's wallet. Out of that rest, 30% of
///         the whole fee is due here: 10% goes to the stock vault's funder, 10% buys $MIRAI and burns it, 10% goes to
///         the wallet that pays for GPUs. The team keeps the other 50%.
///
///         What is due is worked out from the splitter's own counter, so anyone can read in `owed` whether the team
///         has paid. The three parts are equal and fixed: nobody can change them, and nothing stays in this contract.
///         It cannot take the ETH out of the team's wallet: the team sends it, and `owed` shows it when it has not.
contract MiraiDailySplit is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant Q96 = 2 ** 96;
    /// @notice The part of every creator fee that is due here: 10% stock lines, 10% buy and burn, 10% GPUs.
    uint256 public constant DUE_BPS = 3_000;
    /// @notice A buy must bring at least this part of what the reference price gives. The pool itself takes 3%.
    uint256 public constant FLOOR_BPS = 9_000;
    /// @notice Where the bought tokens go. Nobody holds the key to it.
    address public constant BURN = 0x000000000000000000000000000000000000dEaD;

    /// @dev Universal Router command V4_SWAP, then the v4 actions SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL.
    bytes internal constant COMMANDS = hex"10";
    bytes internal constant ACTIONS = hex"060c0f";

    IERC20 public immutable token;
    IUniversalRouter public immutable router;
    ISplitTotals public immutable splitter;
    ITokenPerEth public immutable priceRef;
    address payable public immutable stockFunder;
    address payable public immutable gpuWallet;
    /// @notice The splitter's counter when this began. Fees split before that are not counted.
    uint256 public immutable startTotal;
    uint24 public immutable poolFee;
    int24 public immutable tickSpacing;
    address public immutable poolHooks;

    uint256 public runs;
    uint256 public lastRunAt;
    uint256 public totalPaid;
    uint256 public totalToStock;
    uint256 public totalToGpu;
    uint256 public totalEthBurned;
    uint256 public totalTokensBurned;

    /// @notice One day's split. `stillOwed` is what is due after it.
    event Shared(
        address indexed from,
        uint256 amount,
        uint256 toStock,
        uint256 toGpu,
        uint256 toBuy,
        uint256 tokensBurned,
        uint256 stillOwed
    );

    error ZeroAddress();
    error BadStart();
    error TooSmall();
    error NothingOwed();
    error NoReference();
    error Slippage(uint256 got, uint256 minOut);
    error SendFailed(address to);

    struct Config {
        address token;
        address router;
        address splitter;
        address priceRef;
        address payable stockFunder;
        address payable gpuWallet;
        uint256 startTotal;
        uint24 poolFee;
        int24 tickSpacing;
        address poolHooks;
    }

    constructor(Config memory c) {
        if (
            c.token == address(0) || c.router == address(0) || c.splitter == address(0) || c.priceRef == address(0)
                || c.stockFunder == address(0) || c.gpuWallet == address(0)
        ) revert ZeroAddress();
        if (c.startTotal > ISplitTotals(c.splitter).totalSplit()) revert BadStart();
        token = IERC20(c.token);
        router = IUniversalRouter(c.router);
        splitter = ISplitTotals(c.splitter);
        priceRef = ITokenPerEth(c.priceRef);
        stockFunder = c.stockFunder;
        gpuWallet = c.gpuWallet;
        startTotal = c.startTotal;
        poolFee = c.poolFee;
        tickSpacing = c.tickSpacing;
        poolHooks = c.poolHooks;
    }

    /// @notice What the team still has to send: 30% of every fee split since the start, less what was sent.
    function owed() public view returns (uint256) {
        uint256 due = (splitter.totalSplit() - startTotal) * DUE_BPS / BPS;
        return due > totalPaid ? due - totalPaid : 0;
    }

    /// @notice The fewest tokens a buy of `ethIn` may bring, from the token's reference price.
    function floorFor(uint256 ethIn) public view returns (uint256) {
        (uint256 s, uint8 source) = priceRef.referencePrice();
        if (source == 0 || s == 0) revert NoReference();
        // token per ETH = (s / 2^96)^2; both have 18 decimals
        return Math.mulDiv(Math.mulDiv(ethIn, s, Q96), s, Q96) * FLOOR_BPS / BPS;
    }

    /// @notice Send what is due and have it shared out at once. Anyone may pay. What is sent above the amount owed goes
    ///         straight back to the sender.
    /// @param minTokens The fewest tokens the buy may bring. The floor from the reference price holds as well.
    function share(uint256 minTokens) external payable nonReentrant returns (uint256 burned) {
        uint256 due = owed();
        if (due == 0) revert NothingOwed();
        uint256 paid = Math.min(msg.value, due);
        uint256 part = paid / 3;
        if (part == 0) revert TooSmall();
        uint256 toBuy = paid - part - part;

        runs += 1;
        lastRunAt = block.timestamp;
        totalPaid += paid;
        totalToStock += part;
        totalToGpu += part;
        totalEthBurned += toBuy;

        burned = _buyAndBurn(toBuy, Math.max(minTokens, floorFor(toBuy)));
        totalTokensBurned += burned;
        _send(stockFunder, part);
        _send(gpuWallet, part);
        if (msg.value > paid) _send(payable(msg.sender), msg.value - paid);
        emit Shared(msg.sender, paid, part, part, toBuy, burned, due - paid);
    }

    function _buyAndBurn(uint256 ethIn, uint256 minOut) internal returns (uint256 got) {
        if (ethIn > type(uint128).max || minOut == 0 || minOut > type(uint128).max) revert Slippage(0, minOut);
        uint256 before = token.balanceOf(address(this));
        bytes[] memory params = new bytes[](3);
        // This chain's router reads one extra word (minHopPriceX36) after amountOutMinimum; 0 = unused.
        params[0] = abi.encode(
            V4PoolKey(address(0), address(token), poolFee, tickSpacing, poolHooks),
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
        got = token.balanceOf(address(this)) - before;
        if (got < minOut) revert Slippage(got, minOut);
        token.safeTransfer(BURN, token.balanceOf(address(this)));
    }

    function _send(address payable to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed(to);
    }
}
