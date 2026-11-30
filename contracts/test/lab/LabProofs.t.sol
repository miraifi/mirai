// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabIncomeVerifier, LabCreditLeafVerifier} from "../../src/lab/LabProofs.sol";
import {IIncomeStatementVerifier} from "../../src/lab/interfaces/IIncomeStatementVerifier.sol";

/// ERC-8458 verifier and the ERC-8466 leaf check, against trees built the drafts' way (sorted pairs, odd node carried).
/// The fixed vectors below are shared with server/lab/statements.test.mjs, so the server's trees match the contracts'.
contract LabProofsTest is LabBase {
    LabIncomeVerifier internal v;
    LabCreditLeafVerifier internal cv;

    function setUp() public override {
        super.setUp();
        v = LabIncomeVerifier(lab.incomeVerifier);
        cv = LabCreditLeafVerifier(lab.creditLeafVerifier);
    }

    function _pay(uint256 i) internal pure returns (IIncomeStatementVerifier.Payment memory p) {
        p = IIncomeStatementVerifier.Payment({
            chainId: 46630,
            asset: address(0x1111111111111111111111111111111111111111),
            agentId: 7,
            owner: address(0x2222222222222222222222222222222222222222),
            payer: address(uint160(0x10000 + i)),
            payTo: address(0x4444444444444444444444444444444444444444),
            amount: 1_000_000 * (i + 1),
            paidAt: uint64(1_800_000_000 + i),
            txHash: bytes32(uint256(0xabc0 + i)),
            logIndex: uint32(i)
        });
    }

    function _h(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function test_threeLeafTreeVerifies() public {
        bytes32 l0 = v.leafHash(_pay(0));
        bytes32 l1 = v.leafHash(_pay(1));
        bytes32 l2 = v.leafHash(_pay(2));
        bytes32 root = _h(_h(l0, l1), l2);
        bytes32[] memory proof = new bytes32[](2);
        proof[0] = l1;
        proof[1] = l2;
        assertTrue(v.verifyPayment(root, proof, _pay(0)));
        bytes32[] memory p2 = new bytes32[](1);
        p2[0] = _h(l0, l1);
        assertTrue(v.check(root, p2, _pay(2)));
        assertEq(l0, 0x4f149f34c16725daa93e9413787eea4e8480a69c378de6d48d798162973c5eac, "shared vector");
        assertEq(root, 0x646f7357224b09bb0a160fd3d4a67570ba3a408052c50bafbcb8923ec36dc562, "shared vector");
    }

    function test_excludedTransfersReturnFalse() public view {
        IIncomeStatementVerifier.Payment memory p = _pay(0);
        bytes32[] memory none = new bytes32[](0);
        bytes32 root = v.leafHash(p);
        assertTrue(v.check(root, none, p));
        p.payer = p.owner;
        assertFalse(v.check(root, none, p));
        p = _pay(0);
        p.payer = p.payTo;
        assertFalse(v.check(root, none, p));
        p = _pay(0);
        p.payer = address(0);
        assertFalse(v.check(root, none, p));
        p = _pay(0);
        p.amount = 0;
        assertFalse(v.check(root, none, p));
        assertFalse(v.check(bytes32(uint256(1)), none, _pay(0)));
    }

    function test_creditLeaf() public {
        LabCreditLeafVerifier.CreditLeaf memory a = LabCreditLeafVerifier.CreditLeaf({
            chainId: 46630,
            source: address(0x5555555555555555555555555555555555555555),
            agentId: 7,
            loanId: 1,
            amount: 2_000_000,
            dueAt: 1_800_604_800,
            closedAt: 1_800_300_000,
            outcome: 1,
            txHash: bytes32(uint256(0xdef0)),
            logIndex: 3
        });
        LabCreditLeafVerifier.CreditLeaf memory b = LabCreditLeafVerifier.CreditLeaf({
            chainId: 46630,
            source: address(0x5555555555555555555555555555555555555555),
            agentId: 7,
            loanId: 2,
            amount: 2_000_000,
            dueAt: 1_800_604_800,
            closedAt: 1_800_300_000,
            outcome: 3,
            txHash: bytes32(uint256(0xdef0)),
            logIndex: 4
        });
        bytes32 la = cv.leafHash(a);
        bytes32 lb = cv.leafHash(b);
        bytes32 root = _h(la, lb);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = lb;
        assertTrue(cv.verifyLoan(root, proof, a));
        proof[0] = la;
        assertTrue(cv.verifyLoan(root, proof, b));
        assertTrue(la != lb);
        assertEq(la, 0x91efd86e7c7cc8d4b1883acf85e7dafc802fe44023cb82d412f7244aebd95d6d, "shared vector");
        assertEq(root, 0x943480b3941b4e0ac590ee12247039479cc5c81aa82c57fd631999c56d3ea5c1, "shared vector");
    }

    function testFuzz_singleLeafRootIsLeaf(uint256 amount, address payerAddr) public view {
        IIncomeStatementVerifier.Payment memory p = _pay(0);
        vm.assume(amount != 0 && payerAddr != address(0) && payerAddr != p.owner && payerAddr != p.payTo);
        p.amount = amount;
        p.payer = payerAddr;
        bytes32[] memory none = new bytes32[](0);
        assertTrue(v.check(v.leafHash(p), none, p));
    }
}
