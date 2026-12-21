// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SeatV3Base} from "./SeatV3Base.sol";
import {MiraiPool} from "../../src/MiraiPool.sol";
import {SeatMarket} from "../../src/v3/SeatMarket.sol";
import {SeatVault2} from "../../src/v3/SeatVault2.sol";
import {SponsorBase} from "../../src/base/SponsorBase.sol";
import {Book, Rules, Totals, Stop, ISeatErrors} from "../../src/v3/SeatTypes.sol";
import {ISeatSeller} from "../../src/interfaces/ISeatSeller.sol";
import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";
import {Consent, Line, Loan, LoanStatus} from "../../src/MiraiTypes.sol";

contract SeatVault2Test is SeatV3Base {
    uint32 constant TERM = 10 days;

    // ---------------------------------------------------------------- the lock

    function test_lock_noBorrowAroundTheVault() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint64[4] memory terms = [uint64(1 days), 5 days, 10 days, 30 days];
        for (uint256 i; i < terms.length; ++i) {
            vm.prank(alice);
            vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
            pool.borrow(id, 5 * USD, terms[i], alice, type(uint256).max);
        }
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(id, 5 * USD, 1, alice, type(uint256).max);

        uint256 loanId = _draw(alice, id, 25 * USD, TERM);
        assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Open));
        // locked again right after the draw
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(id, 5 * USD, 1 days, alice, type(uint256).max);
        _assertVaultSound();
    }

    function test_lock_failedDrawLeavesItLocked() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.FeeTooHigh.selector);
        vault.draw(id, 25 * USD, TERM, alice, 0);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        vault.draw(id, 25 * USD, 0, alice, type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.BadTerm.selector);
        vault.draw(id, 25 * USD, TERM + 1, alice, type(uint256).max);
        _assertVaultSound();
    }

    function test_rearm_restoresLockAndHook() public {
        // a feeder may rewrite both; anyone puts them back
        address feeder = makeAddr("feeder");
        vm.prank(admin);
        vault.setFeeder(feeder, true);
        vm.startPrank(feeder);
        pool.setSponsorMaxTerm(vaultId, 10 days);
        pool.setSponsorHook(vaultId, feeder);
        vm.stopPrank();
        vault.rearm();
        _assertVaultSound();
    }

    // ---------------------------------------------------------------- open

    function test_open_needsFiveTimesWithoutHistory() public {
        address who = alice;
        uint256 id = _register(who);
        token.mint(who, 1_000e18);
        (Consent memory c, bytes memory sig) = _consent(alicePk, id, vaultId, 0);
        vm.startPrank(who);
        token.approve(address(vault), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(ISeatErrors.CannotDraw.selector, Stop.NotApproved));
        vault.open(id, 125e18, 25 * USD, c, sig);
        pool.setOperator(id, address(vault), true);
        vm.expectRevert(ISeatErrors.NotCovered.selector);
        vault.open(id, 124e18, 25 * USD, c, sig);
        vm.expectRevert(ISeatErrors.LineOutOfRange.selector);
        vault.open(id, 500e18, 20 * USD, c, sig);
        vm.expectRevert(ISeatErrors.LineOutOfRange.selector);
        vault.open(id, 500e18, 26 * USD, c, sig);
        vm.expectRevert(ISeatErrors.LineOutOfRange.selector);
        vault.open(id, 500e18, 55 * USD, c, sig);
        vault.open(id, 125e18, 25 * USD, c, sig);
        vm.stopPrank();
        Book memory b = vault.books(id);
        assertEq(b.owner, alice);
        assertEq(b.staked, 125e18);
        assertEq(pool.lines(id).delegatedIn, 25 * USD);
        _assertVaultSound();
    }

    function test_open_fourTimesAfterACalmWeek() public {
        _passDays(8, P1);
        (, bool calm, bool live) = market.lendingPrice();
        assertTrue(calm);
        assertTrue(live);
        uint256 id = _open(alicePk, 100e18, 25 * USD);
        assertEq(pool.lines(id).delegatedIn, 25 * USD);
    }

    function test_open_onlyTheAgentOwner_oncePerWeek() public {
        uint256 id = _open(alicePk, 250e18, 25 * USD);
        uint256 second = _register(alice);
        token.mint(alice, 250e18);
        (Consent memory c, bytes memory sig) = _consent(alicePk, second, vaultId, 0);
        vm.startPrank(alice);
        token.approve(address(vault), 250e18);
        pool.setOperator(second, address(vault), true);
        vm.expectRevert(ISeatErrors.Cooldown.selector);
        vault.open(second, 250e18, 25 * USD, c, sig);
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(SponsorBase.NotAgentOwner.selector);
        vault.open(id, 1, 25 * USD, c, sig);
        _passDays(7, P1);
        (c, sig) = _consent(alicePk, second, vaultId, 0);
        vm.prank(alice);
        vault.open(second, 250e18, 25 * USD, c, sig);
        assertEq(pool.lines(second).delegatedIn, 25 * USD);
    }

    function test_open_weekRoom() public {
        Rules memory r = vault.rules();
        r.weekOpen = uint64(60 * USD);
        vm.prank(admin);
        vault.setRules(r);
        _open(alicePk, 250e18, 50 * USD);
        address who = bob;
        uint256 id = _register(who);
        token.mint(who, 250e18);
        (Consent memory c, bytes memory sig) = _consent(bobPk, id, vaultId, 0);
        vm.startPrank(who);
        token.approve(address(vault), 250e18);
        pool.setOperator(id, address(vault), true);
        vm.expectRevert(ISeatErrors.NoRoom.selector);
        vault.open(id, 250e18, 25 * USD, c, sig);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- the price at every draw

    /// @dev The hole of the first version: open a line, let the price fall, borrow anyway.
    function test_draw_priceFellAfterOpening_nothingToRunWith() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        (uint256 can, Stop why) = _limitOf(id);
        assertEq(can, 50 * USD);
        assertEq(uint8(why), uint8(Stop.None));
        // the token loses 80%: $250 of stake is now $50 and covers $10, not $50
        _move(P1 / 5);
        (can, why) = _limitOf(id);
        assertEq(can, 10 * USD);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISeatErrors.OverLimit.selector, 10 * USD));
        vault.draw(id, 50 * USD, TERM, alice, type(uint256).max);
        // 95% down: not even the smallest loan
        _move(P1 / 20);
        (can,) = _limitOf(id);
        assertLt(can, 5 * USD);
    }

    function test_draw_liveCrashStopsAtOnce() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        _spot(P1 * 79 / 100); // no post yet
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.Price));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(ISeatErrors.CannotDraw.selector, Stop.Price));
        vault.draw(id, 5 * USD, TERM, alice, type(uint256).max);
        _spot(P1 * 81 / 100);
        (uint256 can,) = _limitOf(id);
        assertApproxEqAbs(can, 40_500_000, 10); // counted at the live price
    }

    function test_draw_pumpDoesNotRaiseTheStake() public {
        uint256 id = _open(alicePk, 125e18, 25 * USD);
        _spot(P1 * 10);
        (uint256 can,) = _limitOf(id);
        assertEq(can, 25 * USD);
        // even when the keeper follows it up, the week's low holds
        for (uint256 i = 1; i <= 5; ++i) {
            skip(6 minutes);
            _post(P1 * 3 ** i / 2 ** i);
        }
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.NothingToDo.selector);
        vault.raise(id);
        assertEq(pool.lines(id).delegatedIn, 25 * USD);
    }

    function test_draw_oldPriceStops() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        skip(2 hours + 1);
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.Price));
        _post(P1);
        (, why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.None));
    }

    function test_draw_onlyActors() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        vm.prank(bob);
        vm.expectRevert(ISeatErrors.NotAllowed.selector);
        vault.draw(id, 5 * USD, TERM, bob, type(uint256).max);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.NotAllowed.selector);
        vault.draw(id, 5 * USD, TERM, operator, type(uint256).max);
        // the agent's own wallet and an approved operator may
        address wallet = makeAddr("agentWallet");
        vm.prank(alice);
        registry.setAgentWallet(id, wallet);
        _draw(wallet, id, 5 * USD, TERM);
        address key = makeAddr("lineKey");
        vm.prank(alice);
        pool.setOperator(id, key, true);
        _draw(key, id, 5 * USD, TERM);
    }

    function test_draw_soldAgentStops() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        vm.prank(alice);
        registry.transferFrom(alice, bob, id);
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.OwnerChanged));
        vm.prank(bob);
        pool.setOperator(id, address(vault), true);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ISeatErrors.CannotDraw.selector, Stop.OwnerChanged));
        vault.draw(id, 5 * USD, TERM, bob, type(uint256).max);
        // the staker still gets the stake back
        vm.prank(alice);
        vault.requestRelease(id, 250e18);
        _passDays(7, P1);
        vm.prank(alice);
        vault.release(id);
        assertEq(token.balanceOf(alice), 250e18);
        assertFalse(pool.lines(id).active);
    }

    function test_draw_revokedApprovalStops() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        vm.prank(alice);
        pool.setOperator(id, address(vault), false);
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.NotApproved));
    }

    function test_draw_overdueAndTooMany() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 first = _draw(alice, id, 5 * USD, 1 days);
        _draw(alice, id, 5 * USD, TERM);
        _draw(alice, id, 5 * USD, TERM);
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.TooManyLoans));
        _passDays(2, P1);
        (, why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.Overdue));
        _repay(alice, first);
        // draw cleans up by itself, and the late loan was recorded: tier stays at 1, line untouched
        _draw(alice, id, 5 * USD, TERM);
        assertTrue(vault.loanRecorded(first));
        assertEq(vault.openLoansOf(id).length, 3);
        assertEq(vault.totals().principalOut, 15 * USD);
        _assertVaultSound();
    }

    function test_draw_thinMarketStops() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        // sqrt(token per ETH) = 44.7; L = 1e19 pays out 0.0236 ETH = $47 before a 20% fall, half of it is $23.6
        manager.setLiquidity(TOKEN_POOL, 1e19);
        (uint256 can, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.None));
        assertApproxEqRel(can, 23.59e6, 0.01e18);
        _draw(alice, id, 20 * USD, TERM);
        manager.setLiquidity(TOKEN_POOL, 5e18);
        (, why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.Depth));
    }

    // ---------------------------------------------------------------- growth, tiers, trimming

    function test_stakeGrowsLine_inSteps_withinTheWeek() public {
        uint256 id = _open(alicePk, 125e18, 25 * USD);
        token.mint(alice, 200e18);
        vm.startPrank(alice);
        token.approve(address(vault), 200e18);
        vault.stake(id, 30e18); // 155 -> covers 31 -> 30
        assertEq(pool.lines(id).delegatedIn, 30 * USD);
        vault.stake(id, 170e18); // covers 65, tier stops at 50
        assertEq(pool.lines(id).delegatedIn, 50 * USD);
        vm.stopPrank();
        (, uint256 room) = vault.weekRoom();
        assertEq(room, 475 * USD);
        _assertVaultSound();
    }

    function test_tiers_threeGoodLoansAndTwoWeeks() public {
        uint256 id = _open(alicePk, 600e18, 50 * USD);
        for (uint256 i; i < 3; ++i) {
            uint256 loanId = _draw(alice, id, 25 * USD, TERM);
            _passDays(7, P1);
            _repay(alice, loanId);
            if (i < 2) vault.recordLoan(loanId);
        }
        assertEq(vault.books(id).tier, 1);
        // the next draw records the third loan and moves the book up; the calm week makes it 4x
        _draw(alice, id, 25 * USD, TERM);
        assertEq(vault.books(id).tier, 2);
        assertEq(pool.lines(id).delegatedIn, 100 * USD);
        _assertVaultSound();
    }

    function test_trim_andRaiseAgain() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        vm.expectRevert(ISeatErrors.TooEarly.selector);
        vault.trim(id);
        _passDays(1, P1);
        vm.expectRevert(ISeatErrors.NothingToDo.selector);
        vault.trim(id);
        // a dump in the pool alone does not shrink anybody's line
        _spot(P1 / 4);
        vm.expectRevert(ISeatErrors.NothingToDo.selector);
        vault.trim(id);
        _move(P1 / 2);
        vault.trim(id); // 125 / 5 = 25
        assertEq(pool.lines(id).delegatedIn, 25 * USD);
        // unused for a month: down to $5, still open
        _passDays(30, P1 / 2);
        vault.trim(id);
        assertEq(pool.lines(id).delegatedIn, 5 * USD);
        vm.prank(alice);
        vault.raise(id); // calm week: 125 / 4 = 31 -> 30
        assertEq(pool.lines(id).delegatedIn, 30 * USD);
        _assertVaultSound();
    }

    // ---------------------------------------------------------------- release

    function test_release_stakeStopsCountingAtOnce() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 25 * USD, TERM);
        vm.prank(alice);
        vault.requestRelease(id, 125e18);
        (uint256 can, Stop why) = _limitOf(id);
        assertEq(can, 0);
        assertEq(uint8(why), uint8(Stop.Cover));
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.TooEarly.selector);
        vault.release(id);
        _passDays(7, P1);
        vm.prank(alice);
        vault.release(id);
        assertEq(token.balanceOf(alice), 125e18);
        // all of the rest: not while the loan is out
        vm.prank(alice);
        vault.requestRelease(id, 125e18);
        _passDays(7, P1);
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.NotCovered.selector);
        vault.release(id);
        _repay(alice, loanId);
        vm.prank(alice);
        vault.release(id);
        assertEq(token.balanceOf(alice), 250e18);
        assertFalse(vault.books(id).open);
        assertEq(vault.mayOpenAt(alice), block.timestamp + 30 days);
        _assertVaultSound();
    }

    function test_release_notWhenThePriceFell() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        _draw(alice, id, 25 * USD, TERM);
        vm.prank(alice);
        vault.requestRelease(id, 100e18);
        _passDays(6, P1);
        _move(P1 / 2);
        _passDays(1, P1 / 2);
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.NotCovered.selector);
        vault.release(id);
    }

    // ---------------------------------------------------------------- rescue

    function test_rescue_sellsSomeStakeAndRepays() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        vm.expectRevert(ISeatErrors.StakeIsFine.selector);
        vault.callStake(id);

        uint256 p = P1 * 38 / 100; // $95 of stake against $50.17
        _move(p);
        (uint256 value, uint256 owed, bool thin) = vault.health(id);
        assertApproxEqAbs(value, 95 * USD, 10);
        assertGt(owed, 50 * USD);
        assertTrue(thin);
        seller.setRate(p * 97 / 100);

        vm.prank(operator);
        vm.expectRevert(ISeatErrors.TooEarly.selector);
        vault.rescue(loanId, 140e18, 0);
        vault.callStake(id);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.TooEarly.selector);
        vault.rescue(loanId, 140e18, 0);
        skip(31 minutes);
        _post(p);
        vm.prank(bob);
        vm.expectRevert(ISeatErrors.NotAllowed.selector);
        vault.rescue(loanId, 140e18, 0);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.SoldTooMuch.selector);
        vault.rescue(loanId, 180e18, 0);
        vm.prank(operator);
        vm.expectRevert(bytes("floor"));
        vault.rescue(loanId, 130e18, 0); // $47.9: does not pay the loan
        vm.prank(operator);
        vault.rescue(loanId, 140e18, 0); // $51.6

        assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Repaid));
        Book memory b = vault.books(id);
        assertEq(b.staked, 110e18);
        assertEq(b.calledAt, 0);
        assertGt(b.fees, 1 * USD); // the change, and its share of the loan fee
        assertFalse(pool.isBlocked(id));
        assertEq(pool.agentRecord(id).repaidCount, 1);
        assertEq(vault.totals().principalOut, 0);
        vm.prank(alice);
        vault.claimFees(id);
        assertGt(usdg.balanceOf(alice), 51 * USD);
        _assertVaultSound();
    }

    function test_rescue_needsBothPricesDown() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        _draw(alice, id, 50 * USD, TERM);
        // only the pool: one trade
        _spot(P1 / 4);
        vm.expectRevert(ISeatErrors.StakeIsFine.selector);
        vault.callStake(id);
        // only the post: a wrong or stolen keeper
        _spot(P1);
        skip(6 minutes);
        _post(P1 / 4);
        vm.expectRevert(ISeatErrors.StakeIsFine.selector);
        vault.callStake(id);
    }

    function test_rescue_ownerAddsStakeInTime() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        _move(P1 * 38 / 100);
        vault.callStake(id);
        assertGt(vault.books(id).calledAt, 0);
        token.mint(alice, 100e18);
        vm.startPrank(alice);
        token.approve(address(vault), 100e18);
        vault.stake(id, 100e18);
        vm.stopPrank();
        assertEq(vault.books(id).calledAt, 0);
        skip(31 minutes);
        _post(P1 * 38 / 100);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.StakeIsFine.selector);
        vault.rescue(loanId, 140e18, 0);
    }

    function test_rescue_sellerCannotShortTheVault() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        uint256 p = P1 * 38 / 100;
        _move(p);
        vault.callStake(id);
        skip(31 minutes);
        _post(p);
        seller.setRate(p / 2);
        seller.setCheat(true);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.PriceTooLow.selector);
        vault.rescue(loanId, 140e18, 0);
    }

    // ---------------------------------------------------------------- default

    function _default(uint256 loanId) internal {
        Loan memory ln = pool.loans(loanId);
        vm.warp(uint256(ln.defaultableAt) + 1);
        pool.markDefault(loanId);
    }

    function test_default_vaultGetsItsMoneyBack_restBurns() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        uint256 backingBefore = pool.sponsorInfo(vaultId).backing;
        _default(loanId);

        // 75% taken, 25% back to the owner, agent blocked for good
        assertEq(token.balanceOf(alice), 62.5e18);
        Totals memory t = vault.totals();
        assertEq(t.seized, 187.5e18);
        assertEq(t.principalOut, 0);
        Loan memory ln = pool.loans(loanId);
        uint256 loss = uint256(ln.principal) + ln.fee;
        assertEq(t.lossToRecover, loss);
        assertTrue(pool.isBlocked(id));
        assertFalse(vault.books(id).open);

        vm.expectRevert(ISeatErrors.NothingToDo.selector);
        vault.burnSeized();
        _post(P1);
        vm.prank(operator);
        vm.expectRevert(ISeatErrors.SoldTooMuch.selector);
        vault.recover(100e18, 0);
        vm.prank(operator);
        vault.recover(51e18, 0);
        t = vault.totals();
        assertEq(t.lossToRecover, 0);
        // whole again, and the fee it paid the pool's only backer came back to it as well
        assertGe(pool.sponsorInfo(vaultId).backing, backingBefore);
        vault.burnSeized();
        assertEq(token.balanceOf(vault.DEAD()), 136.5e18);
        _assertVaultSound();
    }

    function test_default_cheapStake_takesMoreThanThreeQuarters() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        _default(loanId);
        assertEq(token.balanceOf(alice), 62.5e18);

        uint256 id2 = _openAfterPost(bobPk, 250e18, 50 * USD);
        uint256 loan2 = _draw(bob, id2, 50 * USD, TERM);
        // $75 of stake: 75% of it would bring $56 before slippage, the loss plus 20% is $60
        _move(P1 * 30 / 100);
        _default(loan2);
        assertApproxEqRel(token.balanceOf(bob), 49.3e18, 0.01e18);
        _assertVaultSound();
    }

    function _openAfterPost(uint256 pk, uint256 amount, uint256 line) internal returns (uint256) {
        Rules memory r = vault.rules();
        r.breakerFloor = uint64(1_000 * USD);
        vm.prank(admin);
        vault.setRules(r);
        _post(P1);
        return _open(pk, amount, line);
    }

    function test_default_twoLoans_oneAfterTheOther() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 first = _draw(alice, id, 25 * USD, 5 days);
        uint256 second = _draw(alice, id, 25 * USD, 10 days);
        _default(first);
        assertTrue(vault.books(id).open);
        assertEq(vault.totals().seized, 187.5e18);
        assertEq(token.balanceOf(alice), 0); // held while the second loan is open
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.finalize(id);
        (, Stop why) = _limitOf(id);
        assertEq(uint8(why), uint8(Stop.NoBook));
        _default(second);
        assertEq(token.balanceOf(alice), 62.5e18);
        assertEq(vault.totals().staked, 0);
        _assertVaultSound();
    }

    function test_default_secondLoanRepaid_finalize() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 first = _draw(alice, id, 25 * USD, 5 days);
        uint256 second = _draw(alice, id, 25 * USD, 10 days);
        _default(first);
        _repay(alice, second);
        vault.finalize(id);
        assertEq(token.balanceOf(alice), 62.5e18);
        vault.recordLoan(second);
        _assertVaultSound();
    }

    function test_default_breakerStopsLending_untilReset() public {
        uint256 a = _open(alicePk, 250e18, 50 * USD);
        uint256 b = _open(bobPk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, a, 50 * USD, TERM);
        _default(loanId);
        _post(P1);
        assertTrue(vault.breakerTripped());
        (, Stop why) = _limitOf(b);
        assertEq(uint8(why), uint8(Stop.Breaker));
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(ISeatErrors.CannotDraw.selector, Stop.Breaker));
        vault.draw(b, 5 * USD, TERM, bob, type(uint256).max);
        vm.prank(admin);
        vault.resetBreaker();
        _draw(bob, b, 5 * USD, TERM);
    }

    function test_default_breakerClearsWithTime() public {
        uint256 a = _open(alicePk, 250e18, 50 * USD);
        _default(_draw(alice, a, 50 * USD, TERM));
        assertTrue(vault.breakerTripped());
        skip(35 days);
        assertFalse(vault.breakerTripped());
    }

    function test_default_hookFailed_anyoneSettles() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        address feeder = makeAddr("feeder");
        vm.prank(admin);
        vault.setFeeder(feeder, true);
        address broken = address(new Reverts());
        vm.prank(feeder);
        pool.setSponsorHook(vaultId, broken);
        _default(loanId);
        // the owner cannot slip out before the default is settled
        vm.prank(alice);
        vault.requestRelease(id, 250e18);
        _passFrom(7 days);
        vm.prank(alice);
        vm.expectRevert(ISeatErrors.DefaultPending.selector);
        vault.release(id);
        vault.processDefault(loanId);
        assertEq(token.balanceOf(alice), 62.5e18);
        vault.processDefault(loanId); // once
        assertEq(vault.totals().seized, 187.5e18);
        vault.rearm();
        _assertVaultSound();
    }

    function _passFrom(uint256 t) internal {
        skip(t);
        _post(P1);
    }

    // ---------------------------------------------------------------- the old vault as a feeder

    /// @dev The fee splitter pays into the first seat vault for good. That vault can stake under the new one's
    ///      identity, cannot lend there, and the new vault keeps its lock.
    function test_feeder_oldVaultFundsTheNewOne() public {
        _fundVault(address(seatVault), 100 * USD);
        vm.prank(admin);
        vault.setFeeder(address(seatVault), true);
        vm.startPrank(admin);
        seatVault.setSponsorId(vaultId);
        seatVault.setOracle(IPriceOracle(address(new Reverts())));
        vm.stopPrank();
        vault.rearm();
        uint256 before = pool.sponsorInfo(vaultId).backing;
        _fundVault(address(seatVault), 40 * USD); // what the splitter's funder does
        assertApproxEqAbs(pool.sponsorInfo(vaultId).backing, before + 40 * USD, 2);
        _assertVaultSound();

        // nobody opens a line through the old vault any more
        uint256 id = _register(alice);
        platform.mint(alice, 1_000_000e18);
        (Consent memory c, bytes memory sig) = _consent(alicePk, id, vaultId, 0);
        vm.startPrank(alice);
        platform.approve(address(seatVault), type(uint256).max);
        vm.expectRevert(bytes4(keccak256("InsufficientStake()")));
        seatVault.open(id, 1_000_000e18, 25 * USD, c, sig);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- admin

    function test_admin_onlyOwner() public {
        Rules memory r = vault.rules();
        bytes4 err = bytes4(keccak256("OwnableUnauthorizedAccount(address)"));
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setRules(r);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setSeller(ISeatSeller(address(1)));
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setFeeder(alice, true);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.resetBreaker();
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setOperator(alice);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.withdrawBuffer(alice, 0);
        vm.stopPrank();
        vm.startPrank(admin);
        r.calmCoverBps = 14_999;
        vm.expectRevert(ISeatErrors.BadRules.selector);
        vault.setRules(r);
        r.calmCoverBps = 20_000; // the rescue mark must stay well under the cover
        vm.expectRevert(ISeatErrors.BadRules.selector);
        vault.setRules(r);
        vm.stopPrank();
    }

    function test_buffer_toPayoutOnly() public {
        uint256 id = _open(alicePk, 250e18, 50 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        skip(8 days);
        _repay(alice, loanId);
        vault.recordLoan(loanId);
        vm.expectRevert(ISeatErrors.AlreadyRecorded.selector);
        vault.recordLoan(loanId);
        uint256 buf = vault.totals().buffer;
        assertGt(buf, 0);
        vm.startPrank(admin);
        vm.expectRevert(SponsorBase.NotPayout.selector);
        vault.withdrawBuffer(alice, buf);
        vm.expectRevert(ISeatErrors.ExceedsBuffer.selector);
        vault.withdrawBuffer(safe, buf + 1);
        vault.withdrawBuffer(safe, buf);
        vm.stopPrank();
        assertEq(usdg.balanceOf(safe), buf);
        _assertVaultSound();
    }
}

contract Reverts {
    fallback() external {
        revert("no");
    }
}
