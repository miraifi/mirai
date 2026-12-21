// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Params} from "../../../MiraiTypes.sol";

/// @title IStewardPool
/// @notice The owner side of the deployed MiraiPool that PoolSteward drives, plus the views it reads.
/// @dev Matches MiraiPool's external functions exactly (MiraiPool cannot change).
interface IStewardPool {
    function owner() external view returns (address);
    function pendingOwner() external view returns (address);
    function acceptOwnership() external;
    function transferOwnership(address newOwner) external;

    function getParams() external view returns (Params memory);
    function setParams(Params calldata p) external;
    function setCustodian(address account, bool allowed) external;
    function withdrawReserve(address to, uint256 amount) external;
    function pause() external;
    function unpause() external;

    function paused() external view returns (bool);
    function reserve() external view returns (uint256);
    function totalAssets() external view returns (uint256);
    function totalPrincipalOut() external view returns (uint256);
}

/// @title ITreasuryStake
/// @notice The one TreasurySponsor call the revenue router makes: stake the treasury's whole USDG balance.
interface ITreasuryStake {
    function sweep() external;
}

/// @title IReserveFunder
/// @notice The pool call that adds USDG to the protocol reserve (anyone can call it on MiraiPool).
interface IReserveFunder {
    function fundReserve(uint256 amount) external;
}

/// @title IMiraiSwapRouter
/// @notice The swap adapter BuyAndBack buys $MIRAI through. One exact-input swap, paid from the caller.
/// @dev An adapter wraps whatever venue lists $MIRAI (a Uniswap-style router, an aggregator). BuyAndBack never trusts
///      its return value: it approves exactly `amountIn`, measures its own balances before and after, and enforces
///      its own price floor on what actually arrived.
interface IMiraiSwapRouter {
    /// @param tokenIn token paid (USDG)
    /// @param tokenOut token bought ($MIRAI)
    /// @param amountIn exact amount of tokenIn pulled from msg.sender
    /// @param minOut revert unless at least this much tokenOut reaches `to`
    /// @param to receiver of tokenOut
    /// @return amountOut tokenOut sent to `to` (informational)
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address to)
        external
        returns (uint256 amountOut);
}

/// @title IBuyPrice
/// @notice The price source BuyAndBack holds every buy to. $MIRAI trades far under a cent, where a price in whole USDG
///         base units would be rounded by several percent, so this one carries twelve more digits.
interface IBuyPrice {
    /// @return price USDG base units (6 decimals) per one whole token, times 1e12
    /// @return updatedAt when the price was last updated
    /// @return volatile_ true when the source asks buyers to wait
    function getPrice(address token) external view returns (uint256 price, uint256 updatedAt, bool volatile_);
}
