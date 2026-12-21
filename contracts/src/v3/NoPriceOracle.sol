// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title NoPriceOracle
/// @notice The price source of a retired seat vault. It never answers. The vault then values every stake at nothing,
///         so it opens and raises no line, while closing a book, fee claims and repayments keep working.
contract NoPriceOracle {
    error Retired();

    function getPrice(address) external pure returns (uint256, uint256, bool) {
        revert Retired();
    }
}
