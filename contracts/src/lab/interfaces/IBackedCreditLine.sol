// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IAgentCreditLine} from "./IAgentCreditLine.sol";

/// @title ERC-8467 (draft) Agent Credit Backers: the backer side, as published in the draft.
interface ICreditBacker {
    function canBorrow(address lender, uint256 agentId, uint256 amount, uint64 term, uint256 fee, address caller, address owner, address to)
        external
        view
        returns (bool);
    function onBorrow(address lender, uint256 agentId, uint256 loanId) external;
    function onDefault(address lender, uint256 agentId, uint256 loanId, uint256 principal, uint256 paid) external;
    function onRelease(address lender, uint256 agentId, uint256 amount, uint8 reason) external;
}

/// @title ERC-8467 (draft) Agent Credit Backers: the lender side, as published in the draft.
interface IBackedCreditLine is IAgentCreditLine {
    event BackerSet(uint256 indexed agentId, address indexed backer, uint256 line);
    event BackerCharged(uint256 indexed loanId, uint256 indexed agentId, address indexed backer, uint256 principal, uint256 paid);
    event BackerHookFailed(uint256 indexed agentId, address indexed backer, bytes4 selector);
    event LossPaid(uint256 indexed loanId, address indexed backer, address indexed payer, uint256 amount);
    event Recovered(uint256 indexed loanId, address indexed backer, address indexed payer, uint256 amount, uint256 toBacker);
    event BackerPaid(address indexed backer, uint256 amount);
    event ConsentsRevoked(uint256 indexed agentId, address indexed owner, uint256 nonce);

    function backerOf(uint256 agentId) external view returns (address);
    function backedLine(uint256 agentId) external view returns (uint256 line, uint256 outstanding);
    function backerOfLoan(uint256 loanId) external view returns (address);
    function consentNonce(uint256 agentId) external view returns (uint256);
    function lossInfo(uint256 loanId) external view returns (uint256 paid, uint256 unpaid, uint256 recovered, uint256 returned);
    function dueToBacker(address backer) external view returns (uint256);
    function payLoss(uint256 loanId, uint256 amount) external returns (uint256 taken);
    function recover(uint256 loanId, uint256 amount) external returns (uint256 taken);
    function payBacker(address backer) external returns (uint256 amount);
    function setBacker(uint256 agentId, address backer, uint256 line, uint256 deadline, bytes calldata ownerConsent) external;
    function removeBacker(uint256 agentId) external;
    function revokeConsents(uint256 agentId) external;
}
