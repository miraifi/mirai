// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AgentTestBase} from "./AgentTestBase.sol";
import {AgentLease} from "../../../src/v2/agent/AgentLease.sol";
import {AgentPausable} from "../../../src/v2/agent/AgentPausable.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";

contract AgentLeaseTest is AgentTestBase {
    uint256 internal agent;
    address internal renterEoa;

    function setUp() public override {
        super.setUp();
        renterEoa = bob;
        agent = _agentWithLine(alicePk, 1_000 * USD);
        vm.prank(alice);
        registry.approve(address(lease), agent);
    }

    // ---------------------------------------------------------------------------------------------
    // list
    // ---------------------------------------------------------------------------------------------

    function test_list_escrowsTheAgent_andClearsItsWallet() public {
        _setWallet(alice, agent, makeAddr("hotKey"));
        vm.expectEmit(true, true, false, false, address(lease));
        emit AgentLease.AgentEscrowed(agent, alice);
        _list(_terms(0));
        assertEq(registry.ownerOf(agent), address(lease));
        assertEq(lease.escrowedOwnerOf(agent), alice);
        assertEq(registry.getAgentWallet(agent), address(0));
        // nobody but the lease can borrow on the line now: the former owner, its key and its operators are out
        vm.prank(alice);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.borrow(agent, 10 * USD, 2 days, alice, type(uint256).max);
    }

    function test_list_refusals() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotAgentOwner.selector, agent, bob));
        lease.list(agent, _terms(0));

        AgentLease.Terms memory t = _terms(0);
        t.minDays = 0;
        _expectBadTerms(t);
        t = _terms(0);
        t.maxDays = 91;
        _expectBadTerms(t);
        t = _terms(0);
        t.minDays = 10;
        t.maxDays = 9;
        _expectBadTerms(t);
        t = _terms(0);
        t.expiry = uint64(block.timestamp);
        _expectBadTerms(t);
        t = _terms(0);
        t.expiry = uint64(block.timestamp + 61 days);
        _expectBadTerms(t);
        t = _terms(0);
        t.dayPrice = uint96(USD / 2); // open listing under 1 USDG at its shortest term
        _expectBadTerms(t);
        t.renter = bob; // free or cheap is fine for one named renter
        t.dayPrice = 0;
        _list(t);
    }

    function test_list_refusesAnAgentWithAnOpenLoan() public {
        uint256 loanId = _borrow(alice, agent, 10 * USD, 2 days);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.LoansOpen.selector, agent, 1));
        lease.list(agent, _terms(0));
        _repayByHand(alice, loanId);
        _list(_terms(0));
    }

    function test_list_refusesABlockedAgent() public {
        // alice's other agent defaults: every agent she owns is blocked, so it cannot be laundered through a lease
        uint256 other = _agentWithLine(alicePk, 100 * USD);
        uint256 loanId = _borrow(alice, other, 50 * USD, 1 days);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1);
        pool.markDefault(loanId);
        assertTrue(pool.isBlocked(agent));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.AgentBlocked.selector, agent));
        lease.list(agent, _terms(0));
    }

    function test_list_refusesASponsorIdentity() public {
        vm.prank(sponsorEoa);
        registry.approve(address(lease), sponsorId);
        vm.prank(sponsorEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.IsSponsor.selector, sponsorId));
        lease.list(sponsorId, _terms(0));
    }

    function test_updateAndDelist_onlyTheOwner_onlyWhileIdle() public {
        _list(_terms(0));
        AgentLease.Terms memory t = _terms(0);
        t.dayPrice = uint96(7 * USD);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotListingOwner.selector, agent, bob));
        lease.updateListing(agent, t);
        vm.prank(alice);
        lease.updateListing(agent, t);
        assertEq(lease.listingOf(agent).dayPrice, 7 * USD);

        _fund(renterEoa, address(lease), 1_000 * USD);
        vm.prank(renterEoa);
        lease.rent(agent, 3, 21 * USD);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.Leased.selector, agent));
        lease.delist(agent);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.Leased.selector, agent));
        lease.updateListing(agent, t);

        vm.warp(block.timestamp + 3 days);
        lease.endLease(agent);
        vm.prank(alice);
        lease.delist(agent);
        assertEq(registry.ownerOf(agent), alice);
        assertEq(lease.escrowedOwnerOf(agent), address(0));
    }

    // ---------------------------------------------------------------------------------------------
    // rent and rent payouts
    // ---------------------------------------------------------------------------------------------

    function test_rent_pullsTheRent_andNamesTheUser() public {
        _list(_terms(0));
        uint256 start = block.timestamp;
        _rent(10, 0);
        assertEq(usdg.balanceOf(address(lease)), 50 * USD);
        assertEq(lease.userOf(agent), renterEoa);
        assertEq(lease.userExpires(agent), start + 10 days);
        AgentLease.Lease memory s = lease.leaseOf(agent);
        assertEq(s.renter, renterEoa);
        assertEq(s.days_, 10);
        vm.warp(start + 10 days);
        assertEq(lease.userOf(agent), address(0));
    }

    function test_rent_refusals() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotListed.selector, agent));
        lease.rent(agent, 3, type(uint256).max);

        AgentLease.Terms memory t = _terms(0);
        t.renter = makeAddr("named");
        t.minDays = 2;
        _list(t);
        _fund(bob, address(lease), 1_000 * USD);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotForYou.selector, bob));
        lease.rent(agent, 3, type(uint256).max);

        t.renter = address(0);
        vm.prank(alice);
        lease.updateListing(agent, t);
        vm.prank(alice);
        vm.expectRevert(AgentLease.SelfRent.selector);
        lease.rent(agent, 3, type(uint256).max);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.BadDays.selector, 1));
        lease.rent(agent, 1, type(uint256).max);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.BadDays.selector, 31));
        lease.rent(agent, 31, type(uint256).max);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.OverMaxTotal.selector, 15 * USD, 14 * USD));
        lease.rent(agent, 3, 14 * USD);

        vm.prank(bob);
        lease.rent(agent, 3, 15 * USD);
        address carol = makeAddr("carol");
        _fund(carol, address(lease), 100 * USD);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.Leased.selector, agent));
        lease.rent(agent, 3, type(uint256).max);

        vm.warp(block.timestamp + 31 days);
        lease.endLease(agent);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.ListingExpired.selector, agent));
        lease.rent(agent, 3, type(uint256).max);
    }

    function test_rent_refusesARenterThatDefaulted() public {
        uint256 bobAgent = _agentWithLine(bobPk, 100 * USD);
        uint256 loanId = _borrow(bob, bobAgent, 50 * USD, 1 days);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1);
        pool.markDefault(loanId);
        _list(_terms(0));
        _fund(bob, address(lease), 1_000 * USD);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.RenterDefaulted.selector, bob));
        lease.rent(agent, 3, type(uint256).max);
    }

    function test_claimRent_payTheDaysThatEnded() public {
        _list(_terms(0));
        _rent(10, 0);
        assertEq(lease.claimRent(agent), 0);
        vm.warp(block.timestamp + 2 days + 12 hours);
        assertEq(lease.claimable(agent), 10 * USD);
        vm.prank(keeper);
        assertEq(lease.claimRent(agent), 10 * USD);
        assertEq(usdg.balanceOf(alice), 10 * USD);
        assertEq(lease.claimRent(agent), 0);
        vm.warp(block.timestamp + 30 days);
        assertEq(lease.claimRent(agent), 40 * USD);
    }

    // ---------------------------------------------------------------------------------------------
    // end rules
    // ---------------------------------------------------------------------------------------------

    function test_end_byRenter_paysTheDayUnderWay() public {
        _list(_terms(0));
        _rent(30, 0);
        vm.warp(block.timestamp + 9 days + 12 hours);
        (uint256 byRenter, uint256 byOwner) = lease.refundsOf(agent);
        assertEq(byRenter, 100 * USD);
        assertEq(byOwner, 105 * USD);
        vm.expectEmit(true, true, true, true, address(lease));
        emit AgentLease.LeaseEnded(agent, alice, renterEoa, renterEoa, AgentLease.EndKind.ByRenter, 50 * USD, 100 * USD);
        vm.prank(renterEoa);
        lease.endLease(agent);
        assertEq(usdg.balanceOf(alice), 50 * USD);
        assertEq(usdg.balanceOf(renterEoa), 1_000 * USD - 150 * USD + 100 * USD);
        assertEq(usdg.balanceOf(address(lease)), 0);
        // the agent stays listed and escrowed
        assertEq(registry.ownerOf(agent), address(lease));
        assertEq(lease.listingOf(agent).owner, alice);
    }

    function test_end_byOwner_givesTheDayBack_andTakesTheAgentHome() public {
        _list(_terms(0));
        _rent(30, 0);
        vm.warp(block.timestamp + 9 days + 12 hours);
        vm.prank(alice);
        lease.endLease(agent);
        assertEq(usdg.balanceOf(alice), 45 * USD);
        assertEq(usdg.balanceOf(renterEoa), 1_000 * USD - 150 * USD + 105 * USD);
        assertEq(registry.ownerOf(agent), alice);
        assertEq(lease.listingOf(agent).owner, address(0));
    }

    function test_end_atItsDate_byAnyone_ownerGetsEveryDay() public {
        _list(_terms(0));
        _rent(4, 0);
        vm.warp(block.timestamp + 1 days);
        lease.claimRent(agent);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.CannotEnd.selector, keeper));
        lease.endLease(agent);
        vm.warp(block.timestamp + 3 days);
        vm.prank(keeper);
        lease.endLease(agent);
        assertEq(usdg.balanceOf(alice), 20 * USD);
        assertEq(usdg.balanceOf(address(lease)), 0);
        // it can be rented again while the listing stands
        _rent(2, 0);
        assertEq(lease.userOf(agent), renterEoa);
    }

    function test_end_renterAtSecondZero_paysOneDay() public {
        _list(_terms(0));
        _rent(5, 0);
        vm.prank(renterEoa);
        lease.endLease(agent);
        assertEq(usdg.balanceOf(alice), 5 * USD);
    }

    function testFuzz_end_splitsTheRentExactly(uint256 days_, uint256 elapsed, uint256 who) public {
        days_ = bound(days_, 1, 30);
        _list(_terms(0));
        _rent(days_, 0);
        uint256 total = days_ * 5 * USD;
        elapsed = bound(elapsed, 0, days_ * 1 days + 2 days);
        vm.warp(block.timestamp + elapsed);
        uint256 renterBefore = usdg.balanceOf(renterEoa);
        uint256 ended = elapsed / 1 days;
        if (ended > days_) ended = days_;
        uint256 expectOwnerDays;
        if (elapsed >= days_ * 1 days) {
            vm.prank(keeper);
            expectOwnerDays = days_;
        } else if (who % 2 == 0) {
            vm.prank(renterEoa);
            expectOwnerDays = ended + 1 > days_ ? days_ : ended + 1;
        } else {
            vm.prank(alice);
            expectOwnerDays = ended;
        }
        lease.endLease(agent);
        assertEq(usdg.balanceOf(alice), expectOwnerDays * 5 * USD);
        assertEq(usdg.balanceOf(alice) + usdg.balanceOf(renterEoa) - renterBefore, total);
        assertEq(usdg.balanceOf(address(lease)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // renter borrowing against the deposit
    // ---------------------------------------------------------------------------------------------

    function test_leaseBorrow_againstTheDeposit() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        assertEq(usdg.balanceOf(address(lease)), 250 * USD);

        address payTo = makeAddr("renterPayTo");
        vm.prank(renterEoa);
        uint256 loanId = lease.leaseBorrow(agent, 100 * USD, 5 days, payTo, type(uint256).max);
        assertEq(usdg.balanceOf(payTo), 100 * USD);
        Loan memory ln = pool.loans(loanId);
        assertEq(ln.borrowerOwner, address(lease));
        uint256 due = _dueOf(loanId);
        assertEq(lease.leaseOf(agent).openDue, due);
        assertEq(lease.leaseLoansOf(agent).length, 1);

        // the dues may not pass the deposit
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.OverDeposit.selector, due + _quoteDue(100 * USD, 5 days), 200 * USD));
        lease.leaseBorrow(agent, 100 * USD, 5 days, payTo, type(uint256).max);
        // no loan may outlive the lease
        vm.prank(renterEoa);
        vm.expectRevert(
            abi.encodeWithSelector(AgentLease.LoanOutlivesLease.selector, block.timestamp + 11 days, block.timestamp + 10 days)
        );
        lease.leaseBorrow(agent, 10 * USD, 11 days, payTo, type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotRenter.selector, alice));
        lease.leaseBorrow(agent, 10 * USD, 1 days, alice, type(uint256).max);
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.BadRecipient.selector, address(lease)));
        lease.leaseBorrow(agent, 10 * USD, 1 days, address(lease), type(uint256).max);
    }

    /// @dev An owner that defaults elsewhere after listing cannot have a renter borrow through the escrow, and a
    ///      renter with a default cannot borrow either.
    function test_leaseBorrow_refusedOnceTheOwnerOrRenterDefaulted() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        uint256 other = _agentWithLine(alicePk, 100 * USD);
        uint256 loanId = _borrow(alice, other, 50 * USD, 1 days);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1);
        pool.markDefault(loanId);
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.OwnerDefaulted.selector, alice));
        lease.leaseBorrow(agent, 10 * USD, 1 days, renterEoa, type(uint256).max);
    }

    function test_leaseBorrow_refusedForARenterThatDefaulted() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        uint256 bobAgent = _agentWithLine(bobPk, 100 * USD);
        uint256 loanId = _borrow(bob, bobAgent, 50 * USD, 1 days);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1);
        pool.markDefault(loanId);
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.RenterDefaulted.selector, renterEoa));
        lease.leaseBorrow(agent, 10 * USD, 1 days, renterEoa, type(uint256).max);
    }

    function test_leaseBorrow_offWithoutABorrowCap() public {
        _list(_terms(0));
        _rent(10, 0);
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.BorrowingOff.selector, agent));
        lease.leaseBorrow(agent, 10 * USD, 1 days, renterEoa, type(uint256).max);
    }

    function test_settleLoan_fromTheDeposit_inItsLastHours() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        vm.prank(renterEoa);
        uint256 loanId = lease.leaseBorrow(agent, 100 * USD, 5 days, renterEoa, type(uint256).max);
        uint256 due = _dueOf(loanId);
        uint256 dueAt = pool.loans(loanId).dueAt;
        vm.expectRevert(abi.encodeWithSelector(AgentLease.TooEarly.selector, loanId, dueAt - 6 hours));
        lease.settleLoan(agent, loanId);

        vm.warp(dueAt - 6 hours);
        vm.prank(keeper);
        lease.settleLoan(agent, loanId);
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        assertEq(pool.agentRecord(agent).lateCount, 0);
        AgentLease.Lease memory s = lease.leaseOf(agent);
        assertEq(s.deposit, 200 * USD - due);
        assertEq(s.openDue, 0);
        assertEq(lease.leaseLoansOf(agent).length, 0);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NotLeaseLoan.selector, agent, loanId));
        lease.settleLoan(agent, loanId);
    }

    function test_settleLoan_repaidByTheRenter_keepsTheDeposit() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        vm.prank(renterEoa);
        uint256 loanId = lease.leaseBorrow(agent, 100 * USD, 5 days, renterEoa, type(uint256).max);
        _repayByHand(renterEoa, loanId);
        lease.settleLoan(agent, loanId);
        assertEq(lease.leaseOf(agent).deposit, 200 * USD);
        assertEq(lease.leaseOf(agent).openDue, 0);
    }

    function test_end_repaysOpenRenterLoans_soNoLoanIsLeftOpen() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        vm.startPrank(renterEoa);
        uint256 l1 = lease.leaseBorrow(agent, 60 * USD, 3 days, renterEoa, type(uint256).max);
        uint256 l2 = lease.leaseBorrow(agent, 60 * USD, 8 days, renterEoa, type(uint256).max);
        vm.stopPrank();
        uint256 dues = _dueOf(l1) + _dueOf(l2);
        vm.warp(block.timestamp + 1 days + 1 hours);
        uint256 renterBefore = usdg.balanceOf(renterEoa);
        vm.prank(alice);
        lease.endLease(agent); // the owner ends early
        assertEq(uint256(_statusOf(l1)), uint256(LoanStatus.Repaid));
        assertEq(uint256(_statusOf(l2)), uint256(LoanStatus.Repaid));
        assertEq(pool.agentRecord(agent).openLoans, 0);
        assertEq(usdg.balanceOf(renterEoa) - renterBefore, 9 * 5 * USD + 200 * USD - dues);
        assertEq(registry.ownerOf(agent), alice);
        assertEq(usdg.balanceOf(address(lease)), 0);
    }

    /// @dev If nobody repays a renter loan, it defaults; the deposit then goes to the sponsor that bore the loss and
    ///      the lease ends for anyone as broken.
    function test_defaultedRenterLoan_depositGoesToTheSponsor() public {
        _list(_terms(200 * USD));
        _rent(10, 200 * USD);
        vm.prank(renterEoa);
        uint256 loanId = lease.leaseBorrow(agent, 100 * USD, 2 days, renterEoa, type(uint256).max);
        uint256 due = _dueOf(loanId);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1);
        pool.markDefault(loanId);
        assertTrue(pool.agentRecord(agent).defaulted);

        uint256 sponsorBefore = usdg.balanceOf(sponsorEoa);
        uint256 renterBefore = usdg.balanceOf(renterEoa);
        vm.prank(keeper);
        lease.endLease(agent);
        assertEq(usdg.balanceOf(sponsorEoa) - sponsorBefore, due);
        // broken: the owner gets the days ended (5), the renter the rest and the deposit left
        assertEq(usdg.balanceOf(alice), 25 * USD);
        assertEq(usdg.balanceOf(renterEoa) - renterBefore, 25 * USD + 200 * USD - due);
        assertEq(usdg.balanceOf(address(lease)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // frozen addresses, halt
    // ---------------------------------------------------------------------------------------------

    function test_frozenRenter_neverBlocksTheEnd_refundWaitsInOwed() public {
        _list(_terms(0));
        _rent(10, 0);
        usdg.freeze(renterEoa, true);
        vm.warp(block.timestamp + 2 days + 1);
        vm.prank(alice);
        lease.endLease(agent);
        assertEq(registry.ownerOf(agent), alice);
        assertEq(lease.owed(renterEoa), 40 * USD);
        assertEq(lease.totalOwed(), 40 * USD);
        vm.expectRevert();
        lease.withdraw(renterEoa);
        usdg.freeze(renterEoa, false);
        vm.prank(keeper);
        lease.withdraw(renterEoa);
        assertEq(lease.owed(renterEoa), 0);
        assertEq(usdg.balanceOf(address(lease)), 0);
        vm.expectRevert(abi.encodeWithSelector(AgentLease.NothingOwed.selector, renterEoa));
        lease.withdraw(renterEoa);
    }

    function test_frozenOwner_claimWaitsInOwed() public {
        _list(_terms(0));
        _rent(10, 0);
        usdg.freeze(alice, true);
        vm.warp(block.timestamp + 3 days);
        lease.claimRent(agent);
        assertEq(lease.owed(alice), 15 * USD);
    }

    function test_halt_stopsNewBusinessOnly() public {
        _list(_terms(0));
        _rent(10, 0);
        vm.prank(guardian);
        lease.halt(uint64(block.timestamp + 7 days));
        uint64 until = lease.haltedUntil();

        uint256 other = _agentWithLine(alicePk, 100 * USD);
        vm.prank(alice);
        registry.approve(address(lease), other);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AgentPausable.IsHalted.selector, until));
        lease.list(other, _terms(0));
        vm.prank(renterEoa);
        vm.expectRevert(abi.encodeWithSelector(AgentPausable.IsHalted.selector, until));
        lease.leaseBorrow(agent, 10 * USD, 1 days, renterEoa, type(uint256).max);

        vm.warp(block.timestamp + 2 days);
        lease.claimRent(agent);
        vm.prank(renterEoa);
        lease.endLease(agent);
        vm.prank(alice);
        lease.delist(agent);
        assertEq(registry.ownerOf(agent), alice);
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    function _terms(uint256 borrowCap) internal view returns (AgentLease.Terms memory) {
        return AgentLease.Terms({
            dayPrice: uint96(5 * USD),
            minDays: 1,
            maxDays: 30,
            expiry: uint64(block.timestamp + 30 days),
            renter: address(0),
            borrowCap: uint96(borrowCap)
        });
    }

    function _list(AgentLease.Terms memory t) internal {
        vm.prank(alice);
        lease.list(agent, t);
    }

    function _rent(uint256 days_, uint256 deposit) internal {
        if (usdg.balanceOf(renterEoa) == 0) _fund(renterEoa, address(lease), 1_000 * USD);
        vm.prank(renterEoa);
        lease.rent(agent, days_, days_ * 5 * USD + deposit);
    }

    function _expectBadTerms(AgentLease.Terms memory t) internal {
        vm.prank(alice);
        vm.expectRevert(AgentLease.BadTerms.selector);
        lease.list(agent, t);
    }

    function _quoteDue(uint256 amount, uint256 term) internal pure returns (uint256) {
        // 1% per 30 days, rounded up, no premium
        return amount + (amount * 100 * term + 10_000 * 30 days - 1) / (10_000 * 30 days);
    }
}
