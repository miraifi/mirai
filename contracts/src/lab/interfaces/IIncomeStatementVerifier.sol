// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8458 (draft) Agent Income Statements: the optional on-chain verifier, as published in the draft.
interface IIncomeStatementVerifier {
    struct Payment {
        uint256 chainId;
        address asset;
        uint256 agentId;
        address owner;
        address payer;
        address payTo;
        uint256 amount;
        uint64 paidAt;
        bytes32 txHash;
        uint32 logIndex;
    }

    event PaymentProven(uint256 indexed agentId, bytes32 indexed root, bytes32 txHash, uint32 logIndex);

    function leafHash(Payment calldata payment) external pure returns (bytes32);
    function verifyPayment(bytes32 root, bytes32[] calldata proof, Payment calldata payment) external returns (bool);
}
