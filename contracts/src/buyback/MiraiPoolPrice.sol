// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {TickMath} from "./lib/TickMath.sol";

/// @notice The on-chain mean-tick oracle the pool's hook keeps over its own swaps.
interface IHookOracle {
    function consult(bytes32 poolId, uint32 window)
        external
        view
        returns (int24 arithmeticMeanTick, bool ready, uint32 coveredSeconds);
}

/// @notice Uniswap v4 PoolManager raw storage reads.
interface IExtsload {
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// @title MiraiPoolPrice
/// @notice A read-only reference price for the token's Uniswap v4 pool (token per ETH, as a Q64.96 sqrt
///         price) that one swap cannot move.
///         It is the hook's own time-weighted mean over `twapWindow`. The hook writes an observation on
///         every swap and only answers while one falls inside the window; when none does, nobody has
///         traded the pool for that long, so the pool's current price is the standing one and is used
///         instead, and never when a swap has already happened in the same second.
contract MiraiPoolPrice {
    address public immutable hook;
    IExtsload public immutable poolManager;
    bytes32 public immutable poolId;
    uint32 public immutable twapWindow;

    error ZeroAddress();
    error BadWindow();

    constructor(address hook_, address poolManager_, bytes32 poolId_, uint32 twapWindow_) {
        if (hook_ == address(0) || poolManager_ == address(0)) revert ZeroAddress();
        if (twapWindow_ < 60) revert BadWindow();
        hook = hook_;
        poolManager = IExtsload(poolManager_);
        poolId = poolId_;
        twapWindow = twapWindow_;
    }

    /// @notice The pool's current sqrt price (Q64.96), read from the PoolManager's storage.
    function spotSqrtPriceX96() public view returns (uint160) {
        // PoolManager keeps pools in the mapping at slot 6; slot0 packs sqrtPriceX96 in its low 160 bits
        bytes32 slot = keccak256(abi.encode(poolId, uint256(6)));
        return uint160(uint256(poolManager.extsload(slot)));
    }

    /// @notice The reference price, as a sqrt price (Q64.96, token per ETH).
    /// @return sqrtPriceX96 the reference (0 when there is none)
    /// @return source 1 = time-weighted mean, 2 = standing price after a quiet window, 0 = none
    function referencePrice() external view returns (uint256 sqrtPriceX96, uint8 source) {
        (int24 meanTick, bool ready,) = IHookOracle(hook).consult(poolId, twapWindow);
        if (ready) return (TickMath.getSqrtPriceAtTick(meanTick), 1);
        // not ready: no swap inside the window. A swap in this very second would make a 1-second
        // consult ready; only when it is not is the pool's price untouched and safe to use.
        (, bool tradedNow,) = IHookOracle(hook).consult(poolId, 1);
        if (tradedNow) return (0, 0);
        uint160 spot = spotSqrtPriceX96();
        if (spot == 0) return (0, 0);
        return (spot, 2);
    }
}
