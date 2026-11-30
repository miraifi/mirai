// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {LabRepayFirstPayee} from "../../src/lab/LabRepayFirstPayee.sol";
import {IRepayFirstPayee} from "../../src/lab/interfaces/IRepayFirst.sol";
import {IAgentCreditLine} from "../../src/lab/interfaces/IAgentCreditLine.sol";

contract RevertingCreditor {
    function amountOwed(uint256, address) external pure returns (uint256) {
        revert("x");
    }

    function hasClaim(uint256) external pure returns (bool) {
        return true;
    }

    function collect(uint256, address, uint256) external pure returns (uint256) {
        revert("x");
    }
}

/// ERC-8464: a payee repays the agent's line before forwarding revenue to the owner.
contract LabPayeeTest is LabBase {
    LabCreditLine internal line;
    LabRepayFirstPayee internal payee;
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        line = _line(20e6);
        agent = _agent(owner);
        vm.prank(lender);
        line.setCreditLimit(agent, 5e6);
        payee = LabRepayFirstPayee(factory.createPayee(agent));
        vm.prank(owner);
        payee.addCreditor(address(line), 5_000);
    }

    function test_reserveBuildsUpThenRepaysInFull() public {
        vm.prank(owner);
        uint256 loan = line.borrow(agent, 4e6, 7 days, owner, type(uint256).max);
        uint256 due = line.amountDue(loan);
        // 4 USDG of revenue: the line may take half (2), which does not close the loan: it stays reserved
        _usd(address(payee), 4e6);
        (uint256 toC, uint256 fwd) = payee.sweep(address(usd));
        assertEq(toC, 0);
        assertEq(fwd, 2e6);
        assertEq(payee.reserved(address(line), address(usd)), 2e6);
        assertEq(usd.balanceOf(owner), 4e6 + 2e6);
        // more revenue: the reserve plus half of the new balance covers the due amount
        _usd(address(payee), 6e6);
        (toC, fwd) = payee.sweep(address(usd));
        assertEq(toC, due);
        assertEq(uint8(line.loanInfo(loan).status), uint8(IAgentCreditLine.LoanStatus.Repaid));
        assertEq(payee.reserved(address(line), address(usd)), 0);
        assertEq(usd.balanceOf(address(payee)), 0);
    }

    function test_ownerCannotRemoveCreditorWithClaim() public {
        vm.prank(owner);
        line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
        vm.prank(owner);
        vm.expectRevert(LabRepayFirstPayee.LabCreditorHasClaim.selector);
        payee.removeCreditor(address(line));
        vm.prank(address(line));
        payee.removeCreditor(address(line));
        assertEq(payee.creditors().length, 0);
    }

    function test_beneficiaryHoldsOnlyWhileSetterOwns() public {
        vm.prank(owner);
        payee.setBeneficiary(stranger);
        assertEq(payee.beneficiary(), stranger);
        vm.prank(owner);
        idr.transferFrom(owner, payer, agent);
        assertEq(payee.beneficiary(), payer);
        vm.prank(stranger);
        vm.expectRevert(LabRepayFirstPayee.LabNotOwner.selector);
        payee.addCreditor(stranger, 1);
    }

    function test_revertingCreditorDoesNotStopSweep() public {
        RevertingCreditor bad = new RevertingCreditor();
        vm.prank(owner);
        payee.addCreditor(address(bad), 10_000);
        _usd(address(payee), 3e6);
        (uint256 toC, uint256 fwd) = payee.sweep(address(usd));
        assertEq(toC, 0);
        assertEq(fwd, 3e6);
    }

    function test_addCreditorRules() public {
        vm.startPrank(owner);
        vm.expectRevert(LabRepayFirstPayee.LabAlreadyCreditor.selector);
        payee.addCreditor(address(line), 1);
        vm.expectRevert(LabRepayFirstPayee.LabBadShare.selector);
        payee.addCreditor(stranger, 0);
        vm.expectRevert(LabRepayFirstPayee.LabBadShare.selector);
        payee.addCreditor(stranger, 10_001);
        vm.stopPrank();
        assertTrue(payee.supportsInterface(type(IRepayFirstPayee).interfaceId));
        assertEq(payee.maxShareBps(address(line)), 5_000);
        assertEq(payee.agentId(), agent);
    }

    /// Whatever arrives is either paid to the line, forwarded, or held in reserve: nothing is lost.
    function testFuzz_sweepConservesFunds(uint256 revenue, uint256 principal, uint16 share) public {
        revenue = bound(revenue, 0, 50e6);
        principal = bound(principal, 1e6, 5e6);
        share = uint16(bound(share, 1, 10_000));
        LabRepayFirstPayee p = LabRepayFirstPayee(factory.createPayee(agent));
        vm.prank(owner);
        p.addCreditor(address(line), share);
        vm.prank(owner);
        line.borrow(agent, principal, 7 days, owner, type(uint256).max);
        _usd(address(p), revenue);
        uint256 ownerBefore = usd.balanceOf(owner);
        (uint256 toC, uint256 fwd) = p.sweep(address(usd));
        assertEq(usd.balanceOf(owner) - ownerBefore, fwd);
        assertEq(toC + fwd + usd.balanceOf(address(p)), revenue);
        assertEq(usd.balanceOf(address(p)), p.reserved(address(line), address(usd)));
    }
}
