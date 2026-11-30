// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test USDG with the issuer powers the real token has: freeze an address (every transfer to or from it
///         reverts) and seize a balance. 6 decimals, open mint. Never deploy to a real chain.
contract FreezableUSDG is ERC20 {
    mapping(address => bool) public frozen;

    error Frozen(address account);

    constructor() ERC20("Test USDG", "USDG") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function freeze(address account, bool on) external {
        frozen[account] = on;
    }

    /// @notice The issuer takes `amount` from `from` (burnt).
    function seize(address from, uint256 amount) external {
        _burn(from, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && frozen[from]) revert Frozen(from);
        if (to != address(0) && frozen[to]) revert Frozen(to);
        super._update(from, to, value);
    }
}
