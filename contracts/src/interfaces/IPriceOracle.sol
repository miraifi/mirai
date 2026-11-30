// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Platform token price oracle
interface IPriceOracle {
    /// @return price USDG base units (6 decimals) per one whole token (10**decimals units)
    /// @return updatedAt when the price was last updated
    /// @return volatile_ true when the token's recent moves were volatile
    function getPrice(address token) external view returns (uint256 price, uint256 updatedAt, bool volatile_);
}
