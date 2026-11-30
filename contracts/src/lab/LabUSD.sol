// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title MIRAI Lab test dollar
/// @notice A test token of no value, 6 decimals like USDG, that anyone can mint, at most 5 per call. It stands in for
///         USDG on the lab's test chain. `payAsCustomer` mints to this contract and pays it on, so the transfer comes
///         from an address that is neither the zero address nor the payee's owner: ERC-8458 counts it as income.
contract LabUSD is ERC20 {
    uint256 public constant STEP_CAP = 5e6;

    event CustomerPayment(address indexed caller, address indexed to, uint256 amount);

    error LabAboveStepCap(uint256 amount, uint256 cap);
    error LabZeroAmount();

    constructor() ERC20("MIRAI Lab test dollar (no value)", "tUSDG") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _check(amount);
        _mint(to, amount);
    }

    function payAsCustomer(address to, uint256 amount) external {
        _check(amount);
        _mint(address(this), amount);
        _transfer(address(this), to, amount);
        emit CustomerPayment(msg.sender, to, amount);
    }

    function _check(uint256 amount) private pure {
        if (amount == 0) revert LabZeroAmount();
        if (amount > STEP_CAP) revert LabAboveStepCap(amount, STEP_CAP);
    }
}
