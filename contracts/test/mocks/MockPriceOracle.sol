// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @notice Test platform-token oracle: USDG (6 dec) per whole token, with timestamp and volatility flag.
contract MockPriceOracle {
    struct P {
        uint256 price;
        uint256 updatedAt;
        bool volatile_;
    }

    mapping(address => P) public prices;
    bool public broken;

    function setPrice(address token, uint256 price, uint256 updatedAt, bool volatile_) external {
        prices[token] = P(price, updatedAt, volatile_);
    }

    function setBroken(bool on) external {
        broken = on;
    }

    function getPrice(address token) external view returns (uint256, uint256, bool) {
        require(!broken, "oracle down");
        P memory p = prices[token];
        return (p.price, p.updatedAt, p.volatile_);
    }
}
