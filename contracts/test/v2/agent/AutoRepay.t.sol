// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AgentTestBase} from "./AgentTestBase.sol";
import {AutoRepay} from "../../../src/v2/agent/AutoRepay.sol";
import {AgentPausable} from "../../../src/v2/agent/AgentPausable.sol";
import {RepayWindow} from "../../../src/v2/agent/RepayWindow.sol";
import {IMiraiAgentPool} from "../../../src/v2/agent/interfaces/IMiraiAgentPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";

contract AutoRepayTest is AgentTestBase {
    uint256 internal agent;
    address internal wallet = makeAddr("agentWallet");

    function setUp() public override {
        super.setUp();
        agent = _agentWithLine(alicePk, 1_000 * USD);
        _setWallet(alice, agent, wallet);
    }

    // ---------------------------------------------------------------------------------------------
    // construction and plans
    // ---------------------------------------------------------------------------------------------

    function test_constructor_readsThePool_andBoundsTheWindow() public {
        assertEq(address(autoRepay.pool()), address(pool));
        assertEq(address(autoRepay.usdg()), address(usdg));
        assertEq(address(autoRepay.registry()), address(registry));
        assertEq(autoRepay.window(), WINDOW);
        assertEq(autoRepay.guardian(), guardian);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.BadWindow.selector, 30 minutes));
        new AutoRepay(ipool, guardian, 30 minutes);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.BadWindow.selector, 25 hours));
        new AutoRepay(ipool, guardian, 25 hours);
        vm.expectRevert(AgentPausable.ZeroGuardian.selector);
        new AutoRepay(ipool, address(0), WINDOW);
        vm.expectRevert(AutoRepay.ZeroAddress.selector);
        new AutoRepay(IMiraiAgentPool(address(0)), guardian, WINDOW);
    }

    function test_setOwnerPlan_onlyTheOwner_andSaneAmounts() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotAgentOwner.selector, agent, bob));
        autoRepay.setOwnerPlan(agent, 100 * USD, 400 * USD, false);

        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.BadAmounts.selector, 0, 400 * USD));
        autoRepay.setOwnerPlan(agent, 0, 400 * USD, false);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.BadAmounts.selector, 100 * USD, 50 * USD));
        autoRepay.setOwnerPlan(agent, 100 * USD, 50 * USD, false);
        autoRepay.setOwnerPlan(agent, 100 * USD, 400 * USD, true);
        vm.stopPrank();

        AutoRepay.Plan memory p = autoRepay.planOf(agent, AutoRepay.Source.Owner);
        assertEq(p.funder, alice);
        assertEq(p.owner, alice);
        assertEq(p.capPerLoan, 100 * USD);
        assertEq(p.budget, 400 * USD);
        assertTrue(p.late);
        assertTrue(p.on);
        assertEq(p.epoch, 1);
    }

    function test_setWalletPlan_onlyTheDeclaredWallet() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotAgentWallet.selector, agent, alice));
        autoRepay.setWalletPlan(agent, 100 * USD, 400 * USD, false);

        vm.prank(wallet);
        autoRepay.setWalletPlan(agent, 100 * USD, 400 * USD, false);
        AutoRepay.Plan memory p = autoRepay.planOf(agent, AutoRepay.Source.Wallet);
        assertEq(p.funder, wallet);
        assertEq(p.owner, alice);
    }

    /// @dev The unsafe case: a declared wallet that is the owner's own address would let the owner's account pay
    ///      every loan of the agent (a leaked key's too) without the owner marking any. It is refused.
    function test_setWalletPlan_refusesAWalletThatIsTheOwner() public {
        _setWallet(alice, agent, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.WalletIsOwner.selector, agent, alice));
        autoRepay.setWalletPlan(agent, 100 * USD, 400 * USD, false);
    }

    /// @dev Even a plan set while the wallet was distinct never pays once the owner declares itself as the wallet.
    function test_walletPlan_neverPaysAfterTheWalletBecomesTheOwner() public {
        _walletPlan(100 * USD, 400 * USD, false);
        uint256 loanId = _borrow(alice, agent, 50 * USD, 2 days);
        _setWallet(alice, agent, alice);
        _fund(alice, address(autoRepay), 1_000 * USD);
        vm.warp(block.timestamp + 2 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
    }

    function test_revoke_onlyTheFunder_andNeverHalted() public {
        _walletPlan(100 * USD, 400 * USD, false);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(AutoRepay.NoPlanToRevoke.selector, agent, AutoRepay.Source.Wallet, alice)
        );
        autoRepay.revoke(agent, AutoRepay.Source.Wallet);

        vm.prank(guardian);
        autoRepay.halt(uint64(block.timestamp + 1 days));
        vm.prank(wallet);
        autoRepay.revoke(agent, AutoRepay.Source.Wallet);
        assertFalse(autoRepay.planOf(agent, AutoRepay.Source.Wallet).on);
    }

    // ---------------------------------------------------------------------------------------------
    // run: the wallet plan
    // ---------------------------------------------------------------------------------------------

    function test_run_walletPlan_repaysInTheWindow_exactlyTheDue() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 due = _dueOf(loanId);

        vm.warp(block.timestamp + 10 days - WINDOW);
        uint256 walletBefore = usdg.balanceOf(wallet);
        uint256 keeperBefore = usdg.balanceOf(keeper);
        vm.prank(keeper);
        uint256 paid = autoRepay.run(loanId);

        assertEq(paid, due);
        assertEq(walletBefore - usdg.balanceOf(wallet), due);
        assertEq(usdg.balanceOf(keeper), keeperBefore);
        assertEq(usdg.balanceOf(address(autoRepay)), 0);
        assertEq(usdg.allowance(address(autoRepay), address(pool)), 0);
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        assertEq(pool.agentRecord(agent).lateCount, 0);
        assertEq(pool.agentRecord(agent).qualifiedRepaid, 1); // held >= 7 days
        assertEq(autoRepay.planOf(agent, AutoRepay.Source.Wallet).spent, due);
    }

    function test_run_tooEarly_thenOpens() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        uint256 opens = autoRepay.opensAt(loanId);
        assertEq(opens, block.timestamp + 3 days - WINDOW);

        vm.warp(opens - 1);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.TooEarly));
        autoRepay.run(loanId);
        assertEq(uint256(autoRepay.check(loanId).status), uint256(AutoRepay.Status.TooEarly));

        vm.warp(opens);
        assertEq(uint256(autoRepay.check(loanId).status), uint256(AutoRepay.Status.Ready));
        autoRepay.run(loanId);
    }

    function test_run_afterDue_onlyWithLate_andCountsLate() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        Loan memory ln = pool.loans(loanId);

        vm.warp(uint256(ln.dueAt) + 1);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.WindowClosed));
        autoRepay.run(loanId);

        _walletPlan(200 * USD, 1_000 * USD, true);
        autoRepay.run(loanId);
        assertEq(pool.agentRecord(agent).lateCount, 1);

        uint256 loan2 = _borrow(alice, agent, 100 * USD, 3 days);
        vm.warp(uint256(pool.loans(loan2).defaultableAt) + 1);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loan2, AutoRepay.Status.WindowClosed));
        autoRepay.run(loan2);
    }

    function test_run_capPerLoan_leavesBiggerLoansAlone() public {
        _walletPlan(50 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 50 * USD, 3 days); // due is 50 + fee > cap
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
    }

    function test_run_budget_boundsTheTotal() public {
        uint256 loan1 = _borrow(alice, agent, 100 * USD, 3 days);
        uint256 loan2 = _borrow(alice, agent, 100 * USD, 3 days);
        uint256 due = _dueOf(loan1);
        _walletPlan(110 * USD, due + 50 * USD, false);
        _fund(wallet, address(autoRepay), 1_000 * USD);
        vm.warp(block.timestamp + 3 days - 1 hours);
        autoRepay.run(loan1);
        // 50 USDG of budget left: short of the second loan's due
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.Shortfall.selector, loan2, due, 50 * USD));
        autoRepay.run(loan2);
    }

    function test_run_shortfall_revertsWithNothingMoved() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 0);
        _mint(wallet, 10 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.warp(block.timestamp + 3 days - 1 hours);
        uint256 due = _dueOf(loanId);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.Shortfall.selector, loanId, due, 10 * USD));
        autoRepay.run(loanId);
        assertEq(usdg.balanceOf(wallet), 10 * USD);
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Open));
    }

    function test_run_allowanceBoundsWhatIsPulled() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _mint(wallet, 500 * USD);
        vm.prank(wallet);
        usdg.approve(address(autoRepay), 20 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.warp(block.timestamp + 3 days - 1 hours);
        AutoRepay.Quote memory q = autoRepay.check(loanId);
        assertEq(uint256(q.status), uint256(AutoRepay.Status.Short));
        assertEq(q.fromWallet, 20 * USD);
    }

    function test_walletPlan_stopsWhenTheOwnerChanges() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        // bob declares the same wallet again: still a new epoch, and the plan was set under alice
        _setWallet(bob, agent, wallet);
        uint256 loanId = _borrow(bob, agent, 100 * USD, 3 days);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
    }

    /// @dev A wallet plan set under one key never pays loans after the owner rotated the wallet away and back, once
    ///      the change was seen (the keeper syncs on every wallet change).
    function test_walletPlan_rotatedAwayAndBack_staysOff() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        address other = makeAddr("otherKey");
        _setWallet(alice, agent, other);
        autoRepay.sync(agent);
        uint256 loanId = _borrow(other, agent, 100 * USD, 3 days);
        _setWallet(alice, agent, wallet);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
    }

    function test_walletPlan_neverPaysALoanTakenUnderAnEarlierOwner() public {
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days); // borrowerOwner = alice
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        _setWallet(bob, agent, wallet);
        vm.prank(wallet);
        autoRepay.setWalletPlan(agent, 200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
    }

    // ---------------------------------------------------------------------------------------------
    // run: the owner plan
    // ---------------------------------------------------------------------------------------------

    function test_ownerPlan_paysOnlyLoansTheOwnerCovered() public {
        _ownerPlan(200 * USD, 1_000 * USD);
        _fund(alice, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);

        vm.prank(alice);
        autoRepay.cover(loanId);
        uint256 due = _dueOf(loanId);
        uint256 before = usdg.balanceOf(alice);
        autoRepay.run(loanId);
        assertEq(before - usdg.balanceOf(alice), due);
    }

    /// @dev A leaked operator key borrows to itself: the loan is the agent's, under alice, but she never covered it,
    ///      so her account never pays it.
    function test_ownerPlan_leakedOperatorLoan_isNeverPaidFromTheOwner() public {
        address leaked = makeAddr("leakedOperator");
        vm.prank(alice);
        pool.setOperator(agent, leaked, true);
        _ownerPlan(500 * USD, 1_000 * USD);
        _fund(alice, address(autoRepay), 1_000 * USD);
        uint256 loanId = _borrow(leaked, agent, 400 * USD, 3 days);
        assertEq(pool.loans(loanId).borrowerOwner, alice);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
        assertEq(usdg.balanceOf(alice), 1_000 * USD);
    }

    function test_cover_onlyTheBorrowerOwner_onAnOpenLoan() public {
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotLoanOwner.selector, loanId, bob));
        autoRepay.cover(loanId);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.LoanNotOpen.selector, 999));
        autoRepay.cover(999);

        vm.prank(alice);
        autoRepay.cover(loanId);
        assertEq(autoRepay.coveredIn(loanId), 1);
        vm.prank(alice);
        autoRepay.uncover(loanId);
        assertEq(autoRepay.coveredIn(loanId), 0);

        // after a sale the former owner can no longer mark its old loan
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotAgentOwner.selector, agent, alice));
        autoRepay.cover(loanId);
    }

    /// @dev alice covers a loan, sells to bob, buys back: her old plan and her old mark are from an earlier epoch.
    function test_ownerPlan_saleAndBuyBack_oldPlanAndMarkStayOff() public {
        _ownerPlan(200 * USD, 1_000 * USD);
        _fund(alice, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.prank(alice);
        autoRepay.cover(loanId);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        autoRepay.sync(agent);
        vm.prank(bob);
        registry.transferFrom(bob, alice, agent);
        vm.warp(block.timestamp + 3 days - 1 hours);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
        // a fresh plan in the new epoch still needs a fresh mark
        _ownerPlan(200 * USD, 1_000 * USD);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.NotReady.selector, loanId, AutoRepay.Status.NoPlan));
        autoRepay.run(loanId);
        vm.prank(alice);
        autoRepay.cover(loanId);
        autoRepay.run(loanId);
    }

    function test_run_walletFirst_ownerPaysWhatIsMissing() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _ownerPlan(200 * USD, 1_000 * USD);
        _mint(wallet, 30 * USD);
        vm.prank(wallet);
        usdg.approve(address(autoRepay), type(uint256).max);
        _fund(alice, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        vm.prank(alice);
        autoRepay.cover(loanId);
        uint256 due = _dueOf(loanId);
        vm.warp(block.timestamp + 3 days - 1 hours);

        AutoRepay.Quote memory q = autoRepay.check(loanId);
        assertEq(q.fromWallet, 30 * USD);
        assertEq(q.fromOwner, due - 30 * USD);
        uint256 aliceBefore = usdg.balanceOf(alice);
        autoRepay.run(loanId);
        assertEq(usdg.balanceOf(wallet), 0);
        assertEq(aliceBefore - usdg.balanceOf(alice), due - 30 * USD);
        assertEq(usdg.balanceOf(address(autoRepay)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // halt, status, misc
    // ---------------------------------------------------------------------------------------------

    function test_halt_stopsRunOnly_boundedAndLiftsByItself() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        _fund(wallet, address(autoRepay), 500 * USD);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AgentPausable.NotGuardian.selector, bob));
        autoRepay.halt(uint64(block.timestamp + 1 days));
        vm.startPrank(guardian);
        vm.expectRevert(
            abi.encodeWithSelector(
                AgentPausable.HaltTooLong.selector, block.timestamp + 15 days, block.timestamp + 14 days
            )
        );
        autoRepay.halt(uint64(block.timestamp + 15 days));
        autoRepay.halt(uint64(block.timestamp + 3 days - 30 minutes));
        vm.stopPrank();

        vm.warp(block.timestamp + 3 days - 1 hours);
        uint64 until = autoRepay.haltedUntil();
        vm.expectRevert(abi.encodeWithSelector(AgentPausable.IsHalted.selector, until));
        autoRepay.run(loanId);
        assertEq(uint256(autoRepay.check(loanId).status), uint256(AutoRepay.Status.Halted));
        // plans can still be set while halted
        _walletPlan(200 * USD, 1_000 * USD, false);

        vm.warp(block.timestamp + 31 minutes);
        autoRepay.run(loanId);
    }

    function test_run_loanRepaidByHand_reverts() public {
        _walletPlan(200 * USD, 1_000 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 3 days);
        _repayByHand(alice, loanId);
        vm.expectRevert(abi.encodeWithSelector(AutoRepay.LoanNotOpen.selector, loanId));
        autoRepay.run(loanId);
        assertEq(uint256(autoRepay.check(loanId).status), uint256(AutoRepay.Status.NotOpen));
    }

    function test_epochsOf_reportsAPendingChange() public {
        autoRepay.sync(agent);
        (uint32 oe, uint32 pe, bool stale) = autoRepay.epochsOf(agent);
        assertEq(oe, 1);
        assertEq(pe, 1);
        assertFalse(stale);
        _setWallet(alice, agent, makeAddr("x"));
        (oe, pe, stale) = autoRepay.epochsOf(agent);
        assertEq(oe, 1);
        assertEq(pe, 2);
        assertTrue(stale);
    }

    // ---------------------------------------------------------------------------------------------
    // the window
    // ---------------------------------------------------------------------------------------------

    function test_window_rules() public pure {
        uint256 s = 1_000_000;
        uint256 q = 7 days;
        // short terms: the last 6 hours
        assertEq(RepayWindow.opensAt(s, s + 1 days, 6 hours, q), s + 18 hours);
        assertEq(RepayWindow.opensAt(s, s + 7 days, 6 hours, q), s + 7 days - 6 hours);
        // just over the qualifying hold: never before day 7, but at least 2 hours of on-time room
        assertEq(RepayWindow.opensAt(s, s + 7 days + 1 hours, 6 hours, q), s + 7 days + 1 hours - 2 hours);
        assertEq(RepayWindow.opensAt(s, s + 7 days + 3 hours, 6 hours, q), s + 7 days);
        // long terms: the last 6 hours (already past day 7)
        assertEq(RepayWindow.opensAt(s, s + 30 days, 6 hours, q), s + 30 days - 6 hours);
        // never in the first hour
        assertEq(RepayWindow.opensAt(s, s + 1 hours, 6 hours, q), s + 1 hours);
        assertEq(RepayWindow.opensAt(s, s + 3 hours, 6 hours, q), s + 1 hours);
    }

    function testFuzz_window_staysInsideTheLoan(uint256 start, uint256 term, uint256 window_, uint256 q) public pure {
        start = bound(start, 0, type(uint64).max);
        term = bound(term, 1 hours, 365 days);
        window_ = bound(window_, RepayWindow.MIN_WINDOW, RepayWindow.MAX_WINDOW);
        q = bound(q, 0, 30 days);
        uint256 o = RepayWindow.opensAt(start, start + term, window_, q);
        assertGe(o, start + RepayWindow.MIN_AGE);
        assertLe(o, start + term);
        assertGe(o, start + term - (term < window_ ? term : window_));
        // when it holds back for the score, it still leaves the minimum on-time room
        uint256 base = start + term - (term < window_ ? term : window_);
        uint256 aged = start + RepayWindow.MIN_AGE;
        if (term > RepayWindow.MIN_ON_TIME) {
            uint256 roomy = start + term - RepayWindow.MIN_ON_TIME;
            uint256 top = base > aged ? base : aged;
            if (roomy > top) top = roomy;
            assertLe(o, top);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // fuzz
    // ---------------------------------------------------------------------------------------------

    function testFuzz_run_pullsExactlyTheDue(uint256 amount, uint256 termHours, uint256 cash, uint256 lateBy)
        public
    {
        amount = bound(amount, 5 * USD, 500 * USD);
        termHours = bound(termHours, 24, 30 * 24);
        cash = bound(cash, 0, 2_000 * USD);
        _walletPlan(1_000 * USD, 100_000 * USD, true);
        _fund(wallet, address(autoRepay), cash);
        uint256 loanId = _borrow(alice, agent, amount, termHours * 1 hours);
        uint256 due = _dueOf(loanId);
        Loan memory ln = pool.loans(loanId);
        lateBy = bound(lateBy, 0, uint256(ln.defaultableAt) - autoRepay.opensAt(loanId));
        vm.warp(autoRepay.opensAt(loanId) + lateBy);

        uint256 before = usdg.balanceOf(wallet);
        if (cash < due) {
            vm.expectRevert(abi.encodeWithSelector(AutoRepay.Shortfall.selector, loanId, due, cash));
            autoRepay.run(loanId);
            assertEq(usdg.balanceOf(wallet), before);
        } else {
            uint256 paid = autoRepay.run(loanId);
            assertEq(paid, due);
            assertEq(before - usdg.balanceOf(wallet), due);
            assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        }
        assertEq(usdg.balanceOf(address(autoRepay)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    function _walletPlan(uint256 cap, uint256 budget, bool late) internal {
        vm.prank(wallet);
        autoRepay.setWalletPlan(agent, cap, budget, late);
    }

    function _ownerPlan(uint256 cap, uint256 budget) internal {
        vm.prank(alice);
        autoRepay.setOwnerPlan(agent, cap, budget, false);
    }
}
