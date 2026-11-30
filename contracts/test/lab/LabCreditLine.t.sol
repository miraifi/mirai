// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {IAgentCreditLine} from "../../src/lab/interfaces/IAgentCreditLine.sol";
import {IBackedCreditLine} from "../../src/lab/interfaces/IBackedCreditLine.sol";
import {IRepayFirstCreditor} from "../../src/lab/interfaces/IRepayFirst.sol";

/// ERC-8460: the draft's test cases, plus lab rules (one open loan, a default closes the limit).
contract LabCreditLineTest is LabBase {
    LabCreditLine internal line;
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        line = _line(50e6);
        agent = _agent(owner);
        vm.prank(lender);
        line.setCreditLimit(agent, 50e6);
    }

    function test_drawRecordsDraftFee() public {
        uint64 t0 = uint64(block.timestamp);
        vm.expectEmit(true, true, true, true, address(line));
        emit IAgentCreditLine.Borrowed(1, agent, stranger, 10e6, 23_334, t0 + 7 days);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 10e6, 7 days, stranger, 23_334);
        assertEq(id, 1);
        assertEq(usd.balanceOf(stranger), 10e6);
        IAgentCreditLine.LoanInfo memory l = line.loanInfo(id);
        assertEq(l.fee, 23_334);
        assertEq(l.owner, owner);
        assertEq(l.dueAt, t0 + 7 days);
        assertEq(l.defaultableAt, t0 + 10 days);
        assertEq(uint8(l.status), uint8(IAgentCreditLine.LoanStatus.Active));
    }

    function testFuzz_quoteMatchesBorrow(uint256 amount, uint64 term) public {
        amount = bound(amount, 1, 50e6);
        term = uint64(bound(term, 60, 30 days));
        uint256 q = line.quote(agent, amount, term);
        vm.prank(owner);
        uint256 id = line.borrow(agent, amount, term, owner, q);
        assertEq(line.loanInfo(id).fee, q);
        // rounding up: the fee is never below the exact pro-rata figure
        assertGe(q * 10_000 * 30 days, amount * 100 * term);
    }

    function test_strangerCannotDraw() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabNotController.selector, agent, stranger));
        line.borrow(agent, 1e6, 7 days, stranger, type(uint256).max);
    }

    function test_drawAboveAvailableOrFeeAboveMaxReverts() public {
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabAboveAvailableCredit.selector, 51e6, 50e6));
        line.borrow(agent, 51e6, 7 days, owner, type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabFeeAboveMax.selector, 23_334, 23_333));
        line.borrow(agent, 10e6, 7 days, owner, 23_333);
        vm.stopPrank();
    }

    function test_thirdPartyRepaysOnceAndCreditComesBack() public {
        vm.prank(owner);
        uint256 id = line.borrow(agent, 10e6, 7 days, owner, type(uint256).max);
        assertEq(line.availableCredit(agent), 0);
        uint256 due = line.amountDue(id);
        _usd(payer, due);
        vm.startPrank(payer);
        usd.approve(address(line), due);
        vm.expectEmit(true, true, true, true, address(line));
        emit IAgentCreditLine.Repaid(id, agent, payer, 10e6, due - 10e6);
        line.repay(id, due);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabLoanNotActive.selector, id));
        line.repay(id, due);
        vm.stopPrank();
        assertEq(line.availableCredit(agent), 50e6);
        assertEq(line.amountDue(id), 0);
    }

    function test_repayAboveMaxDueReverts() public {
        vm.prank(owner);
        uint256 id = line.borrow(agent, 10e6, 7 days, owner, type(uint256).max);
        uint256 due = line.amountDue(id);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabDueAboveMax.selector, due, due - 1));
        line.repay(id, due - 1);
    }

    function test_defaultTimingAndOwnerAtDraw() public {
        vm.prank(owner);
        uint256 id = line.borrow(agent, 10e6, 7 days, owner, type(uint256).max);
        uint64 at = line.loanInfo(id).defaultableAt;
        vm.prank(owner);
        idr.transferFrom(owner, stranger, agent);
        vm.warp(at - 1);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabNotYetDefaultable.selector, at));
        line.markDefault(id);
        vm.warp(at);
        vm.expectEmit(true, true, true, true, address(line));
        emit IAgentCreditLine.Defaulted(id, agent, owner, 10e6);
        vm.prank(payer);
        line.markDefault(id);
        assertEq(line.creditLimit(agent), 0, "a default closes the unbacked limit");
        assertTrue(line.hasClaim(agent));
        assertEq(dreg.recordCount(), 1, "the line reported it");
    }

    function test_delegateDrawsUntilTransfer() public {
        vm.prank(owner);
        line.setDelegate(agent, stranger, true);
        assertTrue(line.isController(agent, stranger));
        vm.prank(stranger);
        uint256 id = line.borrow(agent, 1e6, 7 days, stranger, type(uint256).max);
        assertEq(line.loanInfo(id).owner, owner);
        vm.prank(owner);
        idr.transferFrom(owner, payer, agent);
        assertFalse(line.isController(agent, stranger));
        // back to the same owner: the transfer count moved, so the delegate stays out
        vm.prank(payer);
        idr.transferFrom(payer, owner, agent);
        assertFalse(line.isController(agent, stranger));
    }

    function test_isControllerNeverReverts() public view {
        assertFalse(line.isController(999_999, owner));
        assertFalse(line.isController(agent, address(0)));
    }

    function test_oneOpenLoanAtATime() public {
        vm.startPrank(owner);
        line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabLoanAlreadyOpen.selector, 1));
        line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
        vm.stopPrank();
    }

    function test_adminWithdrawsOnlyLiquidity() public {
        vm.prank(stranger);
        vm.expectRevert(LabCreditLine.LabNotAdmin.selector);
        line.withdraw(stranger, 1);
        vm.prank(lender);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabAboveLiquidity.selector, 51e6, 50e6));
        line.withdraw(lender, 51e6);
        vm.prank(lender);
        line.withdraw(lender, 50e6);
        assertEq(usd.balanceOf(lender), 50e6);
    }

    function test_interfaces() public view {
        assertTrue(line.supportsInterface(type(IAgentCreditLine).interfaceId));
        assertTrue(line.supportsInterface(type(IBackedCreditLine).interfaceId));
        assertTrue(line.supportsInterface(type(IRepayFirstCreditor).interfaceId));
        assertTrue(line.supportsInterface(0x01ffc9a7));
        assertFalse(line.supportsInterface(0xffffffff));
    }

    function test_cloneCannotBeInitializedTwice() public {
        vm.expectRevert(LabCreditLine.LabAlreadyInitialized.selector);
        line.initialize(stranger, address(idr), address(usd), address(0), 100, 1 days, 1 days);
        vm.expectRevert(LabCreditLine.LabAlreadyInitialized.selector);
        LabCreditLine(lab.lineImpl).initialize(stranger, address(idr), address(usd), address(0), 100, 1 days, 1 days);
    }
}
