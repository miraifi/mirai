// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {MockERC20} from "./MockERC20.sol";

/// @notice Test stock token: a share multiplier and the two pauses the real ones have.
contract MockStockToken is MockERC20 {
    uint256 public uiMultiplier = 1.0018e18;
    bool public paused;
    bool public oraclePaused;

    constructor() MockERC20("Test Stock", "TSTK", 18) {}

    function setMultiplier(uint256 m) external {
        uiMultiplier = m;
    }

    function setPaused(bool on) external {
        paused = on;
    }

    function setOraclePaused(bool on) external {
        oraclePaused = on;
    }
}
