// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IMiraiSwapRouter} from "../v2/gov/interfaces/IGovDeps.sol";
import {IUniversalRouter, V4PoolKey} from "../buyback/MiraiSeatFunder.sol";

interface IPermit2Allow {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @title MiraiBuyRouter
/// @notice Buys $MIRAI with USDG in one swap through ETH: the ETH/USDG pool, then the token's own Uniswap v4 pool. It
///         takes the USDG from whoever calls and sends the tokens where the caller says, so it needs no owner and no
///         list of who may use it. The caller sets the floor; it keeps nothing between calls. The mirror image of the
///         live SeatSeller.
contract MiraiBuyRouter is IMiraiSwapRouter {
    using SafeERC20 for IERC20;

    /// @dev Universal Router command V4_SWAP, then SWAP_EXACT_IN_SINGLE twice, SETTLE_ALL, TAKE_ALL.
    bytes internal constant COMMANDS = hex"10";
    bytes internal constant ACTIONS = hex"06060c0f";

    IERC20 public immutable token;
    IERC20 public immutable usdg;
    IUniversalRouter public immutable router;
    IPermit2Allow public immutable permit2;
    uint24 public immutable tokenPoolFee;
    int24 public immutable tokenPoolSpacing;
    address public immutable tokenPoolHooks;
    uint24 public immutable usdgPoolFee;
    int24 public immutable usdgPoolSpacing;

    event Swapped(address indexed payer, address indexed to, uint256 usdgIn, uint256 tokensOut);

    error ZeroAddress();
    error WrongPair();
    error BadAmount();
    error Slippage(uint256 got, uint256 minOut);

    struct Config {
        address token;
        address usdg;
        address router;
        address permit2;
        uint24 tokenPoolFee;
        int24 tokenPoolSpacing;
        address tokenPoolHooks;
        uint24 usdgPoolFee;
        int24 usdgPoolSpacing;
    }

    constructor(Config memory c) {
        if (c.token == address(0) || c.usdg == address(0) || c.router == address(0) || c.permit2 == address(0)) {
            revert ZeroAddress();
        }
        token = IERC20(c.token);
        usdg = IERC20(c.usdg);
        router = IUniversalRouter(c.router);
        permit2 = IPermit2Allow(c.permit2);
        tokenPoolFee = c.tokenPoolFee;
        tokenPoolSpacing = c.tokenPoolSpacing;
        tokenPoolHooks = c.tokenPoolHooks;
        usdgPoolFee = c.usdgPoolFee;
        usdgPoolSpacing = c.usdgPoolSpacing;
        IERC20(c.usdg).forceApprove(c.permit2, type(uint256).max);
    }

    /// @inheritdoc IMiraiSwapRouter
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address to)
        external
        returns (uint256 amountOut)
    {
        if (tokenIn != address(usdg) || tokenOut != address(token)) revert WrongPair();
        if (to == address(0)) revert ZeroAddress();
        if (amountIn == 0 || amountIn > type(uint128).max || minOut == 0 || minOut > type(uint128).max) {
            revert BadAmount();
        }
        usdg.safeTransferFrom(msg.sender, address(this), amountIn);
        // forge-lint: disable-next-line(unsafe-typecast)
        permit2.approve(address(usdg), address(router), uint160(amountIn), uint48(block.timestamp));

        uint256 before = token.balanceOf(address(this));
        bytes[] memory params = new bytes[](4);
        // USDG -> ETH. This chain's router reads one extra word (minHopPriceX36) after the minimum; 0 = unused.
        // forge-lint: disable-next-line(unsafe-typecast)
        params[0] = _swap(address(usdg), usdgPoolFee, usdgPoolSpacing, address(0), false, uint128(amountIn), 0);
        // all of that ETH -> token (an amount of 0 means the whole open credit)
        // forge-lint: disable-next-line(unsafe-typecast)
        params[1] = _swap(address(token), tokenPoolFee, tokenPoolSpacing, tokenPoolHooks, true, 0, uint128(minOut));
        params[2] = abi.encode(address(usdg), amountIn);
        params[3] = abi.encode(address(token), minOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(ACTIONS, params);
        router.execute(COMMANDS, inputs, block.timestamp);

        amountOut = token.balanceOf(address(this)) - before;
        if (amountOut < minOut) revert Slippage(amountOut, minOut);
        token.safeTransfer(to, amountOut);
        emit Swapped(msg.sender, to, amountIn, amountOut);
    }

    function _swap(address other, uint24 fee, int24 spacing, address hooks, bool ethIn, uint128 amountIn, uint128 minOut)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encode(
            V4PoolKey(address(0), other, fee, spacing, hooks), ethIn, amountIn, minOut, uint256(0), bytes("")
        );
    }
}
