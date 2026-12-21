// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {ISeatSeller} from "../interfaces/ISeatSeller.sol";
import {IUniversalRouter, V4PoolKey} from "../buyback/MiraiSeatFunder.sol";

interface IPermit2Approve {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

/// @title SeatSeller
/// @notice Sells $MIRAI for USDG in one swap through ETH: the token's own Uniswap v4 pool, then the ETH/USDG
///         pool. It takes the tokens from whoever calls and pays the USDG to the same address, so it needs no
///         owner and no list of who may use it. The caller sets the floor; it keeps nothing between calls.
contract SeatSeller is ISeatSeller {
    using SafeERC20 for IERC20;

    /// @dev Universal Router command V4_SWAP, then SWAP_EXACT_IN_SINGLE twice, SETTLE_ALL, TAKE_ALL.
    bytes internal constant COMMANDS = hex"10";
    bytes internal constant ACTIONS = hex"06060c0f";

    IERC20 public immutable token;
    IERC20 public immutable usdg;
    IUniversalRouter public immutable router;
    IPermit2Approve public immutable permit2;
    uint24 public immutable tokenPoolFee;
    int24 public immutable tokenPoolSpacing;
    address public immutable tokenPoolHooks;
    uint24 public immutable usdgPoolFee;
    int24 public immutable usdgPoolSpacing;

    event Sold(address indexed seller, uint256 amountIn, uint256 usdgOut);

    error ZeroAddress();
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
        permit2 = IPermit2Approve(c.permit2);
        tokenPoolFee = c.tokenPoolFee;
        tokenPoolSpacing = c.tokenPoolSpacing;
        tokenPoolHooks = c.tokenPoolHooks;
        usdgPoolFee = c.usdgPoolFee;
        usdgPoolSpacing = c.usdgPoolSpacing;
        IERC20(c.token).forceApprove(c.permit2, type(uint256).max);
    }

    /// @inheritdoc ISeatSeller
    function sell(uint256 amountIn, uint256 minUsdgOut) external returns (uint256 usdgOut) {
        if (amountIn == 0 || amountIn > type(uint128).max || minUsdgOut == 0 || minUsdgOut > type(uint128).max) {
            revert BadAmount();
        }
        token.safeTransferFrom(msg.sender, address(this), amountIn);
        // forge-lint: disable-next-line(unsafe-typecast)
        permit2.approve(address(token), address(router), uint160(amountIn), uint48(block.timestamp));

        uint256 before = usdg.balanceOf(address(this));
        bytes[] memory params = new bytes[](4);
        // token -> ETH. This chain's router reads one extra word (minHopPriceX36) after the minimum; 0 = unused.
        // forge-lint: disable-next-line(unsafe-typecast)
        params[0] = _swap(address(token), tokenPoolFee, tokenPoolSpacing, tokenPoolHooks, false, uint128(amountIn), 0);
        // all of that ETH -> USDG (an amount of 0 means the whole open credit)
        // forge-lint: disable-next-line(unsafe-typecast)
        params[1] = _swap(address(usdg), usdgPoolFee, usdgPoolSpacing, address(0), true, 0, uint128(minUsdgOut));
        params[2] = abi.encode(address(token), amountIn);
        params[3] = abi.encode(address(usdg), minUsdgOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(ACTIONS, params);
        router.execute(COMMANDS, inputs, block.timestamp);

        usdgOut = usdg.balanceOf(address(this)) - before;
        if (usdgOut < minUsdgOut) revert Slippage(usdgOut, minUsdgOut);
        usdg.safeTransfer(msg.sender, usdgOut);
        emit Sold(msg.sender, amountIn, usdgOut);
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
