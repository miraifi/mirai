// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

import {IPriceOracle} from "../interfaces/IPriceOracle.sol";

/// @title MiraiPushOracle
/// @notice A posted price for one fixed token, in USDG base units (6 decimals) per one whole token.
///         A keeper posts the price; the owner picks the keeper. A post may lower the price freely but
///         may raise it by at most 50% over the previous one, and posts are at least 5 minutes apart,
///         so a stolen keeper key cannot inflate the value of staked tokens in one step.
/// @dev The price is an integer number of USDG base units, so a token worth $0.00003 posts as 30 and
///      each unit is a 3% step. The keeper must round DOWN.
contract MiraiPushOracle is IPriceOracle, Ownable2Step {
    /// @notice The most a post may raise the price over the previous one, in basis points (50%).
    uint256 public constant MAX_UP_BPS = 5_000;
    /// @notice The least time between two posts.
    uint256 public constant MIN_INTERVAL = 5 minutes;
    uint256 internal constant BPS = 10_000;

    /// @notice The only token this oracle prices.
    address public immutable token;

    /// @notice The address allowed to post prices.
    address public keeper;
    /// @notice The last posted price (USDG base units per whole token); 0 until the first post.
    uint256 public price;
    /// @notice When the price was last posted or reset.
    uint256 public updatedAt;
    /// @notice The volatility flag of the last post.
    bool public volatile_;
    /// @notice True once the owner has used its single reset.
    bool public resetUsed;

    event KeeperSet(address indexed keeper);
    event PricePosted(uint256 price, bool volatile_, uint256 updatedAt);
    event PriceReset(uint256 price, uint256 updatedAt);

    error ZeroAddress();
    error ZeroPrice();
    error NotKeeper();
    error TooSoon();
    error JumpTooLarge();
    error ResetUsed();
    error WrongToken();
    error NoPrice();

    /// @param token_ the token this oracle prices
    /// @param owner_ the owner (sets the keeper, holds the single reset)
    /// @param keeper_ the first keeper
    constructor(address token_, address owner_, address keeper_) Ownable(owner_) {
        if (token_ == address(0) || keeper_ == address(0)) revert ZeroAddress();
        token = token_;
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Change the keeper.
    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Post a new price. Keeper only.
    /// @param price_ USDG base units per one whole token, rounded down, never zero
    /// @param isVolatile true when the token's recent moves were volatile
    function post(uint256 price_, bool isVolatile) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (price_ == 0) revert ZeroPrice();
        uint256 last = price;
        if (last != 0) {
            if (block.timestamp < updatedAt + MIN_INTERVAL) revert TooSoon();
            if (price_ * BPS > last * (BPS + MAX_UP_BPS)) revert JumpTooLarge();
        }
        price = price_;
        volatile_ = isVolatile;
        updatedAt = block.timestamp;
        emit PricePosted(price_, isVolatile, block.timestamp);
    }

    /// @notice Set the price outside the post limits. Owner only, and only once for the life of the
    ///         oracle. The reset price is flagged volatile until the keeper's next post.
    function reset(uint256 price_) external onlyOwner {
        if (resetUsed) revert ResetUsed();
        if (price_ == 0) revert ZeroPrice();
        resetUsed = true;
        price = price_;
        volatile_ = true;
        updatedAt = block.timestamp;
        emit PriceReset(price_, block.timestamp);
    }

    /// @inheritdoc IPriceOracle
    /// @dev Reverts for any other token and before the first post.
    function getPrice(address token_) external view returns (uint256, uint256, bool) {
        if (token_ != token) revert WrongToken();
        if (price == 0) revert NoPrice();
        return (price, updatedAt, volatile_);
    }
}
