// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8464 (draft) Agent Repay-First Payees: the payee, as published in the draft.
interface IRepayFirstPayee {
    event CreditorAdded(address indexed creditor, uint16 maxShareBps);
    event CreditorRemoved(address indexed creditor);
    event BeneficiarySet(address indexed beneficiary);
    event Swept(address indexed token, uint256 toCreditors, uint256 forwarded);
    event Reserved(address indexed creditor, address indexed token, uint256 amount);

    function identityRegistry() external view returns (address);
    function agentId() external view returns (uint256);
    function beneficiary() external view returns (address);
    function creditors() external view returns (address[] memory);
    function maxShareBps(address creditor) external view returns (uint16);
    function reserved(address creditor, address token) external view returns (uint256);
    function addCreditor(address creditor, uint16 maxShareBps) external;
    function removeCreditor(address creditor) external;
    function setBeneficiary(address beneficiary) external;
    function sweep(address token) external returns (uint256 toCreditors, uint256 forwarded);
}

/// @title ERC-8464 (draft) Agent Repay-First Payees: the creditor, as published in the draft.
interface IRepayFirstCreditor {
    function amountOwed(uint256 agentId, address token) external view returns (uint256);
    function hasClaim(uint256 agentId) external view returns (bool);
    function collect(uint256 agentId, address token, uint256 amount) external returns (uint256 applied);
}
