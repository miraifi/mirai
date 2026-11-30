// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {SeatVault} from "../src/SeatVault.sol";
import {SponsorBase} from "../src/base/SponsorBase.sol";
import {Consent, Loan} from "../src/MiraiTypes.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

contract SeatVaultTest is MiraiTestBase {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        agentId = _register(alice);
        _fundVault(address(seatVault), 5_000 * USD);
        platform.mint(alice, 10_000e18);
        platform.mint(bob, 10_000e18);
        vm.prank(alice);
        platform.approve(address(seatVault), type(uint256).max);
        vm.prank(bob);
        platform.approve(address(seatVault), type(uint256).max);
    }

    function _fresh() internal {
        oracle.setPrice(address(platform), 1e6, block.timestamp, false);
    }

    function _openSeat(uint256 pk, uint256 id, uint256 stakeTokens, uint256 line) internal {
        (Consent memory c, bytes memory sig) = _consent(pk, id, seatVaultId, 0);
        vm.prank(vm.addr(pk));
        seatVault.open(id, stakeTokens, line, c, sig);
    }

    function _countedLoan(uint256 principal) internal returns (uint256 loanId) {
        loanId = _borrow(alice, agentId, principal, 8 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, loanId);
        _fresh();
        seatVault.recordLoan(loanId);
    }

    // ---- open ------------------------------------------------------------------------------------

    function test_open_success() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatStaked(agentId, alice, 100e18, 100e18);
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatLineOpened(agentId, alice, 50 * USD, 1);
        vm.prank(alice);
        seatVault.open(agentId, 100e18, 50 * USD, c, sig);

        SeatVault.Book memory b = seatVault.books(agentId);
        assertTrue(b.open);
        assertEq(b.owner, alice);
        assertEq(b.tier, 1);
        assertEq(b.staked, 100e18);
        assertEq(b.openedAt, block.timestamp);
        assertEq(seatVault.totalStaked(), 100e18);
        assertEq(seatVault.lastOpenAt(alice), block.timestamp);
        (uint256 sid, uint256 line,,) = pool.lineOf(agentId);
        assertEq(sid, seatVaultId);
        assertEq(line, 50 * USD);
        assertEq(seatVault.supportedLine(agentId), 50 * USD);

        // loans on seat lines last at most 10 days
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(agentId, 25 * USD, 10 days + 1, alice, type(uint256).max);
        _borrow(alice, agentId, 25 * USD, 10 days);
    }

    function test_open_coverRules() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(SeatVault.InsufficientStake.selector);
        seatVault.open(agentId, 100e18 - 1, 50 * USD, c, sig); // under 2x

        oracle.setPrice(address(platform), 1e6, block.timestamp, true); // volatile -> 3x
        vm.prank(alice);
        vm.expectRevert(SeatVault.InsufficientStake.selector);
        seatVault.open(agentId, 149e18, 50 * USD, c, sig);

        oracle.setPrice(address(platform), 1e6, block.timestamp - 46 minutes, false); // stale -> 3x
        (uint256 v, uint256 cover) = seatVault.stakeValue(150e18);
        assertEq(v, 150 * USD);
        assertEq(cover, 30_000);
        vm.prank(alice);
        seatVault.open(agentId, 150e18, 50 * USD, c, sig);
    }

    function test_open_brokenOracle_valueZero() public {
        oracle.setBroken(true);
        (uint256 v,) = seatVault.stakeValue(1_000e18);
        assertEq(v, 0);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(SeatVault.InsufficientStake.selector);
        seatVault.open(agentId, 1_000e18, 25 * USD, c, sig);
    }

    function test_open_reverts() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.prank(bob);
        vm.expectRevert(SponsorBase.NotAgentOwner.selector);
        seatVault.open(agentId, 100e18, 50 * USD, c, sig);
        vm.startPrank(alice);
        vm.expectRevert(SeatVault.LineOutOfRange.selector);
        seatVault.open(agentId, 100e18, 25 * USD - 1, c, sig);
        vm.expectRevert(SeatVault.LineOutOfRange.selector);
        seatVault.open(agentId, 200e18, 50 * USD + 1, c, sig);
        vm.expectRevert(SponsorBase.ZeroAmount.selector);
        seatVault.open(agentId, 0, 25 * USD, c, sig);
        seatVault.open(agentId, 100e18, 50 * USD, c, sig);
        (Consent memory c2, bytes memory sig2) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.expectRevert(SeatVault.BookOpen.selector);
        seatVault.open(agentId, 100e18, 50 * USD, c2, sig2);
        vm.stopPrank();
    }

    function test_open_oneLinePerOwnerPerWeek() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        uint256 a2 = _register(alice);
        (Consent memory c, bytes memory sig) = _consent(alicePk, a2, seatVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(SeatVault.Cooldown.selector);
        seatVault.open(a2, 100e18, 50 * USD, c, sig);
        vm.warp(block.timestamp + 7 days);
        _fresh();
        (c, sig) = _consent(alicePk, a2, seatVaultId, 0);
        vm.prank(alice);
        seatVault.open(a2, 100e18, 50 * USD, c, sig);
    }

    function test_open_blockedOwner_and_capacity() public {
        uint256 sid = _enroll(sponsorEoa, 100 * USD);
        uint256 a2 = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, a2, 20 * USD, 0);
        uint256 id = _borrow(alice, a2, 10 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);
        _fresh();
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, seatVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(SeatVault.AgentBlocked.selector);
        seatVault.open(agentId, 100e18, 50 * USD, c, sig);

        // capacity: drain the vault's free stake
        vm.warp(block.timestamp + 7 days);
        uint256 shares = pool.convertToShares(4_980 * USD);
        vm.prank(admin);
        seatVault.unstake(shares, safe);
        _fresh();
        uint256 b1 = _register(bob);
        (Consent memory cb, bytes memory sb) = _consent(bobPk, b1, seatVaultId, 0);
        vm.prank(bob);
        vm.expectRevert(SeatVault.InsufficientCapacity.selector);
        seatVault.open(b1, 100e18, 50 * USD, cb, sb);
    }

    function test_open_tokenNotSet_and_noSponsorId() public {
        SeatVault v = new SeatVault(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin
        );
        Consent memory c;
        vm.prank(alice);
        vm.expectRevert(SponsorBase.NoSponsorId.selector);
        v.open(agentId, 1, 25 * USD, c, "");
        vm.prank(admin);
        v.registerIdentity();
        vm.prank(alice);
        vm.expectRevert(SeatVault.TokenNotSet.selector);
        v.open(agentId, 1, 25 * USD, c, "");
        (uint256 val,) = v.stakeValue(1e18);
        assertEq(val, 0);
    }

    // ---- stake -----------------------------------------------------------------------------------

    function test_stake_growsLineToCeiling() public {
        _openSeat(alicePk, agentId, 60e18, 25 * USD);
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatStaked(agentId, alice, 100e18, 160e18);
        vm.prank(alice);
        seatVault.stake(agentId, 100e18);
        assertEq(pool.lines(agentId).delegatedIn, 50 * USD, "T1 ceiling");
        assertEq(seatVault.books(agentId).staked, 160e18);

        vm.prank(bob);
        vm.expectRevert(SeatVault.NotBookOwner.selector);
        seatVault.stake(agentId, 1);
        vm.prank(bob);
        vm.expectRevert(SeatVault.NoBook.selector);
        seatVault.stake(agentId + 1, 1);
    }

    // ---- tiers -----------------------------------------------------------------------------------

    function test_recordLoan_countsAndPromotes() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        _countedLoan(25 * USD);
        assertEq(seatVault.books(agentId).counted, 2);
        uint256 loanId = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, loanId);
        _fresh();
        vm.expectEmit(true, false, false, true, address(seatVault));
        emit SeatVault.SeatTierChanged(agentId, 1, 2);
        seatVault.recordLoan(loanId);
        SeatVault.Book memory b = seatVault.books(agentId);
        assertEq(b.tier, 2);
        assertEq(b.counted, 0);
        assertEq(b.tierSince, block.timestamp);
        assertEq(pool.lines(agentId).delegatedIn, 100 * USD);

        // fee credit: 25% sponsor cut of each fee, 75% of it to the book
        // fee = ceil(25e6 * 1% * 8/30) = 66,667; cut = 16,666; book = 12,499; buffer = 4,167
        assertEq(b.fees, 3 * 12_499);
        assertEq(seatVault.buffer(), 3 * 4_167);
        assertEq(seatVault.totalBookFees(), 3 * 12_499);
    }

    function test_recordLoan_notCounted() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        // term too short
        uint256 id1 = _borrow(alice, agentId, 25 * USD, 7 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, id1);
        // held too short
        uint256 id2 = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.warp(block.timestamp + 6 days);
        _repay(alice, id2);
        // too small for the tier
        uint256 id3 = _borrow(alice, agentId, 25 * USD - 1, 8 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, id3);
        seatVault.recordLoan(id1);
        seatVault.recordLoan(id2);
        seatVault.recordLoan(id3);
        assertEq(seatVault.books(agentId).counted, 0);
        assertEq(seatVault.books(agentId).tier, 1);
    }

    function test_recordLoan_lateDropsTier_andTrimsLine() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        _countedLoan(25 * USD);
        _countedLoan(25 * USD);
        assertEq(seatVault.books(agentId).tier, 2);
        uint256 id = _borrow(alice, agentId, 50 * USD, 8 days);
        vm.warp(block.timestamp + 9 days);
        _repay(alice, id);
        vm.expectEmit(true, false, false, true, address(seatVault));
        emit SeatVault.SeatTierChanged(agentId, 2, 1);
        seatVault.recordLoan(id);
        assertEq(seatVault.books(agentId).tier, 1);
        assertEq(pool.lines(agentId).delegatedIn, 50 * USD);

        // late at T1 stays at T1 and resets the count
        _countedLoan(25 * USD);
        assertEq(seatVault.books(agentId).counted, 1);
        uint256 id2 = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.warp(block.timestamp + 9 days);
        _repay(alice, id2);
        seatVault.recordLoan(id2);
        assertEq(seatVault.books(agentId).tier, 1);
        assertEq(seatVault.books(agentId).counted, 0);
    }

    function test_recordLoan_reverts() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        uint256 id = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.expectRevert(SeatVault.NotRepaid.selector);
        seatVault.recordLoan(id);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, id);
        seatVault.recordLoan(id);
        vm.expectRevert(SeatVault.AlreadyRecorded.selector);
        seatVault.recordLoan(id);

        uint256 sid = _enroll(sponsorEoa, 100 * USD);
        uint256 b1 = _register(bob);
        _vouch(sponsorEoa, sid, bobPk, b1, 20 * USD, 0);
        uint256 other = _borrow(bob, b1, 10 * USD, 1 days);
        _repay(bob, other);
        vm.expectRevert(SeatVault.NotOurLoan.selector);
        seatVault.recordLoan(other);
    }

    function test_recordLoan_ofClosedBook_creditsBuffer() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        uint256 id = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, id);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 100e18);
        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        seatVault.release(agentId);
        seatVault.recordLoan(id);
        assertEq(seatVault.buffer(), 16_666);
    }

    function test_promote_waitsForTierTime() public {
        SeatVault.SeatParams memory sp = seatVault.seatParams();
        sp.tierWait = 30 days;
        vm.prank(admin);
        seatVault.setSeatParams(sp);
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        _countedLoan(25 * USD);
        _countedLoan(25 * USD);
        assertEq(seatVault.books(agentId).tier, 1);
        vm.expectRevert(SeatVault.NotEligible.selector);
        seatVault.promote(agentId);
        vm.warp(block.timestamp + 9 days);
        _fresh();
        seatVault.promote(agentId);
        assertEq(seatVault.books(agentId).tier, 2);
        vm.expectRevert(SeatVault.NotEligible.selector);
        seatVault.promote(agentId + 7);
    }

    function test_tierCeilings() public view {
        assertEq(seatVault.tierCeiling(1), 50e6);
        assertEq(seatVault.tierCeiling(2), 100e6);
        assertEq(seatVault.tierCeiling(3), 175e6);
        assertEq(seatVault.tierCeiling(4), 300e6);
        assertEq(seatVault.tierCeiling(5), 500e6);
        assertEq(seatVault.supportedLine(agentId), 0);
    }

    // ---- fees ------------------------------------------------------------------------------------

    function test_claimFees() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        uint256 before = usdg.balanceOf(alice);
        vm.prank(alice);
        uint256 got = seatVault.claimFees(agentId);
        assertEq(got, 12_499);
        assertEq(usdg.balanceOf(alice) - before, 12_499);
        vm.prank(alice);
        vm.expectRevert(SponsorBase.ZeroAmount.selector);
        seatVault.claimFees(agentId);
        vm.prank(bob);
        vm.expectRevert(SeatVault.NotBookOwner.selector);
        seatVault.claimFees(agentId);
    }

    function test_buffer_withdraw_and_restake() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        uint256 buf = seatVault.buffer();
        vm.startPrank(admin);
        vm.expectRevert(SeatVault.ExceedsBuffer.selector);
        seatVault.withdrawBuffer(safe, buf + 1);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        seatVault.withdrawBuffer(address(0), 1);
        seatVault.withdrawBuffer(safe, 1_000);
        assertEq(usdg.balanceOf(safe), 1_000);
        vm.expectRevert(SeatVault.ExceedsBuffer.selector);
        seatVault.restakeBuffer(buf);
        uint256 backing0 = pool.sponsorInfo(seatVaultId).backing;
        seatVault.restakeBuffer(buf - 1_000);
        vm.stopPrank();
        assertGe(pool.sponsorInfo(seatVaultId).backing, backing0 + buf - 1_000 - 1);
        assertEq(seatVault.buffer(), 0);
        // the book's fees are still claimable
        vm.prank(alice);
        seatVault.claimFees(agentId);
    }

    // ---- release ---------------------------------------------------------------------------------

    function test_release_partial_then_full() public {
        _openSeat(alicePk, agentId, 200e18, 50 * USD);
        vm.startPrank(alice);
        vm.expectRevert(SeatVault.NoRelease.selector);
        seatVault.release(agentId);
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.requestRelease(agentId, 0);
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.requestRelease(agentId, 200e18 + 1);
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatReleaseRequested(agentId, alice, 100e18, block.timestamp + 7 days);
        seatVault.requestRelease(agentId, 100e18);
        vm.expectRevert(SeatVault.TooEarly.selector);
        seatVault.release(agentId);
        vm.stopPrank();

        vm.warp(block.timestamp + 7 days);
        _fresh();
        vm.prank(alice);
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatReleased(agentId, alice, 100e18, 100e18);
        seatVault.release(agentId);
        assertEq(pool.lines(agentId).delegatedIn, 50 * USD, "100 tokens still cover $50");

        uint256 id = _borrow(alice, agentId, 25 * USD, 8 days);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 100e18);
        vm.warp(block.timestamp + 7 days);
        _fresh();
        vm.prank(alice);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        seatVault.release(agentId);
        _repay(alice, id);
        vm.prank(alice);
        seatVault.release(agentId);
        assertFalse(seatVault.books(agentId).open);
        assertFalse(pool.lines(agentId).active);
        assertEq(platform.balanceOf(alice), 10_000e18);
        assertEq(seatVault.totalStaked(), 0);
    }

    function test_release_trimsUnusedLine() public {
        _openSeat(alicePk, agentId, 200e18, 50 * USD);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 120e18);
        vm.warp(block.timestamp + 7 days);
        _fresh();
        vm.prank(alice);
        seatVault.release(agentId);
        assertEq(pool.lines(agentId).delegatedIn, 40 * USD);
    }

    function test_release_cannotUncoverOpenLoan() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        _borrow(alice, agentId, 50 * USD, 10 days);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 60e18);
        vm.warp(block.timestamp + 7 days);
        _fresh();
        vm.prank(alice);
        vm.expectRevert(SeatVault.InsufficientStake.selector);
        seatVault.release(agentId);
    }

    function test_release_paysAccruedFeesOnClose() public {
        _openSeat(alicePk, agentId, 400e18, 50 * USD);
        _countedLoan(25 * USD);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 400e18);
        vm.warp(block.timestamp + 7 days);
        uint256 before = usdg.balanceOf(alice);
        vm.prank(alice);
        seatVault.release(agentId);
        assertEq(usdg.balanceOf(alice) - before, 12_499);
        assertEq(seatVault.totalBookFees(), 0);
    }

    // ---- defaults --------------------------------------------------------------------------------

    function test_default_burns75_returns25() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        _countedLoan(25 * USD); // credits fees that a default forfeits
        uint256 id = _borrow(alice, agentId, 40 * USD, 10 days);
        Loan memory ln = pool.loans(id);
        vm.warp(ln.defaultableAt + 1);
        uint256 buffer0 = seatVault.buffer();
        vm.expectEmit(true, true, false, true, address(seatVault));
        emit SeatVault.SeatBurned(agentId, id, 75e18, 25e18);
        pool.markDefault(id);
        assertEq(platform.balanceOf(DEAD), 75e18);
        assertEq(platform.balanceOf(alice), 10_000e18 - 75e18);
        assertFalse(seatVault.books(agentId).open);
        assertFalse(pool.lines(agentId).active);
        assertEq(seatVault.totalStaked(), 0);
        assertEq(seatVault.buffer(), buffer0 + 12_499, "book fees forfeited to the buffer");
        assertEq(seatVault.totalBookFees(), 0);
        assertEq(pool.totalBadDebt(), 0);
        // the owner's wallet is marked
        uint256 a2 = _register(alice);
        vm.warp(block.timestamp + 7 days);
        _fresh();
        (Consent memory c, bytes memory sig) = _consent(alicePk, a2, seatVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(SeatVault.AgentBlocked.selector);
        seatVault.open(a2, 100e18, 50 * USD, c, sig);
    }

    function test_default_concurrentLoans_deferredReturn() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        uint256 l1 = _borrow(alice, agentId, 25 * USD, 1 days);
        uint256 l2 = _borrow(alice, agentId, 25 * USD, 10 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(l1);
        SeatVault.Book memory b = seatVault.books(agentId);
        assertTrue(b.open);
        assertTrue(b.burned);
        assertEq(b.staked, 25e18);
        vm.prank(alice);
        vm.expectRevert(SeatVault.DefaultPending.selector);
        seatVault.stake(agentId, 1);
        vm.prank(alice);
        vm.expectRevert(SeatVault.DefaultPending.selector);
        seatVault.requestRelease(agentId, 1);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        seatVault.finalize(agentId);
        _repay(alice, l2);
        seatVault.finalize(agentId);
        assertEq(platform.balanceOf(alice), 10_000e18 - 75e18);
        assertFalse(seatVault.books(agentId).open);
    }

    function test_default_hookFails_thenProcessDefault() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        uint256 id = _borrow(alice, agentId, 25 * USD, 1 days);
        vm.prank(alice);
        seatVault.requestRelease(agentId, 100e18);
        vm.warp(block.timestamp + 8 days);
        vm.mockCallRevert(address(seatVault), abi.encodeWithSelector(SeatVault.onDefault.selector), "down");
        pool.markDefault(id);
        vm.clearMockedCalls();
        // the owner cannot pull the stake out ahead of settlement
        vm.prank(alice);
        vm.expectRevert(SeatVault.DefaultPending.selector);
        seatVault.release(agentId);
        vm.expectRevert(SeatVault.DefaultPending.selector);
        seatVault.finalize(agentId);
        seatVault.processDefault(id);
        assertEq(platform.balanceOf(DEAD), 75e18);
        seatVault.processDefault(id); // idempotent
    }

    function test_default_reverts() public {
        vm.expectRevert(SeatVault.NoBook.selector);
        seatVault.finalize(agentId);
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        vm.expectRevert(SeatVault.NoDefault.selector);
        seatVault.finalize(agentId);
        uint256 id = _borrow(alice, agentId, 25 * USD, 1 days);
        vm.expectRevert(SeatVault.NotOurLoan.selector);
        seatVault.processDefault(id);
        vm.expectRevert(SponsorBase.NotPool.selector);
        seatVault.onDefault(id, agentId, 1);
    }

    // ---- owner -----------------------------------------------------------------------------------

    function test_admin() public {
        _openSeat(alicePk, agentId, 100e18, 50 * USD);
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        vm.startPrank(admin);
        vm.expectRevert(SeatVault.TokenInUse.selector);
        seatVault.setPlatformToken(IERC20(address(other)), IPriceOracle(address(oracle)));
        seatVault.setPlatformToken(IERC20(address(platform)), IPriceOracle(address(oracle)));
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        seatVault.setPlatformToken(IERC20(address(0)), IPriceOracle(address(oracle)));
        seatVault.setOracle(IPriceOracle(address(oracle)));
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        seatVault.setOracle(IPriceOracle(address(0)));

        SeatVault.SeatParams memory sp = seatVault.seatParams();
        assertEq(sp.maxPriceAge, 45 minutes);
        assertEq(sp.baseCoverBps, 20_000);
        assertEq(sp.stressCoverBps, 30_000);
        assertEq(sp.burnBps, 7_500);
        assertEq(sp.bookFeeBps, 7_500);
        SeatVault.SeatParams memory bad = abi.decode(abi.encode(sp), (SeatVault.SeatParams));
        bad.baseCoverBps = 9_999;
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.setSeatParams(bad);
        bad = abi.decode(abi.encode(sp), (SeatVault.SeatParams));
        bad.stressCoverBps = 19_999;
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.setSeatParams(bad);
        bad = abi.decode(abi.encode(sp), (SeatVault.SeatParams));
        bad.burnBps = 10_001;
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.setSeatParams(bad);
        bad = abi.decode(abi.encode(sp), (SeatVault.SeatParams));
        bad.minOpenLine = 51e6;
        vm.expectRevert(SeatVault.InvalidParams.selector);
        seatVault.setSeatParams(bad);
        sp.maxLoanTerm = 9 days;
        seatVault.setSeatParams(sp);
        vm.stopPrank();
        assertEq(pool.sponsorInfo(seatVaultId).maxTerm, 9 days);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        seatVault.setSeatParams(sp);
    }
}
