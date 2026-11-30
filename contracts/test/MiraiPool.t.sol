// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {Params, Consent, Loan, LoanStatus, Line, AgentRecord, SponsorView} from "../src/MiraiTypes.sol";
import {HookSponsor} from "./mocks/HookSponsor.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";

contract MiraiPoolTest is MiraiTestBase {
    uint256 internal sponsorId;
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        sponsorId = _enroll(sponsorEoa, 1_000 * USD);
        agentId = _register(alice);
    }

    uint256 internal markA;
    uint256 internal markS;

    function _mark() internal {
        (markA, markS) = _snap();
    }

    function _assertPriceNotBelowMark() internal view {
        (uint256 a, uint256 s) = _snap();
        assertTrue(_priceNotBelow(a, s, markA, markS), "share price fell");
    }

    function _line(uint256 amount) internal {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, amount, 0);
    }

    // =============================================================================================
    // Lenders
    // =============================================================================================

    function test_deposit_firstDepositMintsWithOffset() public {
        uint256 a = 1_000 * USD;
        // a fresh pool: shares = assets * (S + 1e6) / (A + 1)
        MiraiPool fresh = new MiraiPool(usdg, IIdentityRegistry(address(registry)), admin);
        _mint(lender, a);
        vm.startPrank(lender);
        usdg.approve(address(fresh), a);
        vm.expectEmit(true, true, false, true, address(fresh));
        emit MiraiPool.Deposited(lender, lender, a, a * 1e6);
        uint256 shares = fresh.deposit(a, lender, 0);
        vm.stopPrank();
        assertEq(shares, a * 1e6);
        assertEq(fresh.sharesOf(lender), shares);
        assertEq(fresh.totalAssets(), a);
        assertEq(fresh.sharePrice(), 1e6);
        assertEq(fresh.lastDepositAt(lender), block.timestamp);
    }

    function test_deposit_toReceiver() public {
        _mint(lender, 100 * USD);
        vm.startPrank(lender);
        usdg.approve(address(pool), 100 * USD);
        uint256 shares = pool.deposit(100 * USD, lender2, 0);
        vm.stopPrank();
        assertEq(pool.sharesOf(lender2), shares);
        assertEq(pool.sharesOf(lender), 0);
        assertEq(pool.lastDepositAt(lender2), block.timestamp);
    }

    function test_deposit_reverts() public {
        _mint(lender, 100 * USD);
        vm.startPrank(lender);
        usdg.approve(address(pool), type(uint256).max);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.deposit(0, lender, 0);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.deposit(1, address(0), 0);
        vm.expectRevert(MiraiPool.Slippage.selector);
        pool.deposit(100 * USD, lender, type(uint256).max);
        vm.stopPrank();

        vm.prank(admin);
        pool.pause();
        vm.prank(lender);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.deposit(1, lender, 0);
    }

    function test_withdraw_afterWindow_noFee() public {
        uint256 shares = _deposit(lender, 1_000 * USD);
        vm.warp(block.timestamp + 7 days);
        uint256 expected = pool.convertToAssets(shares);
        vm.prank(lender);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.Withdrawn(lender, lender2, expected, shares, 0);
        uint256 out = pool.withdraw(shares, lender2, 0);
        assertEq(out, expected);
        assertEq(usdg.balanceOf(lender2), expected);
        assertEq(pool.sharesOf(lender), 0);
    }

    function test_withdraw_earlyExitFee_staysInPool() public {
        uint256 shares = _deposit(lender, 1_000 * USD);
        (uint256 a0, uint256 s0) = _snap();
        vm.warp(block.timestamp + 7 days - 1);
        uint256 gross = pool.convertToAssets(shares / 2);
        uint256 fee = Math.mulDiv(gross, 50, 10_000, Math.Rounding.Ceil);
        vm.prank(lender);
        uint256 out = pool.withdraw(shares / 2, lender, 0);
        assertEq(out, gross - fee);
        assertEq(fee, 2_500_000); // 0.5% of $500
        (uint256 a1, uint256 s1) = _snap();
        assertGt(pool.convertToAssets(shares / 2), gross, "fee lifted the price for those who stay");
        assertTrue(_priceNotBelow(a1, s1, a0, s0));
    }

    function test_withdraw_windowFollowsReceiversLastDeposit() public {
        uint256 shares = _deposit(lender, 100 * USD);
        vm.warp(block.timestamp + 8 days);
        // someone deposits for lender again: the window restarts for lender
        _mint(lender2, 10 * USD);
        vm.startPrank(lender2);
        usdg.approve(address(pool), 10 * USD);
        pool.deposit(10 * USD, lender, 0);
        vm.stopPrank();
        vm.prank(lender);
        vm.recordLogs();
        pool.withdraw(shares, lender, 0);
        // fee charged
        assertLt(usdg.balanceOf(lender), 100 * USD);
    }

    function test_withdraw_reverts() public {
        uint256 shares = _deposit(lender, 100 * USD);
        vm.startPrank(lender);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.withdraw(0, lender, 0);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.withdraw(shares, address(0), 0);
        vm.expectRevert(MiraiPool.InsufficientShares.selector);
        pool.withdraw(shares + 1, lender, 0);
        vm.expectRevert(MiraiPool.Slippage.selector);
        pool.withdraw(shares, lender, 100 * USD); // fee makes it < 100
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.withdraw(1, lender, 0); // dust share rounds to 0 assets
        vm.stopPrank();
    }

    function test_withdraw_worksWhilePaused_andNeverWaitsForLoans() public {
        uint256 shares = _deposit(lender, 1_000 * USD);
        _line(900 * USD);
        _borrow(alice, agentId, 500 * USD, 30 days);
        vm.prank(admin);
        pool.pause();
        vm.warp(block.timestamp + 8 days);
        vm.prank(lender);
        uint256 out = pool.withdraw(shares, lender, 0);
        assertEq(out, 1_000 * USD);
    }

    // =============================================================================================
    // Root sponsors
    // =============================================================================================

    function test_enrollRoot_success() public {
        uint256 id = _register(bob);
        _mint(bob, 50 * USD);
        vm.startPrank(bob);
        usdg.approve(address(pool), 50 * USD);
        uint256 expectedShares = pool.convertToShares(50 * USD);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.RootEnrolled(id, bob, 50 * USD, expectedShares);
        pool.enrollRoot(id, 50 * USD);
        vm.stopPrank();
        SponsorView memory v = pool.sponsorInfo(id);
        assertTrue(v.enrolled);
        assertEq(v.owner, bob);
        assertEq(v.shares, expectedShares);
        assertEq(v.backing, 50 * USD);
        assertEq(v.free, 50 * USD);
        assertEq(v.enrolledAt, block.timestamp);
    }

    function test_enrollRoot_reverts() public {
        uint256 id = _register(bob);
        _mint(bob, 100 * USD);
        vm.prank(bob);
        usdg.approve(address(pool), type(uint256).max);

        vm.prank(alice);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.enrollRoot(id, 50 * USD);

        vm.startPrank(bob);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.enrollRoot(id, 0);
        vm.expectRevert(MiraiPool.BelowMinStake.selector);
        pool.enrollRoot(id, 10 * USD - 1);
        pool.enrollRoot(id, 10 * USD);
        vm.expectRevert(MiraiPool.AlreadyEnrolled.selector);
        pool.enrollRoot(id, 10 * USD);
        vm.stopPrank();

        uint256 id2 = _register(bob);
        vm.prank(admin);
        pool.pause();
        vm.prank(bob);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.enrollRoot(id2, 10 * USD);
    }

    function test_operator_canActForSponsor_andLapsesOnTransfer() public {
        uint256 id = _register(bob);
        address op = makeAddr("op");
        vm.prank(bob);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.OperatorSet(id, op, true);
        pool.setOperator(id, op, true);
        assertTrue(pool.isAuthorized(id, op));
        assertTrue(pool.isOperator(id, bob, op));

        _mint(op, 20 * USD);
        vm.startPrank(op);
        usdg.approve(address(pool), 20 * USD);
        pool.enrollRoot(id, 20 * USD);
        vm.stopPrank();

        vm.prank(bob);
        registry.transferFrom(bob, carol, id);
        assertFalse(pool.isAuthorized(id, op));
        vm.prank(op);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.removeStake(id, 1);
    }

    function test_setOperator_reverts() public {
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.setOperator(sponsorId, bob, true);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.setOperator(sponsorId, address(0), true);
    }

    function test_addStake() public {
        _mint(sponsorEoa, 100 * USD);
        vm.startPrank(sponsorEoa);
        usdg.approve(address(pool), 100 * USD);
        uint256 before = pool.sponsorInfo(sponsorId).shares;
        uint256 expected = pool.convertToShares(100 * USD);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.StakeAdded(sponsorId, 100 * USD, expected);
        pool.addStake(sponsorId, 100 * USD);
        vm.stopPrank();
        assertEq(pool.sponsorInfo(sponsorId).shares, before + expected);
    }

    function test_addStake_reverts() public {
        uint256 id = _register(bob);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotEnrolled.selector);
        pool.addStake(id, 1);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.addStake(sponsorId, 0);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.addStake(sponsorId, 1);
        vm.prank(admin);
        pool.pause();
        vm.prank(sponsorEoa);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.addStake(sponsorId, 1);
    }

    function test_removeStake_freeOnly() public {
        _line(400 * USD);
        vm.warp(block.timestamp + 7 days);
        SponsorView memory v = pool.sponsorInfo(sponsorId);
        // shares worth 600 are free; removing more than that must fail
        uint256 tooMany = pool.convertToShares(601 * USD);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.InsufficientFree.selector);
        pool.removeStake(sponsorId, tooMany);

        uint256 ok = pool.convertToShares(600 * USD);
        uint256 expected = pool.convertToAssets(ok);
        vm.prank(sponsorEoa);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.StakeRemoved(sponsorId, expected, ok);
        uint256 out = pool.removeStake(sponsorId, ok);
        assertEq(out, expected);
        assertEq(usdg.balanceOf(sponsorEoa), expected);
        assertEq(pool.sponsorInfo(sponsorId).shares, v.shares - ok);
    }

    function test_removeStake_earlyExitFee() public {
        uint256 shares = pool.sponsorInfo(sponsorId).shares;
        uint256 gross = pool.convertToAssets(shares);
        vm.prank(sponsorEoa);
        uint256 out = pool.removeStake(sponsorId, shares);
        assertEq(out, gross - Math.mulDiv(gross, 50, 10_000, Math.Rounding.Ceil));
    }

    function test_removeStake_reverts() public {
        uint256 shares = pool.sponsorInfo(sponsorId).shares;
        vm.startPrank(sponsorEoa);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.removeStake(sponsorId, 0);
        vm.expectRevert(MiraiPool.InsufficientShares.selector);
        pool.removeStake(sponsorId, shares + 1);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.removeStake(sponsorId, 1);
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.removeStake(sponsorId, 1);
    }

    // =============================================================================================
    // Vouching
    // =============================================================================================

    function test_vouchWithConsent_opensLine() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 100);
        vm.prank(sponsorEoa);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.Vouched(sponsorId, agentId, 300 * USD, 100, 300 * USD);
        pool.vouchWithConsent(sponsorId, agentId, 300 * USD, 100, c, sig);
        (uint256 sid, uint256 line, uint256 out, uint256 avail) = pool.lineOf(agentId);
        assertEq(sid, sponsorId);
        assertEq(line, 300 * USD);
        assertEq(out, 0);
        assertEq(avail, 300 * USD);
        assertEq(pool.lines(agentId).premiumBps, 100);
        assertEq(pool.sponsorInfo(sponsorId).delegatedOut, 300 * USD);
        assertEq(pool.sponsorInfo(sponsorId).free, 700 * USD);
        assertEq(pool.agentRecord(agentId).firstLineAt, block.timestamp);
    }

    function test_vouchWithConsent_sameSponsorAgainUpdatesPremium() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 100 * USD, 50);
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 50 * USD, 0);
        assertEq(pool.lines(agentId).delegatedIn, 150 * USD);
        assertEq(pool.lines(agentId).premiumBps, 0);
    }

    function test_vouchWithConsent_reverts() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 500);
        vm.startPrank(sponsorEoa);
        vm.expectRevert(MiraiPool.PremiumTooHigh.selector);
        pool.vouchWithConsent(sponsorId, agentId, 10 * USD, 201, c, sig);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.vouchWithConsent(sponsorId, agentId, 0, 0, c, sig);
        vm.expectRevert(MiraiPool.InsufficientFree.selector);
        pool.vouchWithConsent(sponsorId, agentId, 1_000 * USD + 1, 0, c, sig);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.vouchWithConsent(sponsorId, agentId, 10 * USD, 0, c, sig);

        // not enrolled sponsor
        uint256 bobId = _register(bob);
        (Consent memory c2, bytes memory sig2) = _consent(alicePk, agentId, bobId, 0);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotEnrolled.selector);
        pool.vouchWithConsent(bobId, agentId, 10 * USD, 0, c2, sig2);
    }

    function test_vouchWithConsent_oneSponsorPerAgent() public {
        _line(100 * USD);
        uint256 other = _enroll(bob, 100 * USD);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, other, 0);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.AgentHasOtherSponsor.selector);
        pool.vouchWithConsent(other, agentId, 10 * USD, 0, c, sig);
    }

    function test_vouch_growsExistingLine() public {
        _line(100 * USD);
        vm.prank(sponsorEoa);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.Vouched(sponsorId, agentId, 50 * USD, 0, 150 * USD);
        pool.vouch(sponsorId, agentId, 50 * USD);
        assertEq(pool.lines(agentId).delegatedIn, 150 * USD);
    }

    function test_vouch_reverts() public {
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.NotLineSponsor.selector);
        pool.vouch(sponsorId, agentId, 1);
        _line(100 * USD);
        vm.startPrank(sponsorEoa);
        vm.expectRevert(MiraiPool.InsufficientFree.selector);
        pool.vouch(sponsorId, agentId, 900 * USD + 1);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.vouch(sponsorId, agentId, 0);
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.vouch(sponsorId, agentId, 1);
    }

    function test_unvouch_partialAndFull() public {
        _line(100 * USD);
        _borrow(alice, agentId, 40 * USD, 10 days);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.ExceedsUnused.selector);
        pool.unvouch(agentId, 60 * USD + 1);
        vm.prank(sponsorEoa);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.Unvouched(sponsorId, agentId, 60 * USD, 40 * USD);
        pool.unvouch(agentId, 60 * USD);
        assertEq(pool.lines(agentId).delegatedIn, 40 * USD);
        assertEq(pool.sponsorInfo(sponsorId).delegatedOut, 40 * USD);

        _repay(alice, 1);
        vm.prank(sponsorEoa);
        pool.unvouch(agentId, 40 * USD);
        Line memory l = pool.lines(agentId);
        assertFalse(l.active);
        assertEq(l.delegatedIn, 0);
        // the agent is free to take another sponsor
        uint256 other = _enroll(bob, 100 * USD);
        _vouch(bob, other, alicePk, agentId, 10 * USD, 0);
        assertEq(pool.lines(agentId).sponsorId, other);
    }

    function test_unvouch_reverts() public {
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.NoLine.selector);
        pool.unvouch(agentId, 1);
        _line(100 * USD);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.unvouch(agentId, 1);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.unvouch(agentId, 0);
    }

    // =============================================================================================
    // Borrow
    // =============================================================================================

    function test_borrow_success_feeFixed() public {
        _line(200 * USD);
        uint256 loanId;
        vm.prank(alice);
        vm.expectEmit(true, true, true, true, address(pool));
        emit MiraiPool.Borrowed(1, agentId, sponsorId, 100 * USD, 1 * USD, 30 days, block.timestamp + 30 days, bob);
        loanId = pool.borrow(agentId, 100 * USD, 30 days, bob, 1 * USD);
        assertEq(loanId, 1);
        assertEq(usdg.balanceOf(bob), 100 * USD);
        Loan memory ln = pool.loans(loanId);
        assertEq(ln.principal, 100 * USD);
        assertEq(ln.fee, 1 * USD);
        assertEq(ln.premium, 0);
        assertEq(uint8(ln.status), uint8(LoanStatus.Open));
        assertEq(ln.borrowerOwner, alice);
        assertEq(ln.dueAt, block.timestamp + 30 days);
        assertEq(ln.defaultableAt, block.timestamp + 33 days);
        assertEq(pool.sponsorInfo(sponsorId).feeLocked, 1 * USD);
        assertEq(pool.totalPrincipalOut(), 100 * USD);
        assertEq(pool.loanCount(), 1);
        assertEq(pool.totalLent(), 100 * USD);
        assertEq(pool.agentRecord(agentId).openLoans, 1);
        (,, uint256 out, uint256 avail) = pool.lineOf(agentId);
        assertEq(out, 100 * USD);
        assertEq(avail, 100 * USD);
    }

    function test_borrow_premiumProRata() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 200 * USD, 200);
        uint256 loanId = _borrow(alice, agentId, 150 * USD, 15 days);
        Loan memory ln = pool.loans(loanId);
        assertEq(ln.fee, 750_000); // 150 * 1% * 15/30
        assertEq(ln.premium, 1_500_000); // 150 * 2% * 15/30
        (uint256 f, uint256 p) = lens.quoteFee(agentId, 150 * USD, 15 days);
        assertEq(f, ln.fee);
        assertEq(p, ln.premium);
    }

    function test_borrow_byAgentWallet_andOperator() public {
        _line(200 * USD);
        address wallet = makeAddr("agentWallet");
        vm.prank(alice);
        registry.setAgentWallet(agentId, wallet);
        _borrow(wallet, agentId, 10 * USD, 1 days);

        address op = makeAddr("op");
        vm.prank(alice);
        pool.setOperator(agentId, op, true);
        _borrow(op, agentId, 10 * USD, 1 days);

        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.borrow(agentId, 10 * USD, 1 days, bob, type(uint256).max);
        assertEq(pool.agentRecord(agentId).openLoans, 2, "concurrent loans allowed");
    }

    function test_borrow_reverts_bounds() public {
        _line(800 * USD);
        vm.startPrank(alice);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.borrow(agentId, 10 * USD, 1 days, address(0), type(uint256).max);
        vm.expectRevert(MiraiPool.LoanOutOfBounds.selector);
        pool.borrow(agentId, 5 * USD - 1, 1 days, alice, type(uint256).max);
        vm.expectRevert(MiraiPool.LoanOutOfBounds.selector);
        pool.borrow(agentId, 500 * USD + 1, 1 days, alice, type(uint256).max);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(agentId, 10 * USD, 1 days - 1, alice, type(uint256).max);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(agentId, 10 * USD, 30 days + 1, alice, type(uint256).max);
        vm.expectRevert(MiraiPool.FeeTooHigh.selector);
        pool.borrow(agentId, 100 * USD, 30 days, alice, 1 * USD - 1);
        pool.borrow(agentId, 500 * USD, 1 days, alice, type(uint256).max);
        vm.expectRevert(MiraiPool.ExceedsAvailable.selector);
        pool.borrow(agentId, 300 * USD + 1, 1 days, alice, type(uint256).max);
        vm.stopPrank();
    }

    function test_borrow_reverts_noLine_andPaused() public {
        vm.prank(alice);
        vm.expectRevert(MiraiPool.NoLine.selector);
        pool.borrow(agentId, 10 * USD, 1 days, alice, type(uint256).max);
        _line(100 * USD);
        vm.prank(admin);
        pool.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.borrow(agentId, 10 * USD, 1 days, alice, type(uint256).max);
        vm.prank(admin);
        pool.unpause();
        _borrow(alice, agentId, 10 * USD, 1 days);
    }

    function test_borrow_sponsorTermCap() public {
        _line(100 * USD);
        vm.prank(sponsorEoa);
        pool.setSponsorMaxTerm(sponsorId, 10 days);
        assertEq(pool.sponsorInfo(sponsorId).maxTerm, 10 days);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(agentId, 10 * USD, 10 days + 1, alice, type(uint256).max);
        _borrow(alice, agentId, 10 * USD, 10 days);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.setSponsorMaxTerm(sponsorId, 1);
    }

    function test_borrow_feeHeadroom() public {
        // a line equal to the whole stake leaves no room for the locked fee
        _line(1_000 * USD);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.InsufficientFree.selector);
        pool.borrow(agentId, 500 * USD, 30 days, alice, type(uint256).max);
    }

    function test_borrow_utilizationCap() public {
        _line(500 * USD);
        Params memory p = pool.getParams();
        p.maxUtilizationBps = 1000; // 10% of $1,000
        vm.prank(admin);
        pool.setParams(p);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.UtilizationCap.selector);
        pool.borrow(agentId, 100 * USD + 1, 1 days, alice, type(uint256).max);
        _borrow(alice, agentId, 100 * USD, 1 days);
    }

    function test_repay_splitsFee_6decimals() public {
        _deposit(lender, 1_000 * USD);
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 200 * USD, 100);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 30 days);
        (uint256 a0, uint256 s0) = _snap();
        uint256 liquid0 = pool.liquid();
        vm.warp(block.timestamp + 10 days);

        _mint(bob, 102 * USD);
        vm.startPrank(bob);
        usdg.approve(address(pool), 102 * USD);
        vm.expectEmit(true, true, true, true, address(pool));
        emit MiraiPool.Repaid(loanId, agentId, sponsorId, 100 * USD, 2 * USD, bob, false);
        pool.repay(loanId, agentId, 102 * USD);
        vm.stopPrank();

        // base fee 1.000000: lenders 0.500000, sponsor 0.250000 (+1.000000 premium), reserve 0.250000
        assertEq(pool.reserve(), 250_000);
        assertEq(pool.sponsorInfo(sponsorId).unclaimedFees, 1_250_000);
        assertEq(pool.totalSponsorFees(), 1_250_000);
        assertEq(pool.liquid(), liquid0 + 100 * USD + 500_000);
        assertEq(pool.sponsorInfo(sponsorId).feeLocked, 0);
        assertEq(pool.loans(loanId).sponsorPaid, 1_250_000);
        (uint256 a1, uint256 s1) = _snap();
        assertEq(a1, a0 + 500_000);
        assertTrue(_priceNotBelow(a1, s1, a0, s0));
        assertTrue(_usdgBalanceCovers());

        AgentRecord memory r = pool.agentRecord(agentId);
        assertEq(r.repaidCount, 1);
        assertEq(r.qualifiedRepaid, 1); // held 10d >= 7d
        assertEq(r.dollarDaysRepaid, 100 * USD * 10); // $100 x 10 days
        assertEq(r.lateCount, 0);
        assertEq(r.lastRepaidAt, block.timestamp);
        assertEq(r.openLoans, 0);
        assertEq(r.totalRepaid, 100 * USD);
        assertEq(pool.repaidCount(), 1);
        assertEq(pool.totalRepaid(), 100 * USD);
    }

    function test_repay_oddAmounts_roundingFavorsPool() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 37 * USD, 7 days);
        Loan memory ln = pool.loans(loanId);
        assertEq(ln.fee, 86_334); // ceil(37e6 * 1% * 7/30) = ceil(86333.33)
        _repay(alice, loanId);
        assertEq(pool.reserve(), 21_583); // floor(86334 * 25%)
        assertEq(pool.sponsorInfo(sponsorId).unclaimedFees, 21_583);
        // lenders keep the remainder 43,168
        assertTrue(_usdgBalanceCovers());
    }

    function test_repay_early_paysFullFee_notQualified() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 30 days);
        vm.warp(block.timestamp + 1 days);
        _repay(alice, loanId);
        AgentRecord memory r = pool.agentRecord(agentId);
        assertEq(r.qualifiedRepaid, 0);
        assertEq(r.dollarDaysRepaid, 100 * USD); // capped by holding time: 1 day
        assertEq(pool.reserve(), 250_000); // full fee was still due
    }

    function test_repay_late_countsLate_capsDollarDaysAtTerm() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 50 * USD, 7 days);
        vm.warp(block.timestamp + 9 days);
        _repay(bob, loanId);
        AgentRecord memory r = pool.agentRecord(agentId);
        assertEq(r.lateCount, 1);
        assertEq(r.dollarDaysRepaid, 50 * USD * 7);
        assertEq(r.qualifiedRepaid, 1);
    }

    function test_repay_reverts() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 30 days);
        _mint(alice, 200 * USD);
        vm.startPrank(alice);
        usdg.approve(address(pool), type(uint256).max);
        vm.expectRevert(MiraiPool.LoanNotOpen.selector);
        pool.repay(99, agentId, type(uint256).max);
        vm.expectRevert(MiraiPool.AgentMismatch.selector);
        pool.repay(loanId, agentId + 1, type(uint256).max);
        vm.expectRevert(MiraiPool.DueTooHigh.selector);
        pool.repay(loanId, agentId, 101 * USD - 1);
        pool.repay(loanId, agentId, 101 * USD);
        vm.expectRevert(MiraiPool.LoanNotOpen.selector);
        pool.repay(loanId, agentId, type(uint256).max);
        vm.stopPrank();
    }

    function test_repay_worksWhilePaused() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 30 days);
        vm.prank(admin);
        pool.pause();
        _repay(alice, loanId);
        assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Repaid));
    }

    function test_claimSponsorFees() public {
        _line(200 * USD);
        _repay(alice, _borrow(alice, agentId, 100 * USD, 30 days));
        vm.prank(sponsorEoa);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.SponsorFeesClaimed(sponsorId, carol, 250_000);
        pool.claimSponsorFees(sponsorId, carol);
        assertEq(usdg.balanceOf(carol), 250_000);
        assertEq(pool.totalSponsorFees(), 0);

        vm.startPrank(sponsorEoa);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.claimSponsorFees(sponsorId, carol);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.claimSponsorFees(sponsorId, address(0));
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.claimSponsorFees(sponsorId, bob);
    }

    function test_leave() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 30 days);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.LoanOpen.selector);
        pool.leave(agentId);
        _repay(alice, loanId);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.leave(agentId);
        vm.prank(alice);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.Left(agentId, sponsorId);
        pool.leave(agentId);
        assertFalse(pool.lines(agentId).active);
        assertEq(pool.sponsorInfo(sponsorId).delegatedOut, 0);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.NoLine.selector);
        pool.leave(agentId);
    }

    // =============================================================================================
    // Default
    // =============================================================================================

    function test_markDefault_burnsSponsor_priceNeverFalls() public {
        _deposit(lender, 2_000 * USD);
        _line(300 * USD);
        uint256 loanId = _borrow(alice, agentId, 250 * USD, 10 days);
        Loan memory ln = pool.loans(loanId);

        vm.warp(ln.defaultableAt);
        vm.expectRevert(MiraiPool.NotDefaultable.selector);
        pool.markDefault(loanId);
        vm.warp(uint256(ln.defaultableAt) + 1);

        _mark();
        uint256 sponsorShares0 = pool.sponsorInfo(sponsorId).shares;
        uint256 lenderValue0 = pool.convertToAssets(pool.sharesOf(lender));
        uint256 covered = uint256(ln.principal) + ln.fee;
        uint256 expectedBurn = Math.mulDiv(covered, markS + 1e6, markA + 1, Math.Rounding.Ceil);

        vm.prank(keeper);
        vm.expectEmit(true, true, true, true, address(pool));
        emit MiraiPool.Defaulted(loanId, agentId, sponsorId, covered, expectedBurn);
        pool.markDefault(loanId);

        assertEq(pool.totalAssets(), markA - 250 * USD);
        assertEq(pool.totalShares(), markS - expectedBurn);
        _assertPriceNotBelowMark();
        assertGe(pool.convertToAssets(pool.sharesOf(lender)), lenderValue0, "lenders untouched");
        assertEq(pool.sponsorInfo(sponsorId).shares, sponsorShares0 - expectedBurn);
        assertEq(pool.totalBadDebt(), 0);

        SponsorView memory v = pool.sponsorInfo(sponsorId);
        assertEq(v.delegatedOut, 50 * USD);
        assertEq(v.feeLocked, 0);
        assertEq(v.childrenDefaulted, 1);
        (, uint256 line, uint256 out,) = pool.lineOf(agentId);
        assertEq(line, 50 * USD);
        assertEq(out, 0);
        AgentRecord memory r = pool.agentRecord(agentId);
        assertTrue(r.defaulted);
        assertEq(r.openLoans, 0);
        assertEq(pool.ownerDefaults(alice), 1);
        assertEq(pool.defaultsUnder(agentId, sponsorId), 1);
        assertEq(pool.defaultCount(), 1);
        assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Defaulted));
        assertTrue(pool.isBlocked(agentId));
        assertTrue(_usdgBalanceCovers());

        vm.expectRevert(MiraiPool.LoanNotOpen.selector);
        pool.markDefault(loanId);
        _mint(alice, 300 * USD);
        vm.startPrank(alice);
        usdg.approve(address(pool), type(uint256).max);
        vm.expectRevert(MiraiPool.LoanNotOpen.selector);
        pool.repay(loanId, agentId, type(uint256).max);
        vm.stopPrank();
    }

    function test_markDefault_ownerBlocked_custodianExempt() public {
        _line(300 * USD);
        uint256 agent2 = _register(alice);
        _vouch(sponsorEoa, sponsorId, alicePk, agent2, 100 * USD, 0);
        uint256 loanId = _borrow(alice, agentId, 50 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(loanId);

        // the same owner's other agent can no longer borrow
        assertTrue(pool.isBlocked(agent2));
        vm.prank(alice);
        vm.expectRevert(MiraiPool.OwnerDefaulted.selector);
        pool.borrow(agent2, 10 * USD, 1 days, alice, type(uint256).max);
        // the defaulted agent itself never again
        vm.prank(alice);
        vm.expectRevert(MiraiPool.AgentDefaulted.selector);
        pool.borrow(agentId, 10 * USD, 1 days, alice, type(uint256).max);
        // nor gets a new line
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.AgentDefaulted.selector);
        pool.vouch(sponsorId, agentId, 1 * USD);

        vm.prank(admin);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.CustodianSet(alice, true);
        pool.setCustodian(alice, true);
        assertFalse(pool.isBlocked(agent2));
        _borrow(alice, agent2, 10 * USD, 1 days);
    }

    function test_markDefault_multipleOpenLoans_lineClearsAtEnd() public {
        _line(100 * USD);
        uint256 l1 = _borrow(alice, agentId, 40 * USD, 1 days);
        uint256 l2 = _borrow(alice, agentId, 50 * USD, 2 days);
        vm.warp(block.timestamp + 10 days);
        pool.markDefault(l1);
        assertTrue(pool.lines(agentId).active);
        vm.prank(sponsorEoa);
        pool.unvouch(agentId, 10 * USD);
        pool.markDefault(l2);
        assertFalse(pool.lines(agentId).active);
        assertEq(pool.sponsorInfo(sponsorId).delegatedOut, 0);
        assertEq(pool.sponsorInfo(sponsorId).childrenDefaulted, 2);
        assertEq(pool.totalBadDebt(), 0);
    }

    function test_markDefault_keeperBounty_fromReserve() public {
        Params memory p = pool.getParams();
        p.keeperBounty = 1e6;
        vm.prank(admin);
        pool.setParams(p);
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 1 days);
        _mint(address(this), 3 * USD);
        usdg.approve(address(pool), 3 * USD);
        pool.fundReserve(3 * USD);
        vm.warp(block.timestamp + 5 days);
        vm.prank(keeper);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.KeeperBountyPaid(loanId, keeper, 1 * USD);
        pool.markDefault(loanId);
        assertEq(usdg.balanceOf(keeper), 1 * USD);
        assertEq(pool.reserve(), 2 * USD);
    }

    function test_markDefault_keeperBounty_cappedByReserve() public {
        Params memory p = pool.getParams();
        p.keeperBounty = 1e6;
        vm.prank(admin);
        pool.setParams(p);
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        vm.prank(keeper);
        pool.markDefault(loanId);
        assertEq(usdg.balanceOf(keeper), 0);
    }

    function test_markDefault_worksWhilePaused() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.prank(admin);
        pool.pause();
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(loanId);
        assertEq(pool.defaultCount(), 1);
    }

    // ---- hooks ----------------------------------------------------------------------------------

    function _contractSponsorLoan(HookSponsor hs) internal returns (uint256 hsId, uint256 loanId) {
        hsId = registry.nextId();
        hs.exec(address(registry), abi.encodeWithSignature("register()"));
        _mint(address(hs), 500 * USD);
        hs.exec(address(usdg), abi.encodeCall(usdg.approve, (address(pool), 500 * USD)));
        hs.exec(address(pool), abi.encodeCall(pool.enrollRoot, (hsId, 500 * USD)));
        (Consent memory c, bytes memory sig) = _consent(bobPk, _bobAgent(), hsId, 0);
        hs.exec(address(pool), abi.encodeCall(pool.vouchWithConsent, (hsId, c.agentId, 100 * USD, 0, c, sig)));
        loanId = _borrow(bob, c.agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
    }

    uint256 internal bobAgent = type(uint256).max;

    function _bobAgent() internal returns (uint256) {
        if (bobAgent == type(uint256).max) bobAgent = _register(bob);
        return bobAgent;
    }

    function test_hook_calledOnContractSponsor() public {
        HookSponsor hs = new HookSponsor(address(pool));
        (, uint256 loanId) = _contractSponsorLoan(hs);
        vm.expectEmit(true, true, false, true, address(pool));
        emit MiraiPool.SponsorHookCalled(loanId, address(hs), true);
        pool.markDefault(loanId);
        assertEq(hs.calls(), 1);
        assertEq(hs.lastLoanId(), loanId);
        assertEq(hs.lastAgentId(), bobAgent);
        assertEq(hs.lastOwed(), 100 * USD + pool.loans(loanId).fee);
    }

    function test_hook_failingHookDoesNotBlockDefault() public {
        HookSponsor.Mode[3] memory modes =
            [HookSponsor.Mode.Revert, HookSponsor.Mode.BurnGas, HookSponsor.Mode.HugeRevert];
        for (uint256 i; i < 3; i++) {
            HookSponsor hs = new HookSponsor(address(pool));
            hs.setMode(modes[i]);
            bobAgent = type(uint256).max;
            (, uint256 loanId) = _contractSponsorLoan(hs);
            vm.expectEmit(true, true, false, true, address(pool));
            emit MiraiPool.SponsorHookCalled(loanId, address(hs), false);
            pool.markDefault(loanId);
            assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Defaulted));
            assertEq(hs.calls(), 0);
            // allow the next loop iteration: a fresh owner is needed (bob is now blocked)
            vm.prank(admin);
            pool.setCustodian(bob, true);
        }
    }

    function test_hook_explicitTarget_viaSetSponsorHook() public {
        HookSponsor hs = new HookSponsor(address(pool));
        vm.prank(sponsorEoa);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.SponsorHookSet(sponsorId, address(hs));
        pool.setSponsorHook(sponsorId, address(hs));
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(loanId);
        assertEq(hs.calls(), 1);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        pool.setSponsorHook(sponsorId, bob);
    }

    function test_hook_keeperCannotStarveHook() public {
        HookSponsor hs = new HookSponsor(address(pool));
        (, uint256 loanId) = _contractSponsorLoan(hs);
        vm.expectRevert(MiraiPool.InsufficientGasForHook.selector);
        pool.markDefault{gas: 700_000}(loanId);
        pool.markDefault(loanId);
        assertEq(hs.calls(), 1);
    }

    function test_noHook_forEoaSponsor() public {
        _line(200 * USD);
        uint256 loanId = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        vm.recordLogs();
        pool.markDefault{gas: 400_000}(loanId); // no hook, so no gas floor
        assertEq(pool.defaultCount(), 1);
    }

    // =============================================================================================
    // Share price across a full life cycle
    // =============================================================================================

    function test_sharePrice_neverDecreases_acrossRepayAndDefault() public {
        _deposit(lender, 3_000 * USD);
        _line(400 * USD);
        _mark();
        uint256 l1 = _borrow(alice, agentId, 200 * USD, 14 days);
        _assertPriceNotBelowMark();
        vm.warp(block.timestamp + 14 days);
        _repay(alice, l1);
        _assertPriceNotBelowMark();
        _mark();

        uint256 l2 = _borrow(alice, agentId, 300 * USD, 7 days);
        vm.warp(block.timestamp + 11 days);
        pool.markDefault(l2);
        _assertPriceNotBelowMark();
        _mark();

        vm.warp(block.timestamp + 8 days);
        uint256 shares = pool.sharesOf(lender);
        vm.prank(lender);
        pool.withdraw(shares, lender, 0);
        _assertPriceNotBelowMark();
        assertGt(usdg.balanceOf(lender), 3_000 * USD, "lender earned fees, lost nothing");
    }

    // =============================================================================================
    // Reserve and admin
    // =============================================================================================

    function test_fundReserve_and_withdrawReserve() public {
        _mint(address(this), 100 * USD);
        usdg.approve(address(pool), 100 * USD);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.fundReserve(0);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.ReserveFunded(address(this), 100 * USD);
        pool.fundReserve(100 * USD);
        assertEq(pool.reserve(), 100 * USD);

        vm.startPrank(admin);
        vm.expectRevert(MiraiPool.BelowReserveFloor.selector);
        pool.withdrawReserve(safe, 75 * USD + 1); // floor is $25
        vm.expectRevert(MiraiPool.BelowReserveFloor.selector);
        pool.withdrawReserve(safe, 101 * USD);
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        pool.withdrawReserve(address(0), 1);
        vm.expectRevert(MiraiPool.ZeroAmount.selector);
        pool.withdrawReserve(safe, 0);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.ReserveWithdrawn(safe, 75 * USD);
        pool.withdrawReserve(safe, 75 * USD);
        vm.stopPrank();
        assertEq(usdg.balanceOf(safe), 75 * USD);
        assertEq(pool.reserve(), 25 * USD);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        pool.withdrawReserve(bob, 1);
    }

    function test_getParams_defaults() public view {
        Params memory p = pool.getParams();
        assertEq(p.minLoan, 5e6);
        assertEq(p.maxLoan, 500e6);
        assertEq(p.minTerm, 1 days);
        assertEq(p.maxTerm, 30 days);
        assertEq(p.grace, 3 days);
        assertEq(p.feeBps, 100);
        assertEq(p.sponsorFeeBps, 2500);
        assertEq(p.protocolFeeBps, 2500);
        assertEq(p.minStake, 10e6);
        assertEq(p.maxUtilizationBps, 10_000);
        assertEq(p.keeperBounty, 0);
        assertEq(p.minScoreTerm, 7 days);
        assertEq(p.earlyExitBps, 50);
        assertEq(p.earlyExitWindow, 7 days);
        assertEq(p.reserveFloor, 25e6);
    }

    function test_setParams_success_and_onlyOwner() public {
        Params memory p = pool.getParams();
        p.feeBps = 200;
        vm.prank(admin);
        vm.expectEmit(false, false, false, false, address(pool));
        emit MiraiPool.ParamsUpdated();
        pool.setParams(p);
        assertEq(pool.getParams().feeBps, 200);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        pool.setParams(p);
    }

    function test_setParams_hardBounds() public {
        Params memory base = pool.getParams();
        Params[] memory bad = new Params[](16);
        for (uint256 i; i < bad.length; i++) {
            bad[i] = abi.decode(abi.encode(base), (Params));
        }
        bad[0].minLoan = 0;
        bad[1].minLoan = 600e6; // > maxLoan
        bad[2].maxLoan = 100_001e6;
        bad[3].minTerm = 1 hours - 1;
        bad[4].minTerm = 31 days; // > maxTerm
        bad[5].maxTerm = 366 days;
        bad[6].grace = 1 days - 1;
        bad[7].grace = 31 days;
        bad[8].feeBps = 0;
        bad[9].feeBps = 501;
        bad[10].sponsorFeeBps = 5001; // + 2500 > 7500
        bad[11].maxUtilizationBps = 10_001;
        bad[12].keeperBounty = 100e6 + 1;
        bad[13].minScoreTerm = 31 days;
        bad[14].earlyExitBps = 201;
        bad[15].earlyExitWindow = 31 days;
        for (uint256 i; i < bad.length; i++) {
            vm.prank(admin);
            vm.expectRevert(MiraiPool.InvalidParams.selector);
            pool.setParams(bad[i]);
        }
        Params memory big = abi.decode(abi.encode(base), (Params));
        big.minStake = 1_000_000e6 + 1;
        vm.prank(admin);
        vm.expectRevert(MiraiPool.InvalidParams.selector);
        pool.setParams(big);
    }

    function test_pause_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        pool.pause();
        vm.prank(admin);
        pool.pause();
        assertTrue(pool.paused());
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        pool.unpause();
        vm.prank(admin);
        pool.unpause();
        assertFalse(pool.paused());
    }

    function test_setCustodian_onlyOwner() public {
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        pool.setCustodian(bob, true);
    }

    function test_ownership_twoStep() public {
        vm.prank(admin);
        pool.transferOwnership(safe);
        assertEq(pool.owner(), admin);
        vm.prank(safe);
        pool.acceptOwnership();
        assertEq(pool.owner(), safe);
    }

    function test_constructor_rejectsZero() public {
        vm.expectRevert(MiraiPool.ZeroAddress.selector);
        new MiraiPool(usdg, IIdentityRegistry(address(0)), admin);
    }

    // =============================================================================================
    // Views
    // =============================================================================================

    function test_views_withoutLine() public view {
        (uint256 sid, uint256 line, uint256 out, uint256 avail) = pool.lineOf(agentId);
        assertEq(sid + line + out + avail, 0);
        assertFalse(pool.isBlocked(agentId));
        assertEq(pool.sharePrice(), 1e6);
        assertEq(pool.convertToAssets(pool.convertToShares(123 * USD)), 123 * USD);
        assertEq(pool.free(sponsorId), 1_000 * USD);
        assertFalse(pool.isAuthorized(sponsorId, bob));
        assertTrue(pool.isAuthorized(sponsorId, sponsorEoa));
        assertEq(pool.sponsorInfo(424242).owner, address(0));
    }

    function test_cancelConsentNonce() public {
        vm.prank(alice);
        vm.expectEmit(true, false, false, true, address(pool));
        emit MiraiPool.ConsentNonceCancelled(alice, 77);
        pool.cancelConsentNonce(77);
        assertTrue(pool.consentNonceUsed(alice, 77));
    }
}
