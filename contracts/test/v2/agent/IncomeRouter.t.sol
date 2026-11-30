// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {IncomeRouter, IncomeBox} from "../../../src/v2/agent/IncomeRouter.sol";
import {AgentPausable} from "../../../src/v2/agent/AgentPausable.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";

contract IncomeRouterTest is AgentTestBase {
    uint256 internal agent;
    address internal box;
    address internal payout = makeAddr("alicePayout");
    address internal bobPayout = makeAddr("bobPayout");
    address internal client = makeAddr("x402Client");

    function setUp() public override {
        super.setUp();
        agent = _agentWithLine(alicePk, 1_000 * USD);
        box = router.boxOf(agent);
    }

    // ---------------------------------------------------------------------------------------------
    // the box
    // ---------------------------------------------------------------------------------------------

    function test_box_addressKnownBeforeDeploy_sameAfter() public {
        assertEq(box.code.length, 0);
        _income(25 * USD); // money can land before the box exists
        address created = router.createBox(agent);
        assertEq(created, box);
        assertGt(box.code.length, 0);
        assertTrue(router.isBox(box));
        assertEq(IncomeBox(box).router(), address(router));
        assertEq(usdg.balanceOf(box), 25 * USD);
        assertTrue(router.boxOf(agent + 1) != box);
        assertEq(router.BOX_CODE_HASH(), keccak256(type(IncomeBox).creationCode));
    }

    function test_box_obeysOnlyTheRouter_noEtherNoSignatures() public {
        router.createBox(agent);
        _income(10 * USD);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IncomeBox.NotRouter.selector, alice));
        IncomeBox(box).move(IERC20(address(usdg)), alice, 10 * USD);

        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = box.call{value: 1}("");
        assertFalse(ok);
        (ok,) = box.call(abi.encodeWithSignature("isValidSignature(bytes32,bytes)", bytes32(0), ""));
        assertFalse(ok);
    }

    // ---------------------------------------------------------------------------------------------
    // plans
    // ---------------------------------------------------------------------------------------------

    function test_enroll_onlyTheOwner_andSaneTerms() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NotAgentOwner.selector, agent, bob));
        router.enroll(agent, 5_000, payout, 500 * USD, false);

        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadShare.selector, 10_001));
        router.enroll(agent, 10_001, payout, 500 * USD, false);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadCap.selector, 0));
        router.enroll(agent, 5_000, payout, 0, false);
        address[5] memory bad = [address(0), address(router), address(pool), address(usdg), box];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadPayout.selector, bad[i]));
            router.enroll(agent, 5_000, bad[i], 500 * USD, false);
        }
        router.enroll(agent, 5_000, payout, 500 * USD, false);
        vm.stopPrank();

        (address p, uint16 share, bool early, bool on, uint32 epoch, uint64 cap) = router.planOf(agent, alice);
        assertEq(p, payout);
        assertEq(share, 5_000);
        assertFalse(early);
        assertTrue(on);
        assertEq(epoch, 1);
        assertEq(cap, 500 * USD);
    }

    function test_poke_needsAPlanOfTheCurrentOwner() public {
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NoPlan.selector, agent, alice));
        router.poke(agent, _none());
    }

    // ---------------------------------------------------------------------------------------------
    // split
    // ---------------------------------------------------------------------------------------------

    function test_poke_noLoan_forwardsEverything() public {
        _enroll(5_000, 500 * USD, false);
        _income(100 * USD);
        (uint256 arrived, uint256 put, uint256 forwarded, uint256 released) = router.poke(agent, _none());
        assertEq(arrived, 100 * USD);
        assertEq(put, 0);
        assertEq(forwarded, 100 * USD);
        assertEq(released, 0);
        assertEq(usdg.balanceOf(payout), 100 * USD);
        assertEq(usdg.balanceOf(box), 0);
        assertEq(usdg.balanceOf(address(router)), 0);
    }

    function test_poke_setsTheShareAside_untilTheLoanIsCovered() public {
        _enroll(5_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 due = _dueOf(loanId);

        _income(100 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(router.setAsideOf(agent, alice), 50 * USD);
        assertEq(usdg.balanceOf(payout), 50 * USD);

        _income(100 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(router.setAsideOf(agent, alice), 100 * USD);
        assertEq(usdg.balanceOf(payout), 100 * USD);

        // only what is still missing is set aside
        _income(40 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(router.setAsideOf(agent, alice), due);
        assertEq(usdg.balanceOf(payout), 240 * USD - due);

        // covered: everything new is forwarded
        _income(40 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(router.setAsideOf(agent, alice), due);
        assertEq(usdg.balanceOf(payout), 280 * USD - due);
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Open)); // not yet in its window

        IncomeRouter.Summary memory v = router.summary(agent);
        assertTrue(v.deployed);
        assertTrue(v.planOn);
        assertEq(v.balance, due);
        assertEq(v.setAsideTotal, due);
        assertEq(v.unswept, 0);
        assertEq(v.owner, alice);
    }

    function test_poke_repaysInTheWindow_thePoolSeesTheRouter() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 due = _dueOf(loanId);
        _income(150 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(usdg.balanceOf(payout), 150 * USD - due);

        vm.warp(router.opensAt(loanId) - 1);
        router.poke(agent, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Open));

        vm.warp(router.opensAt(loanId));
        vm.expectEmit(true, true, true, true, address(router));
        emit IncomeRepaid(loanId, agent, alice, due);
        router.poke(agent, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        assertEq(pool.agentRecord(agent).qualifiedRepaid, 1);
        assertEq(router.setAsideOf(agent, alice), 0);
        assertEq(usdg.balanceOf(box), 0);
        assertEq(usdg.balanceOf(address(router)), 0);
        assertEq(usdg.allowance(address(router), address(pool)), 0);
    }

    function test_early_repaysAsSoonAsCovered_afterTheFirstHour() public {
        _enroll(10_000, 500 * USD, true);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        _income(200 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Open));
        vm.warp(block.timestamp + 1 hours);
        router.poke(agent, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
    }

    function test_repayAlsoInTheGrace_untilADefaultIsMarked() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 2 days);
        vm.warp(uint256(pool.loans(loanId).dueAt) + 1 days);
        _income(200 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        assertEq(pool.agentRecord(agent).lateCount, 1);
    }

    function test_cap_excludesBiggerLoans() public {
        _enroll(10_000, 50 * USD, false);
        uint256 small = _borrow(alice, agent, 40 * USD, 3 days);
        uint256 big = _borrow(alice, agent, 300 * USD, 3 days);
        _income(500 * USD);
        router.poke(agent, _list2(small, big));
        assertEq(router.setAsideOf(agent, alice), _dueOf(small));
        assertEq(usdg.balanceOf(payout), 500 * USD - _dueOf(small));
    }

    function test_order_earliestDueFirst_andALaterLoanNeverTakesItsMoney() public {
        _enroll(10_000, 500 * USD, false);
        uint256 longer = _borrow(alice, agent, 100 * USD, 3 days);
        vm.warp(block.timestamp + 1 days);
        uint256 sooner = _borrow(alice, agent, 100 * USD, 1 days); // due 1 day from now, before `longer`
        uint256 dueSooner = _dueOf(sooner);
        _income(dueSooner); // covers exactly one
        router.poke(agent, _list2(longer, sooner));
        vm.warp(uint256(pool.loans(longer).dueAt) - 1 hours); // both windows open
        router.poke(agent, _list2(longer, sooner));
        assertEq(uint256(_statusOf(sooner)), uint256(LoanStatus.Repaid));
        assertEq(uint256(_statusOf(longer)), uint256(LoanStatus.Open));
    }

    function test_openLoanList_mustBeExactlyTheAgentsOpenLoans() public {
        _enroll(5_000, 500 * USD, false);
        uint256 l1 = _borrow(alice, agent, 20 * USD, 3 days);
        uint256 l2 = _borrow(alice, agent, 20 * USD, 3 days);
        uint256 otherAgent = _agentWithLine(bobPk, 100 * USD);
        uint256 foreign = _borrow(bob, otherAgent, 20 * USD, 3 days);

        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.WrongLoanCount.selector, agent, 1, 2));
        router.poke(agent, _list1(l1)); // hides l2
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadLoanList.selector, l1));
        router.poke(agent, _list2(l2, l1));
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadLoanList.selector, l1));
        router.poke(agent, _list2(l1, l1));
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadLoanList.selector, foreign));
        router.poke(agent, _list2(l1, foreign));
        _repayByHand(alice, l2);
        uint256 l3 = _borrow(alice, agent, 20 * USD, 3 days);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.BadLoanList.selector, l2));
        router.poke(agent, _list2(l1, l2)); // a closed loan
        router.poke(agent, _list2(l1, l3));
    }

    function test_loanRepaidByHand_theSetAsideIsReleased() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 due = _dueOf(loanId);
        _income(due);
        router.poke(agent, _list1(loanId));
        assertEq(usdg.balanceOf(payout), 0);
        _repayByHand(alice, loanId);
        (,,, uint256 released) = router.poke(agent, _none());
        assertEq(released, due);
        assertEq(usdg.balanceOf(payout), due);
        assertEq(router.setAsideOf(agent, alice), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // change of hands, leave, payout
    // ---------------------------------------------------------------------------------------------

    function test_changeOfHands_eachOwnersMoneyPaysOnlyItsOwnLoans() public {
        _enroll(10_000, 500 * USD, false);
        uint256 aliceLoan = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 aliceDue = _dueOf(aliceLoan);
        _income(aliceDue);
        router.poke(agent, _list1(aliceLoan));

        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        // alice's plan no longer counts; new income waits for bob's plan
        _income(30 * USD);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NoPlan.selector, agent, bob));
        router.poke(agent, _list1(aliceLoan));

        vm.prank(bob);
        router.enroll(agent, 10_000, bobPayout, 500 * USD, false);
        uint256 bobLoan = _borrow(bob, agent, 20 * USD, 10 days);
        router.poke(agent, _list2(aliceLoan, bobLoan));
        // bob's share of the 30 covers his loan; alice's set-aside is untouched
        assertEq(router.setAsideOf(agent, alice), aliceDue);
        assertEq(router.setAsideOf(agent, bob), _dueOf(bobLoan));
        assertEq(usdg.balanceOf(bobPayout), 30 * USD - _dueOf(bobLoan));

        // in the window, alice's money repays alice's loan (settle), bob's repays bob's (poke)
        vm.warp(router.opensAt(aliceLoan));
        router.settle(agent, alice, _list2(aliceLoan, bobLoan));
        assertEq(uint256(_statusOf(aliceLoan)), uint256(LoanStatus.Repaid));
        assertEq(uint256(_statusOf(bobLoan)), uint256(LoanStatus.Open));
        vm.warp(router.opensAt(bobLoan));
        router.poke(agent, _list1(bobLoan));
        assertEq(uint256(_statusOf(bobLoan)), uint256(LoanStatus.Repaid));
        assertEq(usdg.balanceOf(payout), 0);
        assertEq(usdg.balanceOf(box), 0);
    }

    function test_changeOfHands_formerOwnersSetAsideIsReleasedOnceItsLoansClose() public {
        _enroll(10_000, 500 * USD, false);
        uint256 aliceLoan = _borrow(alice, agent, 100 * USD, 10 days);
        uint256 aliceDue = _dueOf(aliceLoan);
        _income(aliceDue);
        router.poke(agent, _list1(aliceLoan));
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);

        // still owed: nothing to release
        assertEq(router.settle(agent, alice, _list1(aliceLoan)), 0);
        _repayByHand(alice, aliceLoan);
        assertEq(router.settle(agent, alice, _none()), aliceDue);
        assertEq(usdg.balanceOf(payout), aliceDue);
    }

    function test_leave_keepsTheSetAsideForItsLoans_thenReleases() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        _income(300 * USD);
        router.poke(agent, _list1(loanId));
        vm.prank(alice);
        router.leave(agent);
        _income(50 * USD);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NoPlan.selector, agent, alice));
        router.poke(agent, _list1(loanId));
        vm.warp(router.opensAt(loanId));
        router.settle(agent, alice, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Repaid));
        // the 50 that arrived after leaving waits in the box for a plan
        assertEq(usdg.balanceOf(box), 50 * USD);
    }

    function test_frozenPayout_pokeReverts_untilThePayoutMoves() public {
        _enroll(5_000, 500 * USD, false);
        _income(100 * USD);
        usdg.freeze(payout, true);
        vm.expectRevert();
        router.poke(agent, _none());
        address newPayout = makeAddr("newPayout");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NoPlan.selector, agent, bob));
        router.setPayout(agent, newPayout);
        vm.prank(alice);
        router.setPayout(agent, newPayout);
        router.poke(agent, _none());
        assertEq(usdg.balanceOf(newPayout), 100 * USD);
    }

    // ---------------------------------------------------------------------------------------------
    // seizure, halt, rescue
    // ---------------------------------------------------------------------------------------------

    function test_seizure_writesThePotDown_laterIncomeIsNewMoney() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        _income(60 * USD);
        router.poke(agent, _list1(loanId));
        usdg.seize(box, 20 * USD);
        assertEq(router.setAsideOf(agent, alice), 40 * USD);
        vm.expectEmit(true, false, false, true, address(router));
        emit WrittenDown(agent, 60 * USD, 40 * USD);
        router.sync(agent);
        _income(10 * USD);
        (uint256 arrived,,,) = router.poke(agent, _list1(loanId));
        assertEq(arrived, 10 * USD);
        assertEq(router.setAsideOf(agent, alice), 50 * USD);
    }

    function test_seizure_proRataAcrossOwners() public {
        _enroll(10_000, 500 * USD, false);
        uint256 aliceLoan = _borrow(alice, agent, 100 * USD, 10 days);
        _income(60 * USD);
        router.poke(agent, _list1(aliceLoan));
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        vm.prank(bob);
        router.enroll(agent, 10_000, bobPayout, 500 * USD, false);
        uint256 bobLoan = _borrow(bob, agent, 100 * USD, 10 days);
        _income(40 * USD);
        router.poke(agent, _list2(aliceLoan, bobLoan));
        assertEq(router.setAsideOf(agent, alice), 60 * USD);
        assertEq(router.setAsideOf(agent, bob), 40 * USD);

        usdg.seize(box, 50 * USD); // half
        router.sync(agent);
        assertEq(router.setAsideOf(agent, alice), 30 * USD);
        assertEq(router.setAsideOf(agent, bob), 20 * USD);
    }

    function test_seizure_toZero_voidsThePot_thenStartsFresh() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        _income(60 * USD);
        router.poke(agent, _list1(loanId));
        usdg.seize(box, 60 * USD);
        router.sync(agent);
        assertEq(router.setAsideOf(agent, alice), 0);
        (,, uint32 gen) = router.potOf(agent);
        assertEq(gen, 1);
        _income(30 * USD);
        router.poke(agent, _list1(loanId));
        assertEq(router.setAsideOf(agent, alice), 30 * USD);
    }

    function test_halt_stopsPoke_settleStillReleases() public {
        _enroll(10_000, 500 * USD, false);
        uint256 loanId = _borrow(alice, agent, 100 * USD, 10 days);
        _income(150 * USD);
        router.poke(agent, _list1(loanId));
        vm.prank(guardian);
        router.halt(uint64(block.timestamp + 14 days));
        uint64 until = router.haltedUntil();
        vm.expectRevert(abi.encodeWithSelector(AgentPausable.IsHalted.selector, until));
        router.poke(agent, _list1(loanId));

        // in the window but halted: settle repays nothing; the owner repays by hand, and settle releases
        vm.warp(router.opensAt(loanId));
        router.settle(agent, alice, _list1(loanId));
        assertEq(uint256(_statusOf(loanId)), uint256(LoanStatus.Open));
        _repayByHand(alice, loanId);
        uint256 setAside = router.setAsideOf(agent, alice);
        assertEq(router.settle(agent, alice, _none()), setAside);
    }

    function test_rescue_anyTokenButUsdg_toTheOwner() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        other.mint(box, 5e18);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NotAgentOwner.selector, agent, bob));
        router.rescue(agent, IERC20(address(other)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IncomeRouter.NotRescuable.selector, address(usdg)));
        router.rescue(agent, IERC20(address(usdg)));
        vm.prank(alice);
        router.rescue(agent, IERC20(address(other)));
        assertEq(other.balanceOf(alice), 5e18);
    }

    // ---------------------------------------------------------------------------------------------
    // fuzz
    // ---------------------------------------------------------------------------------------------

    function testFuzz_split_isExact(uint256 share, uint256 income, uint256 principal, uint256 before) public {
        share = bound(share, 0, 10_000);
        income = bound(income, 0, 10_000 * USD);
        principal = bound(principal, 5 * USD, 500 * USD);
        _enroll(share, 1_000 * USD, false);
        uint256 loanId = _borrow(alice, agent, principal, 10 days);
        uint256 due = _dueOf(loanId);
        before = bound(before, 0, due);
        if (before != 0) {
            _income(before);
            vm.prank(alice);
            router.enroll(agent, 10_000, payout, 1_000 * USD, false);
            router.poke(agent, _list1(loanId));
            vm.prank(alice);
            router.enroll(agent, share, payout, 1_000 * USD, false);
        }
        uint256 held = router.setAsideOf(agent, alice);
        assertEq(held, before);
        _income(income);
        (uint256 arrived, uint256 put, uint256 forwarded, uint256 released) = router.poke(agent, _list1(loanId));
        uint256 want = (income * share + 9_999) / 10_000;
        if (want > due - held) want = due - held;
        assertEq(arrived, income);
        assertEq(put, want);
        assertEq(forwarded, income - want);
        assertEq(released, 0);
        assertEq(router.setAsideOf(agent, alice), held + want);
        assertEq(usdg.balanceOf(box), held + want);
        assertEq(usdg.balanceOf(address(router)), 0);
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    event IncomeRepaid(uint256 indexed loanId, uint256 indexed agentId, address indexed owner, uint256 due);
    event WrittenDown(uint256 indexed agentId, uint256 from, uint256 to);

    function _enroll(uint256 share, uint256 cap, bool early) internal {
        vm.prank(alice);
        router.enroll(agent, share, payout, cap, early);
    }

    /// @dev An x402 client pays the agent's income address.
    function _income(uint256 amount) internal {
        _mint(client, amount);
        vm.prank(client);
        usdg.transfer(box, amount);
    }
}
