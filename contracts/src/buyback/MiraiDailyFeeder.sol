// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice The daily split: what the team still owes it, and the call that shares it out.
interface IDailySplit {
    function owed() external view returns (uint256);
    function share(uint256 minTokens) external payable returns (uint256 burned);
}

/// @title MiraiDailyFeeder
/// @notice Sends the team's daily part of the $MIRAI creator fee to MiraiDailySplit by itself, once a day, from ETH the
///         team put in here ahead of time. MiraiDailySplit then does what it always does in one transaction: a third to
///         the stock vault's funder, a third to the GPU wallet, a third buys $MIRAI and burns it.
///
///         The ETH here can go to exactly two places: MiraiDailySplit, and only as much as it says is owed, or back to
///         the team's wallet. There is no other way out. The operator (a server key) can only start the daily send, at
///         most once in 20 hours and only between 17:00 and 18:00 UTC; it cannot take or redirect anything. The team's
///         wallet can start the send too, take everything back at any time, and change the operator.
contract MiraiDailyFeeder is ReentrancyGuard {
    /// @notice The daily send may only start in this window, in seconds after 00:00 UTC: 17:00 to 18:00.
    uint256 public constant WINDOW_START = 17 hours;
    uint256 public constant WINDOW_END = 18 hours;
    /// @notice At most one send in this much time.
    uint256 public constant MIN_GAP = 20 hours;

    IDailySplit public immutable daily;
    /// @notice The team's wallet: the only place the ETH here can go back to.
    address payable public immutable team;
    /// @notice The key that starts the daily send. It holds no say over the ETH.
    address public operator;

    uint256 public runs;
    uint256 public lastRunAt;
    uint256 public totalSent;
    uint256 public totalBurned;

    event Funded(address indexed from, uint256 amount);
    event Ran(address indexed caller, uint256 sent, uint256 tokensBurned, uint256 stillOwed, uint256 left);
    event Withdrawn(address indexed to, uint256 amount);
    event OperatorSet(address indexed operator);

    error ZeroAddress();
    error NotAllowed();
    error OutsideWindow();
    error TooSoon();
    error NothingToSend();
    error SendFailed();

    constructor(address daily_, address payable team_, address operator_) {
        if (daily_ == address(0) || team_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        daily = IDailySplit(daily_);
        team = team_;
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice The team puts ETH in by sending it here.
    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /// @notice What the next send would be now: the amount owed, as far as the ETH here covers it.
    function nextSend() public view returns (uint256) {
        return Math.min(daily.owed(), address(this).balance);
    }

    /// @notice True when a send may start now (in the window, 20 hours after the last one, something to send).
    function ready() external view returns (bool) {
        uint256 t = block.timestamp % 1 days;
        return t >= WINDOW_START && t < WINDOW_END && (runs == 0 || block.timestamp >= lastRunAt + MIN_GAP)
            && nextSend() >= 3;
    }

    /// @notice Send what is owed to MiraiDailySplit, as far as the ETH here covers it. Operator or team only.
    /// @param minTokens The fewest tokens the buy may bring (MiraiDailySplit's own floor from the reference price holds as well).
    function run(uint256 minTokens) external nonReentrant returns (uint256 burned) {
        if (msg.sender != operator && msg.sender != team) revert NotAllowed();
        uint256 t = block.timestamp % 1 days;
        if (t < WINDOW_START || t >= WINDOW_END) revert OutsideWindow();
        if (runs != 0 && block.timestamp < lastRunAt + MIN_GAP) revert TooSoon();
        uint256 amount = nextSend();
        if (amount < 3) revert NothingToSend();

        runs += 1;
        lastRunAt = block.timestamp;
        uint256 before = address(this).balance;
        burned = daily.share{value: amount}(minTokens);
        uint256 sent = before - address(this).balance;
        totalSent += sent;
        totalBurned += burned;
        emit Ran(msg.sender, sent, burned, daily.owed(), address(this).balance);
    }

    /// @notice Send everything here back to the team's wallet. Team only.
    function withdraw() external nonReentrant {
        if (msg.sender != team) revert NotAllowed();
        uint256 amount = address(this).balance;
        if (amount == 0) revert NothingToSend();
        (bool ok,) = team.call{value: amount}("");
        if (!ok) revert SendFailed();
        emit Withdrawn(team, amount);
    }

    /// @notice Change the key that starts the daily send. Team only.
    function setOperator(address operator_) external {
        if (msg.sender != team) revert NotAllowed();
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }
}
