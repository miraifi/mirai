// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDG} from "./MockUSDG.sol";

/// @notice Test seller: pays `rate` USDG base units (times 1e12) per whole 18-decimal token, freshly minted.
contract MockSeatSeller {
    IERC20 public token;
    MockUSDG public usdg;
    uint256 public rate;
    bool public cheat; // ignore the floor

    constructor(IERC20 token_, MockUSDG usdg_, uint256 rate_) {
        token = token_;
        usdg = usdg_;
        rate = rate_;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function setCheat(bool on) external {
        cheat = on;
    }

    function sell(uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        token.transferFrom(msg.sender, address(this), amountIn);
        out = amountIn * rate / 1e18 / 1e12;
        require(cheat || out >= minOut, "floor");
        usdg.mint(msg.sender, out);
    }
}
