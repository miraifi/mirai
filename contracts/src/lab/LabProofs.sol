// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {IIncomeStatementVerifier} from "./interfaces/IIncomeStatementVerifier.sol";

/// @title MIRAI Lab income statement verifier
/// @notice ERC-8458's optional verifier: checks that one incoming transfer is a leaf of a statement's root. It returns
///         false, never reverts, for a transfer a statement cannot count (nothing moved, or from the zero address, the
///         agent's own wallet or its owner) and for a proof that does not lead to the root.
contract LabIncomeVerifier is IIncomeStatementVerifier, IERC165 {
    function leafHash(Payment calldata p) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(keccak256(abi.encode(p.chainId, p.asset, p.agentId, p.owner, p.payer, p.payTo, p.amount, p.paidAt, p.txHash, p.logIndex)))
        );
    }

    function verifyPayment(bytes32 root, bytes32[] calldata proof, Payment calldata payment) external returns (bool) {
        if (!check(root, proof, payment)) return false;
        emit PaymentProven(payment.agentId, root, payment.txHash, payment.logIndex);
        return true;
    }

    /// @notice The same check without the event, for reads.
    function check(bytes32 root, bytes32[] calldata proof, Payment calldata payment) public pure returns (bool) {
        if (payment.amount == 0) return false;
        if (payment.payer == address(0) || payment.payer == payment.payTo || payment.payer == payment.owner) return false;
        return MerkleProof.verifyCalldata(proof, root, leafHash(payment));
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IIncomeStatementVerifier).interfaceId;
    }
}

/// @title MIRAI Lab credit leaf verifier
/// @notice ERC-8466 says a contract can check one loan against a credit statement's root with a Merkle proof. This
///         helper computes the draft's leaf hash and checks a proof. It is not an interface of the draft.
contract LabCreditLeafVerifier {
    struct CreditLeaf {
        uint256 chainId;
        address source;
        uint256 agentId;
        uint256 loanId;
        uint256 amount;
        uint64 dueAt;
        uint64 closedAt;
        uint8 outcome;
        bytes32 txHash;
        uint32 logIndex;
    }

    function leafHash(CreditLeaf calldata l) public pure returns (bytes32) {
        return keccak256(
            bytes.concat(keccak256(abi.encode(l.chainId, l.source, l.agentId, l.loanId, l.amount, l.dueAt, l.closedAt, l.outcome, l.txHash, l.logIndex)))
        );
    }

    function verifyLoan(bytes32 root, bytes32[] calldata proof, CreditLeaf calldata leaf) external pure returns (bool) {
        return MerkleProof.verifyCalldata(proof, root, leafHash(leaf));
    }
}
