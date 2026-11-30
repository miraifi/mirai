// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {TreasurySponsor, IInviteBond, IScoreLens} from "../src/TreasurySponsor.sol";
import {SponsorBase} from "../src/base/SponsorBase.sol";
import {Consent, SponsorView} from "../src/MiraiTypes.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";

contract TreasurySponsorTest is MiraiTestBase {
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        agentId = _register(alice);
        _fundTreasury(1_000 * USD);
    }

    function _firstLine(uint256 pk, uint256 id) internal {
        address o = vm.addr(pk);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes memory invite = _invite(id, o, expiry);
        (Consent memory c, bytes memory sig) = _consent(pk, id, treasuryId, 0);
        treasury.firstLine(id, expiry, invite, c, sig);
    }

    // ---- sweep / collect -------------------------------------------------------------------------

    function test_sweep_enrollsThenAddsStake() public {
        SponsorView memory v = pool.sponsorInfo(treasuryId);
        assertTrue(v.enrolled);
        assertEq(v.backing, 1_000 * USD);
        assertEq(v.owner, address(treasury));
        _mint(address(treasury), 200 * USD);
        vm.expectEmit(false, false, false, true, address(treasury));
        emit TreasurySponsor.Swept(200 * USD, 0, 200 * USD);
        treasury.sweep();
        assertEq(pool.sponsorInfo(treasuryId).backing, 1_200 * USD);
        assertEq(usdg.balanceOf(address(treasury)), 0);
    }

    function test_sweep_reserveBps() public {
        TreasurySponsor.TreasuryParams memory tp = treasury.treasuryParams();
        tp.reserveBps = 2_000;
        vm.prank(admin);
        treasury.setTreasuryParams(tp);
        _mint(address(treasury), 100 * USD);
        treasury.sweep();
        assertEq(pool.reserve(), 20 * USD);
        assertEq(pool.sponsorInfo(treasuryId).backing, 1_080 * USD);
    }

    function test_sweep_reverts_whenEmpty() public {
        vm.expectRevert(TreasurySponsor.NothingToSweep.selector);
        treasury.sweep();
    }

    function test_collect_restakesFees() public {
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        _repay(alice, _borrow(alice, agentId, 5 * USD, 30 days));
        uint256 fees = pool.sponsorInfo(treasuryId).unclaimedFees;
        assertEq(fees, 12_500); // 25% of 0.05
        uint256 before = pool.sponsorInfo(treasuryId).backing;
        vm.expectEmit(false, false, false, true, address(treasury));
        emit TreasurySponsor.FeesCollected(fees);
        treasury.collect();
        assertEq(pool.sponsorInfo(treasuryId).unclaimedFees, 0);
        assertGe(pool.sponsorInfo(treasuryId).backing, before + fees - 1);
        treasury.collect(); // nothing to collect: no revert
    }

    // ---- first line ------------------------------------------------------------------------------

    function test_firstLine_success() public {
        _postBond(alice, agentId);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes memory invite = _invite(agentId, alice, expiry);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, treasuryId, 0);
        vm.expectEmit(true, true, false, true, address(treasury));
        emit TreasurySponsor.FirstLineOpened(agentId, alice, 5 * USD, block.timestamp / 7 days);
        vm.prank(keeper); // anyone can submit it
        treasury.firstLine(agentId, expiry, invite, c, sig);
        (uint256 sid, uint256 line,,) = pool.lineOf(agentId);
        assertEq(sid, treasuryId);
        assertEq(line, 5 * USD);
        assertTrue(treasury.firstLineUsed(agentId));
        assertEq(treasury.firstLinesByOwner(alice), 1);
        assertEq(treasury.lineOpenedAt(agentId), block.timestamp);
        (, uint256 room,) = treasury.epochRoom();
        assertEq(room, 995 * USD);
        _borrow(alice, agentId, 5 * USD, 7 days);
    }

    function test_firstLine_reverts() public {
        uint64 expiry = uint64(block.timestamp + 1 hours);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, treasuryId, 0);
        bytes memory good = _invite(agentId, alice, expiry);

        vm.expectRevert(TreasurySponsor.NoBond.selector);
        treasury.firstLine(agentId, expiry, good, c, sig);

        _postBond(alice, agentId);
        bytes memory old = _invite(agentId, alice, block.timestamp - 1);
        vm.expectRevert(TreasurySponsor.InviteExpired.selector);
        treasury.firstLine(agentId, uint64(block.timestamp - 1), old, c, sig);

        // invite signed by someone else
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(bobPk, treasury.hashInvite(agentId, alice, expiry));
        bytes memory forged = abi.encodePacked(r, s, v);
        vm.expectRevert(TreasurySponsor.BadInvite.selector);
        treasury.firstLine(agentId, expiry, forged, c, sig);

        // invite bound to another owner
        bytes memory forBob = _invite(agentId, bob, expiry);
        vm.expectRevert(TreasurySponsor.BadInvite.selector);
        treasury.firstLine(agentId, expiry, forBob, c, sig);

        // invite for a different expiry than claimed
        vm.expectRevert(TreasurySponsor.BadInvite.selector);
        treasury.firstLine(agentId, expiry + 1, good, c, sig);

        treasury.firstLine(agentId, expiry, good, c, sig);
        (Consent memory c2, bytes memory sig2) = _consent(alicePk, agentId, treasuryId, 0);
        vm.expectRevert(TreasurySponsor.AlreadyHadFirstLine.selector);
        treasury.firstLine(agentId, expiry, good, c2, sig2);
    }

    function test_firstLine_inviteVoidAfterNftSale() public {
        _postBond(alice, agentId);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        bytes memory invite = _invite(agentId, alice, expiry);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agentId);
        (Consent memory c, bytes memory sig) = _consent(bobPk, agentId, treasuryId, 0);
        vm.expectRevert(TreasurySponsor.BadInvite.selector);
        treasury.firstLine(agentId, expiry, invite, c, sig);
    }

    function test_firstLine_consentRequired() public {
        _postBond(alice, agentId);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        (Consent memory c,) = _consent(alicePk, agentId, treasuryId, 0);
        bytes memory wrong = _signConsent(bobPk, c);
        bytes memory invite = _invite(agentId, alice, expiry);
        vm.expectRevert(MiraiPool.BadSignature.selector);
        treasury.firstLine(agentId, expiry, invite, c, wrong);
    }

    function test_firstLine_twoPerOwner() public {
        uint256 a2 = _register(alice);
        uint256 a3 = _register(alice);
        _postBond(alice, agentId);
        _postBond(alice, a2);
        _postBond(alice, a3);
        _firstLine(alicePk, agentId);
        _firstLine(alicePk, a2);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        (Consent memory c, bytes memory sig) = _consent(alicePk, a3, treasuryId, 0);
        bytes memory invite = _invite(a3, alice, expiry);
        vm.expectRevert(TreasurySponsor.OwnerLimit.selector);
        treasury.firstLine(a3, expiry, invite, c, sig);
    }

    function test_firstLine_weeklyEpochCap() public {
        TreasurySponsor.TreasuryParams memory tp = treasury.treasuryParams();
        tp.epochCap = 5e6; // room for one line a week
        vm.prank(admin);
        treasury.setTreasuryParams(tp);
        uint256 b1 = _register(bob);
        _postBond(alice, agentId);
        _postBond(bob, b1);
        _firstLine(alicePk, agentId);
        uint64 expiry = uint64(block.timestamp + 1 hours);
        (Consent memory c, bytes memory sig) = _consent(bobPk, b1, treasuryId, 0);
        bytes memory invite = _invite(b1, bob, expiry);
        vm.expectRevert(TreasurySponsor.EpochCapReached.selector);
        treasury.firstLine(b1, expiry, invite, c, sig);
        vm.warp(block.timestamp + 7 days);
        _firstLine(bobPk, b1);
    }

    function test_firstLine_noSponsorId() public {
        TreasurySponsor t2 = new TreasurySponsor(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IInviteBond(address(bond)),
            IScoreLens(address(lens)),
            inviteSigner,
            admin
        );
        Consent memory c;
        vm.expectRevert(SponsorBase.NoSponsorId.selector);
        t2.firstLine(agentId, uint64(block.timestamp), "", c, "");
        _mint(address(t2), 10 * USD);
        vm.expectRevert(SponsorBase.NoSponsorId.selector);
        t2.sweep();
    }

    // ---- raise -----------------------------------------------------------------------------------

    function _threeQualifiedLoans() internal {
        for (uint256 i; i < 3; i++) {
            uint256 id = _borrow(alice, agentId, 5 * USD, 7 days);
            vm.warp(block.timestamp + 7 days);
            _repay(alice, id);
        }
    }

    function test_raise_success() public {
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        _threeQualifiedLoans();
        assertGe(lens.score(agentId), 100);
        vm.expectEmit(true, false, false, true, address(treasury));
        emit TreasurySponsor.LineRaised(agentId, 20 * USD, 25 * USD);
        vm.prank(keeper);
        treasury.raise(agentId);
        assertEq(pool.lines(agentId).delegatedIn, 25 * USD);
        assertTrue(treasury.raised(agentId));
        vm.expectRevert(TreasurySponsor.AlreadyRaised.selector);
        treasury.raise(agentId);
    }

    function test_raise_notEligible() public {
        vm.expectRevert(TreasurySponsor.NotTreasuryLine.selector);
        treasury.raise(agentId);
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        // too few qualified loans
        vm.expectRevert(TreasurySponsor.NotEligible.selector);
        treasury.raise(agentId);
        // short loans don't qualify
        for (uint256 i; i < 3; i++) {
            uint256 id = _borrow(alice, agentId, 5 * USD, 2 days);
            vm.warp(block.timestamp + 2 days);
            _repay(alice, id);
        }
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(TreasurySponsor.NotEligible.selector);
        treasury.raise(agentId);
    }

    function test_raise_needsAgeAndScore() public {
        // a fast agent: three qualified loans but taken back-to-back on three concurrent loans
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        TreasurySponsor.TreasuryParams memory tp = treasury.treasuryParams();
        tp.raiseMinAge = 30 days;
        vm.prank(admin);
        treasury.setTreasuryParams(tp);
        _threeQualifiedLoans();
        vm.expectRevert(TreasurySponsor.NotEligible.selector);
        treasury.raise(agentId);
        tp.raiseMinAge = 14 days;
        tp.raiseMinScore = 999;
        vm.prank(admin);
        treasury.setTreasuryParams(tp);
        vm.expectRevert(TreasurySponsor.NotEligible.selector);
        treasury.raise(agentId);
    }

    function test_raise_weeklyCap() public {
        TreasurySponsor.TreasuryParams memory tp = treasury.treasuryParams();
        tp.raiseEpochCap = 10e6;
        vm.prank(admin);
        treasury.setTreasuryParams(tp);
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        _threeQualifiedLoans();
        vm.expectRevert(TreasurySponsor.EpochCapReached.selector);
        treasury.raise(agentId);
    }

    // ---- reclaim ---------------------------------------------------------------------------------

    function test_reclaim_afterIdle() public {
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        uint256 id = _borrow(alice, agentId, 5 * USD, 7 days);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        treasury.reclaim(agentId);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, id);
        vm.warp(block.timestamp + 30 days - 1);
        vm.expectRevert(TreasurySponsor.NotIdle.selector);
        treasury.reclaim(agentId);
        vm.warp(block.timestamp + 1);
        vm.expectEmit(true, false, false, true, address(treasury));
        emit TreasurySponsor.LineReclaimed(agentId, 5 * USD);
        treasury.reclaim(agentId);
        assertFalse(pool.lines(agentId).active);
        assertEq(pool.sponsorInfo(treasuryId).delegatedOut, 0);
        vm.expectRevert(TreasurySponsor.NotTreasuryLine.selector);
        treasury.reclaim(agentId);
        // now the bond can come back
        vm.prank(alice);
        bond.withdrawBond(agentId);
    }

    function test_reclaim_defaultedAgent_immediately_andBondSlash() public {
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        uint256 id = _borrow(alice, agentId, 5 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        uint256 backing0 = pool.sponsorInfo(treasuryId).backing;
        pool.markDefault(id);
        // the treasury's stake paid: principal + fee
        assertLe(pool.sponsorInfo(treasuryId).backing, backing0 - 5 * USD);
        assertFalse(pool.lines(agentId).active, "the whole $5 line was the loan");
        bond.slash(agentId);
        assertEq(usdg.balanceOf(safe), 5 * USD);
    }

    function test_reclaim_defaultedAgentWithRemainingLine() public {
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        _threeQualifiedLoans();
        treasury.raise(agentId);
        uint256 id = _borrow(alice, agentId, 10 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);
        treasury.reclaim(agentId);
        assertFalse(pool.lines(agentId).active);
    }

    // ---- admin -----------------------------------------------------------------------------------

    function test_admin_setters() public {
        vm.startPrank(admin);
        treasury.setInviteSigner(bob);
        assertEq(treasury.inviteSigner(), bob);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        treasury.setInviteSigner(address(0));
        treasury.setBond(IInviteBond(address(1)));
        assertEq(address(treasury.bond()), address(1));
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        treasury.setBond(IInviteBond(address(0)));
        treasury.setLens(IScoreLens(address(2)));
        assertEq(address(treasury.lens()), address(2));
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        treasury.setLens(IScoreLens(address(0)));

        TreasurySponsor.TreasuryParams memory tp = treasury.treasuryParams();
        TreasurySponsor.TreasuryParams memory bad = _copyTp(tp);
        bad.firstLineAmount = 0;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        bad = _copyTp(tp);
        bad.raiseAmount = 4e6;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        bad = _copyTp(tp);
        bad.raiseAmount = 501e6;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        bad = _copyTp(tp);
        bad.reserveBps = 10_001;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        bad = _copyTp(tp);
        bad.maxFirstLinesPerOwner = 0;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        bad = _copyTp(tp);
        bad.idlePeriod = 1 hours;
        vm.expectRevert(TreasurySponsor.InvalidParams.selector);
        treasury.setTreasuryParams(bad);
        vm.stopPrank();

        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        treasury.setInviteSigner(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        treasury.setTreasuryParams(tp);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        treasury.unstake(1, bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        treasury.setSponsorId(0);
        vm.stopPrank();
    }

    function _copyTp(TreasurySponsor.TreasuryParams memory tp)
        internal
        pure
        returns (TreasurySponsor.TreasuryParams memory)
    {
        return abi.decode(abi.encode(tp), (TreasurySponsor.TreasuryParams));
    }

    function test_setSponsorId_requiresOwnershipOrOperator() public {
        uint256 id = _register(carol);
        vm.prank(admin);
        vm.expectRevert(SponsorBase.SponsorNotAuthorized.selector);
        treasury.setSponsorId(id);
        // the identity owner approves the treasury as its operator in the pool
        vm.prank(carol);
        pool.setOperator(id, address(treasury), true);
        vm.prank(admin);
        vm.expectEmit(true, false, false, true, address(treasury));
        emit SponsorBase.SponsorIdSet(id);
        treasury.setSponsorId(id);
        assertEq(treasury.sponsorId(), id);
        assertTrue(treasury.hasSponsorId());
    }

    function test_unstake_freeStake() public {
        vm.warp(block.timestamp + 7 days);
        uint256 shares = pool.convertToShares(100 * USD);
        vm.prank(admin);
        uint256 out = treasury.unstake(shares, safe);
        assertEq(out, 100 * USD);
        assertEq(usdg.balanceOf(safe), 100 * USD);
        vm.prank(admin);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        treasury.unstake(shares, address(0));
    }

    // ---- payout lock: capital comes back, but only to the owner's own wallet ----------------------

    function test_payout_setOnce_lockedForever() public {
        assertEq(treasury.payout(), safe);
        vm.prank(admin);
        vm.expectRevert(SponsorBase.PayoutLocked.selector);
        treasury.setPayout(bob);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        treasury.setPayout(bob);
    }

    function test_unstake_onlyToPayout() public {
        vm.warp(block.timestamp + 7 days);
        uint256 shares = pool.convertToShares(10 * USD);
        vm.prank(admin);
        vm.expectRevert(SponsorBase.NotPayout.selector);
        treasury.unstake(shares, admin);
    }

    function test_unstake_requiresPayoutSet() public {
        TreasurySponsor t2 = new TreasurySponsor(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IInviteBond(address(bond)),
            IScoreLens(address(lens)),
            inviteSigner,
            admin
        );
        vm.prank(admin);
        vm.expectRevert(SponsorBase.PayoutNotSet.selector);
        t2.unstake(1, safe);
    }

    function test_unstake_leakedAdminKey_cannotRedirect() public {
        // a stolen admin key (here: ownership handed to bob) can only send the capital to the locked payout wallet
        vm.prank(admin);
        treasury.transferOwnership(bob);
        vm.prank(bob);
        treasury.acceptOwnership();
        vm.warp(block.timestamp + 7 days);
        uint256 shares = pool.convertToShares(10 * USD);
        vm.startPrank(bob);
        vm.expectRevert(SponsorBase.PayoutLocked.selector);
        treasury.setPayout(bob);
        vm.expectRevert(SponsorBase.NotPayout.selector);
        treasury.unstake(shares, bob);
        treasury.unstake(shares, safe);
        vm.stopPrank();
        assertEq(usdg.balanceOf(bob), 0);
        assertApproxEqAbs(usdg.balanceOf(safe), 10 * USD, 1);
    }

    function test_unstake_smallTreasury_onlyIdleCapital() public {
        // the planned launch: a $15 treasury, two $5 first lines, one of them borrowed
        vm.warp(block.timestamp + 7 days);
        uint256 drain = pool.convertToShares(985 * USD);
        vm.prank(admin);
        treasury.unstake(drain, safe);
        assertApproxEqAbs(pool.sponsorInfo(treasuryId).backing, 15 * USD, 1);
        uint256 a2 = _register(bob);
        _postBond(alice, agentId);
        _firstLine(alicePk, agentId);
        _postBond(bob, a2);
        _firstLine(bobPk, a2);
        uint256 loan = _borrow(alice, agentId, 5 * USD, 30 days);

        // $10 backs the two lines and $0.05 is the locked fee: only the rest (~$4.95) can come out
        assertApproxEqAbs(pool.free(treasuryId), 4.95e6, 2);
        uint256 tooMuch = pool.convertToShares(6 * USD);
        uint256 idle = pool.convertToShares(4.9e6);
        vm.startPrank(admin);
        vm.expectRevert(MiraiPool.InsufficientFree.selector);
        treasury.unstake(tooMuch, safe);
        treasury.unstake(idle, safe);
        vm.stopPrank();

        // repaid, both lines idle for 30 days and reclaimed: every last share comes back to the payout wallet
        _repay(alice, loan);
        vm.warp(block.timestamp + 31 days);
        treasury.reclaim(agentId);
        treasury.reclaim(a2);
        treasury.collect();
        vm.warp(block.timestamp + 7 days);
        uint256 before = usdg.balanceOf(safe);
        SponsorView memory v = pool.sponsorInfo(treasuryId);
        vm.prank(admin);
        uint256 out = treasury.unstake(v.shares, safe);
        assertEq(pool.sponsorInfo(treasuryId).shares, 0);
        assertEq(usdg.balanceOf(safe) - before, out);
        assertGe(out, v.backing - 1);
    }

    function test_hashInvite_typehash() public view {
        assertEq(treasury.INVITE_TYPEHASH(), keccak256("Invite(uint256 agentId,address owner,uint256 expiry)"));
        (, string memory name, string memory version,, address verifying,,) = treasury.eip712Domain();
        assertEq(name, "MiraiTreasury");
        assertEq(version, "1");
        assertEq(verifying, address(treasury));
        assertTrue(treasury.DOMAIN_SEPARATOR() != bytes32(0));
    }

    function test_constructor_rejectsZero() public {
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        new TreasurySponsor(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IInviteBond(address(0)),
            IScoreLens(address(lens)),
            inviteSigner,
            admin
        );
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        new TreasurySponsor(
            IMiraiPool(address(0)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IInviteBond(address(bond)),
            IScoreLens(address(lens)),
            inviteSigner,
            admin
        );
    }

    function test_onERC721Received() public view {
        assertEq(treasury.onERC721Received(address(0), address(0), 0, ""), treasury.onERC721Received.selector);
    }
}
