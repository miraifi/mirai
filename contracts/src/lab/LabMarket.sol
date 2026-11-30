// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPriceFeed, ITradingStatus} from "./interfaces/ICreditMatchedLiquidity.sol";

/// @title A mock base token a lab visitor makes for ERC-8465 (no value): 1,000,000 minted to its maker.
contract LabBaseToken is ERC20 {
    constructor(string memory name_, string memory symbol_, address to) ERC20(name_, symbol_) {
        _mint(to, 1_000_000e18);
    }
}

/// @title A price feed its maker sets by hand (8 decimals, Chainlink-style reads).
contract LabPriceFeed is IPriceFeed {
    address public immutable owner;
    uint80 public round;
    int256 public answer;
    uint256 public updatedAt;

    event AnswerSet(uint80 indexed round, int256 answer, uint256 updatedAt);

    error LabNotOwner();

    constructor(address owner_, int256 answer_) {
        owner = owner_;
        _set(answer_);
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function setAnswer(int256 answer_) external {
        if (msg.sender != owner) revert LabNotOwner();
        _set(answer_);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (round, answer, updatedAt, updatedAt, round);
    }

    function _set(int256 a) private {
        ++round;
        answer = a;
        updatedAt = block.timestamp;
        emit AnswerSet(round, a, block.timestamp);
    }
}

/// @title A trading status its maker sets by hand, for a base token traded in sessions.
contract LabTradingStatus is ITradingStatus {
    address public immutable owner;
    TradingStatus public status;
    uint64 public since;

    event StatusSet(TradingStatus status, uint64 since);

    error LabNotOwner();

    constructor(address owner_) {
        owner = owner_;
        status = TradingStatus.Trading;
        since = uint64(block.timestamp);
    }

    function setStatus(TradingStatus status_) external {
        if (msg.sender != owner) revert LabNotOwner();
        status = status_;
        since = uint64(block.timestamp);
        emit StatusSet(status_, since);
    }

    function tradingStatus() external view returns (TradingStatus, uint64) {
        return (status, since);
    }
}
