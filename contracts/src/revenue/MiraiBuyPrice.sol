// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IBuyPrice} from "../v2/gov/interfaces/IGovDeps.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @notice The token's reference price in ETH, live since 21 Dec 2026 (src/buyback/MiraiPoolPrice.sol).
interface IPoolReference {
    /// @return sqrtPriceX96 token per ETH as a Q64.96 sqrt price (0 when there is none)
    /// @return source 1 = the pool's 30-minute mean, 2 = the standing price after a quiet window, 0 = none
    function referencePrice() external view returns (uint256 sqrtPriceX96, uint8 source);
}

/// @title MiraiBuyPrice
/// @notice The price BuyAndBack holds every buy to, in USDG per $MIRAI. It is two readings multiplied: the token's own
///         pool against ETH, averaged over 30 minutes so one trade cannot move it, and Chainlink's ETH / USD. No key
///         posts it and nobody can set it.
/// @dev Both the token and ETH have 18 decimals, so the pool's ratio in base units is also the ratio in whole tokens.
contract MiraiBuyPrice is IBuyPrice {
    uint256 internal constant Q96 = 2 ** 96;
    /// @dev An 8-decimal dollar price of ETH, times this, is USDG base units (6 decimals) times 1e12.
    uint256 internal constant TO_SCALED = 1e10;

    address public immutable token;
    IPoolReference public immutable poolPrice;
    IAggregatorV3 public immutable ethUsd;
    /// @notice An ETH / USD answer older than this is not used. The feed writes at least once a day.
    uint256 public immutable maxFeedAge;

    error ZeroAddress();
    error BadFeed();
    error UnknownToken(address token);
    error NoReference();
    error StaleFeed();

    constructor(address token_, IPoolReference poolPrice_, IAggregatorV3 ethUsd_, uint256 maxFeedAge_) {
        if (token_ == address(0) || address(poolPrice_) == address(0) || address(ethUsd_) == address(0)) {
            revert ZeroAddress();
        }
        if (ethUsd_.decimals() != 8 || maxFeedAge_ < 1 hours || maxFeedAge_ > 2 days) revert BadFeed();
        token = token_;
        poolPrice = poolPrice_;
        ethUsd = ethUsd_;
        maxFeedAge = maxFeedAge_;
    }

    /// @inheritdoc IBuyPrice
    /// @dev Both readings are taken in this call, so the price is as old as the block. The volatile flag is not used:
    ///      BuyAndBack's floor already refuses a pool price more than its tolerance above this one.
    function getPrice(address token_) external view returns (uint256 price, uint256 updatedAt, bool volatile_) {
        if (token_ != token) revert UnknownToken(token_);
        (uint256 s, uint8 source) = poolPrice.referencePrice();
        if (source == 0 || s == 0) revert NoReference();
        (, int256 answer,, uint256 at,) = ethUsd.latestRoundData();
        if (answer <= 0 || at > block.timestamp || block.timestamp - at > maxFeedAge) revert StaleFeed();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 perEth = uint256(answer) * TO_SCALED;
        // USDG per token = USDG per ETH / (token per ETH), and token per ETH = (s / 2^96)^2
        price = Math.mulDiv(Math.mulDiv(perEth, Q96, s), Q96, s);
        return (price, block.timestamp, false);
    }
}
