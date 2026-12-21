// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ISeatMarket
/// @notice What a seat vault asks about its stake token before it lends against it.
/// @dev Prices are USDG base units per whole token, times 1e12, so a token worth $0.0000197 still has
///      eight digits. Every price here is rounded down.
interface ISeatMarket {
    /// @notice The price a stake counts at right now, and whether new money may go out at all.
    /// @return price the lowest of the live pool price, the last posted price and the seven-day low
    /// @return calm true when the last week is fully recorded and moved little (the lower cover applies)
    /// @return live false when the price is old, the pool just fell under the posted price, or no price exists
    function lendingPrice() external view returns (uint256 price, bool calm, bool live);

    /// @notice The last posted price and its time. One trade in the pool cannot move it.
    function postedPrice() external view returns (uint256 price, uint256 updatedAt);

    /// @notice The live pool price. One trade can move it, so it never decides anything alone.
    function spotPrice() external view returns (uint256 price);

    /// @notice The lower of the last posted price and the seven-day low (no live pool read).
    function steadyPrice() external view returns (uint256 price);

    /// @notice USDG the pool pays out before the token has fallen 20%.
    function depth() external view returns (uint256 usdgOut);
}
