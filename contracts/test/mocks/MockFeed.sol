// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice Test Chainlink AggregatorV3 feed with round history.
contract MockFeed {
    struct Round {
        int256 answer;
        uint256 updatedAt;
    }

    uint8 public immutable decimals;
    uint80 public latestRound;
    bool public revertHistory;
    mapping(uint80 => Round) public rounds;

    constructor(uint8 decimals_, int256 answer) {
        decimals = decimals_;
        _push(answer, block.timestamp);
        _push(answer, block.timestamp);
    }

    /// @notice New round at the current time.
    function setPrice(int256 answer) external {
        _push(answer, block.timestamp);
    }

    /// @notice New round with an explicit timestamp.
    function setRound(int256 answer, uint256 updatedAt) external {
        _push(answer, updatedAt);
    }

    function setRevertHistory(bool on) external {
        revertHistory = on;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[latestRound];
        return (latestRound, r.answer, r.updatedAt, r.updatedAt, latestRound);
    }

    function getRoundData(uint80 id) external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!revertHistory, "no history");
        Round memory r = rounds[id];
        require(r.updatedAt != 0, "no round");
        return (id, r.answer, r.updatedAt, r.updatedAt, id);
    }

    function _push(int256 answer, uint256 updatedAt) internal {
        latestRound += 1;
        rounds[latestRound] = Round(answer, updatedAt);
    }
}
