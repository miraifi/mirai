// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8459 (draft) Creator Fee Rights: the interface as published in the draft.
interface ICreatorFeeRights {
    event CreatorFeesAccrued(address indexed token, address indexed asset, uint256 amount);
    event CreatorFeesClaimed(address indexed token, address indexed recipient, address indexed asset, uint256 amount);
    event FeeRecipientChanged(address indexed token, address indexed from, address indexed to);
    event FeeRateChanged(address indexed token, uint256 rate);

    function feeRecipient(address token) external view returns (address);
    function accruedTotal(address token, address asset) external view returns (uint256);
    function claimable(address token, address asset) external view returns (uint256);
    function claim(address token, address asset) external returns (uint256);
    function setFeeRecipient(address token, address newRecipient) external;
}
