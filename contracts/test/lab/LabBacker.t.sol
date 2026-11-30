// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {LabCreditBacker} from "../../src/lab/LabCreditBacker.sol";
import {IBackedCreditLine, ICreditBacker} from "../../src/lab/interfaces/IBackedCreditLine.sol";
import {IAgentCreditLine} from "../../src/lab/interfaces/IAgentCreditLine.sol";

/// A backer that reverts every notification and burns gas, to show the lender completes anyway.
contract HostileBacker {
    LabCreditLine internal line;

    constructor(LabCreditLine l) {
        line = l;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == type(ICreditBacker).interfaceId;
    }

    function canBorrow(address, uint256, uint256, uint64, uint256, address, address, address) external pure returns (bool) {
        return true;
    }

    function onBorrow(address, uint256, uint256) external {}

    function onDefault(address, uint256, uint256, uint256, uint256) external pure {
        while (true) {}
    }

    function onRelease(address, uint256, uint256, uint8) external pure {
        revert("no");
    }

    function back(uint256 agentId, uint256 amount, uint256 deadline, bytes calldata sig) external {
        line.setBacker(agentId, address(this), amount, deadline, sig);
    }
}

/// ERC-8467: consent, asking the backer, charging it at a default, recoveries and releases.
contract LabBackerTest is LabBase {
    LabCreditLine internal line;
    LabCreditBacker internal backer;
    address internal backerOwner = makeAddr("backerOwner");
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        line = _line(20e6);
        agent = _agent(owner);
        vm.prank(backerOwner);
        backer = LabCreditBacker(factory.createBacker(5e6, 30 days));
        _usd(address(backer), 10e6);
        vm.prank(backerOwner);
        backer.approveLender(address(line), 5e6);
    }

    function _consent(address b, uint256 amount) internal view returns (bytes memory sig, uint256 deadline) {
        deadline = block.timestamp + 1 hours;
        sig = _sign(ownerPk, line.consentDigest(agent, b, amount, line.consentNonce(agent), deadline));
    }

    function _back(uint256 amount) internal {
        (bytes memory sig, uint256 deadline) = _consent(address(backer), amount);
        vm.prank(backerOwner);
        backer.back(address(line), agent, amount, deadline, sig);
    }

    function test_backWithConsentThenBorrow() public {
        _back(5e6);
        assertEq(line.backerOf(agent), address(backer));
        (uint256 l, uint256 o) = line.backedLine(agent);
        assertEq(l, 5e6);
        assertEq(o, 0);
        assertEq(line.availableCredit(agent), 5e6);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 4e6, 7 days, owner, type(uint256).max);
        assertEq(line.backerOfLoan(id), address(backer));
        (, o) = line.backedLine(agent);
        assertEq(o, 4e6);
    }

    function test_consentCannotBeReplayedOrUsedAfterRevoke() public {
        (bytes memory sig, uint256 deadline) = _consent(address(backer), 5e6);
        vm.prank(backerOwner);
        backer.back(address(line), agent, 5e6, deadline, sig);
        vm.prank(backerOwner);
        vm.expectRevert(LabCreditLine.LabBadConsent.selector);
        backer.back(address(line), agent, 5e6, deadline, sig);
        (sig, deadline) = _consent(address(backer), 3e6);
        vm.prank(owner);
        line.revokeConsents(agent);
        vm.prank(backerOwner);
        vm.expectRevert(LabCreditLine.LabBadConsent.selector);
        backer.back(address(line), agent, 3e6, deadline, sig);
    }

    function test_onlyTheBackerItselfCanSetIt() public {
        (bytes memory sig, uint256 deadline) = _consent(address(backer), 5e6);
        vm.prank(backerOwner);
        vm.expectRevert(LabCreditLine.LabCallerNotBacker.selector);
        line.setBacker(agent, address(backer), 5e6, deadline, sig);
    }

    function test_backerRefusesAboveItsRules() public {
        _back(5e6);
        vm.prank(backerOwner);
        backer.setRules(2e6, 30 days, false);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabBackerRefused.selector, address(backer)));
        line.borrow(agent, 3e6, 7 days, owner, type(uint256).max);
    }

    function test_defaultChargesBackerAndRecoveriesFlowInOrder() public {
        _back(5e6);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 4e6, 7 days, owner, type(uint256).max);
        // the backer allows only 3 of the 4: it pays 3, owes 1
        vm.prank(backerOwner);
        backer.approveLender(address(line), 3e6);
        vm.warp(line.loanInfo(id).defaultableAt);
        vm.expectEmit(true, true, true, true, address(line));
        emit IBackedCreditLine.BackerCharged(id, agent, address(backer), 4e6, 3e6);
        line.markDefault(id);
        (uint256 paid, uint256 unpaid,,) = line.lossInfo(id);
        assertEq(paid, 3e6);
        assertEq(unpaid, 1e6);
        (uint256 l,) = line.backedLine(agent);
        assertEq(l, 1e6, "line lowered by the principal");
        assertEq(backer.standing(address(line), agent), 1e6);

        // someone pays the missing 1 for the backer
        _usd(payer, 10e6);
        vm.startPrank(payer);
        usd.approve(address(line), 10e6);
        assertEq(line.payLoss(id, 5e6), 1e6);
        // recovery: nothing unpaid left, so up to 4 goes back to the backer, then the fee
        uint256 fee = line.loanInfo(id).fee;
        uint256 taken = line.recover(id, 10e6);
        vm.stopPrank();
        assertEq(taken, 4e6 + fee);
        (,, uint256 recovered, uint256 returned) = line.lossInfo(id);
        assertEq(recovered, 4e6 + fee);
        assertEq(returned, 4e6);
        assertEq(line.dueToBacker(address(backer)), 4e6);
        assertFalse(line.hasClaim(agent), "fully recovered");
        uint256 before = usd.balanceOf(address(backer));
        line.payBacker(address(backer));
        assertEq(usd.balanceOf(address(backer)) - before, 4e6);
        vm.expectRevert(LabCreditLine.LabNothingDue.selector);
        line.payBacker(address(backer));
    }

    function test_reservedForBackersIsNotLent() public {
        _back(5e6);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 4e6, 7 days, owner, type(uint256).max);
        vm.warp(line.loanInfo(id).defaultableAt);
        line.markDefault(id);
        _usd(payer, 5e6);
        vm.startPrank(payer);
        usd.approve(address(line), 5e6);
        line.recover(id, 4e6);
        vm.stopPrank();
        assertEq(line.reservedForBackers(), 4e6);
        assertEq(line.liquidity(), usd.balanceOf(address(line)) - 4e6);
    }

    function test_removeAndReplaceNeedNoOutstanding() public {
        _back(5e6);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(LabCreditLine.LabOutstandingNotZero.selector, 1e6));
        line.removeBacker(agent);
        uint256 due = line.amountDue(id);
        _usd(owner, due);
        vm.startPrank(owner);
        usd.approve(address(line), due);
        line.repay(id, due);
        line.removeBacker(agent);
        vm.stopPrank();
        assertEq(line.backerOf(agent), address(0));
        assertEq(backer.standing(address(line), agent), 0, "release told: removed");
    }

    function test_lowerLineTellsTheDifference() public {
        _back(5e6);
        _back(2e6);
        assertEq(backer.standing(address(line), agent), 2e6);
        (uint256 l,) = line.backedLine(agent);
        assertEq(l, 2e6);
    }

    function test_hostileBackerCannotBlockDefaultOrRemoval() public {
        HostileBacker h = new HostileBacker(line);
        (bytes memory sig, uint256 deadline) = _consent(address(h), 2e6);
        h.back(agent, 2e6, deadline, sig);
        vm.prank(owner);
        uint256 id = line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
        vm.warp(line.loanInfo(id).defaultableAt);
        vm.expectEmit(true, true, false, true, address(line));
        emit IBackedCreditLine.BackerHookFailed(agent, address(h), ICreditBacker.onDefault.selector);
        line.markDefault(id);
        assertEq(uint8(line.loanInfo(id).status), uint8(IAgentCreditLine.LoanStatus.Defaulted));
        vm.prank(owner);
        line.removeBacker(agent);
        assertEq(line.backerOf(agent), address(0));
    }

    /// Over a backing: principals told at defaults + amounts told at releases + line left = every line given.
    function testFuzz_backerAccountAddsUp(uint256 first, uint256 second, bool defaultIt) public {
        first = bound(first, 2e6, 5e6);
        second = bound(second, 1e6, first);
        _back(first);
        if (defaultIt) {
            vm.prank(owner);
            uint256 id = line.borrow(agent, 1e6, 7 days, owner, type(uint256).max);
            vm.warp(line.loanInfo(id).defaultableAt);
            line.markDefault(id);
        }
        (uint256 l,) = line.backedLine(agent);
        if (second <= l) _back(second);
        (l,) = line.backedLine(agent);
        assertEq(backer.standing(address(line), agent), l);
    }

    function test_canBorrowDoesNotReadSender() public {
        _back(5e6);
        bool a = backer.canBorrow(address(line), agent, 1e6, 7 days, 0, owner, owner, owner);
        vm.prank(stranger);
        bool b = backer.canBorrow(address(line), agent, 1e6, 7 days, 0, owner, owner, owner);
        assertEq(a, b);
        assertTrue(a);
    }

    function test_hooksOnlyFromLender() public {
        vm.expectRevert(LabCreditBacker.LabNotLender.selector);
        backer.onRelease(address(line), agent, 1, 2);
    }
}
