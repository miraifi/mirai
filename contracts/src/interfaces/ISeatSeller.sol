// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ISeatSeller
/// @notice Sells the caller's stake tokens for USDG and hands the USDG back to the caller.
interface ISeatSeller {
    /// @param amountIn tokens pulled from the caller (it approves first)
    /// @param minUsdgOut the sale reverts under this
    function sell(uint256 amountIn, uint256 minUsdgOut) external returns (uint256 usdgOut);
}
