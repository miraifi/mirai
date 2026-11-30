// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {Consent, Line, Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {ISponsorHook} from "../../../src/interfaces/ISponsorHook.sol";
import {SponsorBase} from "../../../src/base/SponsorBase.sol";
import {EthosLane} from "../../../src/v2/gov/EthosLane.sol";
import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {DefaultBreaker} from "../../../src/v2/gov/base/DefaultBreaker.sol";

import {GovTestBase} from "./GovTestBase.sol";
import {Mock1271Signer} from "./mocks/GovMocks.sol";

contract EthosLaneTest is GovTestBase {
    uint256 internal profileCounter = 1000;

    function setUp() public override {
        super.setUp();
        _deposit(lender, 5_000e6);
        _fundLane(500e6);
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _attest(uint256 agentId, address owner_, uint256 profileId, uint256 score)
        internal
        view
        returns (EthosLane.EthosAttestation memory a, bytes memory sig)
    {
        a = EthosLane.EthosAttestation({
            agentId: agentId, owner: owner_, profileId: profileId, score: score, issuedAt: block.timestamp
        });
        sig = _signAttestation(attesterPk, a);
    }

    function _signAttestation(uint256 pk, EthosLane.EthosAttestation memory a) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, lane.hashAttestation(a));
        return abi.encodePacked(r, s, v);
    }

    /// @dev Register a fresh agent for the owner of `pk` and open its lane line with a new profile id.
    function _openFor(uint256 pk) internal returns (uint256 agentId) {
        address owner_ = vm.addr(pk);
        agentId = _register(owner_);
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, owner_, ++profileCounter, 1500);
        (Consent memory c, bytes memory csig) = _consent(pk, agentId, laneId, 0);
        lane.open(a, asig, c, csig);
    }

    function _expectOpenRevert(uint256 pk, uint256 agentId, uint256 profileId, uint256 score, bytes memory err)
        internal
    {
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, vm.addr(pk), profileId, score);
        (Consent memory c, bytes memory csig) = _consent(pk, agentId, laneId, 0);
        vm.expectRevert(err);
        lane.open(a, asig, c, csig);
    }

    // ---------------------------------------------------------------------------------------------
    // Opening
    // ---------------------------------------------------------------------------------------------

    function test_open_givesANewAgentA25DollarLine() public {
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, alice, 42, 1400);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);
        vm.expectEmit(true, true, true, true, address(lane));
        emit EthosLane.LaneLineOpened(agentId, alice, 42, 1400, 25e6);
        vm.prank(stranger); // a relayer may submit
        lane.open(a, asig, c, csig);

        (uint256 sid, uint256 line,,) = pool.lineOf(agentId);
        assertEq(sid, laneId);
        assertEq(line, 25e6);
        assertTrue(lane.ownerUsed(alice));
        assertTrue(lane.profileUsed(42));
        assertEq(lane.laneLine(agentId).owner, alice);
        assertEq(pool.sponsorInfo(laneId).maxTerm, 14 days);

        // the agent can borrow it, within the lane's term cap
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSignature("TermOutOfBounds()"));
        pool.borrow(agentId, 25e6, 15 days, alice, type(uint256).max);
        _borrow(alice, agentId, 25e6, 14 days);
    }

    function test_open_scoreBelowTheBar() public {
        uint256 agentId = _register(alice);
        _expectOpenRevert(alicePk, agentId, 1, 1399, abi.encodeWithSelector(EthosLane.ScoreTooLow.selector, 1399, 1400));
    }

    function test_open_attestationAge() public {
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a,) = _attest(agentId, alice, 1, 1500);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);

        a.issuedAt = block.timestamp + 1;
        bytes memory sig = _signAttestation(attesterPk, a);
        vm.expectRevert(EthosLane.AttestationFromFuture.selector);
        lane.open(a, sig, c, csig);

        a.issuedAt = block.timestamp - 1 hours - 1;
        sig = _signAttestation(attesterPk, a);
        vm.expectRevert(EthosLane.AttestationExpired.selector);
        lane.open(a, sig, c, csig);

        a.issuedAt = block.timestamp - 1 hours;
        sig = _signAttestation(attesterPk, a);
        lane.open(a, sig, c, csig);
    }

    function test_open_onlyTheAttesterSigns() public {
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a,) = _attest(agentId, alice, 1, 1500);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);
        bytes memory forged = _signAttestation(alicePk, a);
        vm.expectRevert(EthosLane.BadAttestation.selector);
        lane.open(a, forged, c, csig);

        // a signature over different fields does not carry over
        bytes memory good = _signAttestation(attesterPk, a);
        a.score = 2800;
        vm.expectRevert(EthosLane.BadAttestation.selector);
        lane.open(a, good, c, csig);
    }

    function test_open_needsAnEthosProfile() public {
        uint256 agentId = _register(alice);
        _expectOpenRevert(alicePk, agentId, 0, 2000, abi.encodeWithSelector(EthosLane.BadAttestation.selector));
    }

    function test_open_attestationBoundToTheCurrentOwner() public {
        uint256 agentId = _register(alice);
        // attested for alice, then the agent moves to bob
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, alice, 1, 1500);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agentId);
        (Consent memory c, bytes memory csig) = _consent(bobPk, agentId, laneId, 0);
        vm.expectRevert(EthosLane.AttestationMismatch.selector);
        lane.open(a, asig, c, csig);
    }

    function test_open_consentForAnotherAgentRefused() public {
        uint256 agentId = _register(alice);
        uint256 other = _register(alice);
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, alice, 1, 1500);
        (Consent memory c, bytes memory csig) = _consent(alicePk, other, laneId, 0);
        vm.expectRevert(EthosLane.AttestationMismatch.selector);
        lane.open(a, asig, c, csig);
    }

    function test_open_aContractAttester() public {
        Mock1271Signer wallet = new Mock1271Signer(vm.addr(0xBEEF));
        vm.prank(address(timelock));
        lane.setAttester(address(wallet));
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a,) = _attest(agentId, alice, 1, 1500);
        bytes memory sig = _signAttestation(0xBEEF, a);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);
        lane.open(a, sig, c, csig);
        assertEq(lane.linesOpened(), 1);
    }

    function test_open_onePerOwnerProfileAndAgent() public {
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, alice, 7, 1500);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);
        lane.open(a, asig, c, csig);

        // same owner, a second agent
        uint256 second = _register(alice);
        _expectOpenRevert(alicePk, second, 8, 1500, abi.encodeWithSelector(EthosLane.OwnerUsed.selector));
        // another owner, same Ethos profile
        uint256 bobAgent = _register(bob);
        _expectOpenRevert(bobPk, bobAgent, 7, 1500, abi.encodeWithSelector(EthosLane.ProfileUsed.selector));
        // the same agent after its line was reclaimed and sold
        vm.warp(block.timestamp + 30 days);
        lane.reclaim(agentId);
        vm.prank(alice);
        registry.transferFrom(alice, carol, agentId);
        _expectOpenRevert(carolPk, agentId, 9, 1500, abi.encodeWithSelector(EthosLane.AgentUsed.selector));
    }

    function test_open_newAgentsOnly() public {
        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 10e6, 0);
        vm.prank(alice);
        pool.leave(agentId);
        _expectOpenRevert(alicePk, agentId, 1, 1500, abi.encodeWithSelector(EthosLane.NotNewAgent.selector));
    }

    function test_open_ownerWithADefaultIsBlocked() public {
        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 old = _register(bob);
        _vouch(sponsorEoa, sid, bobPk, old, 10e6, 0);
        uint256 loanId = _borrow(bob, old, 10e6, 1 days);
        _markDefault(loanId);
        uint256 fresh = _register(bob);
        _expectOpenRevert(bobPk, fresh, 1, 1500, abi.encodeWithSelector(EthosLane.AgentBlocked.selector));
    }

    function test_open_epochCap() public {
        for (uint256 i; i < 5; i++) {
            _openFor(0x5000 + i);
        }
        uint256 agentId = _register(vm.addr(0x6000));
        _expectOpenRevert(0x6000, agentId, 1, 1500, abi.encodeWithSelector(EthosLane.EpochFull.selector));
        vm.warp(block.timestamp + 1 days);
        _openFor(0x6001);
        (, uint256 linesLeft,) = lane.room();
        assertEq(linesLeft, 4);
    }

    function test_open_outstandingCap() public {
        EthosLane.LaneParams memory lp = lane.laneParams();
        lp.maxOutstanding = 50e6;
        vm.prank(address(timelock));
        lane.setLaneParams(lp);
        _openFor(0x5001);
        _openFor(0x5002);
        uint256 agentId = _register(vm.addr(0x5003));
        _expectOpenRevert(0x5003, agentId, 1, 1500, abi.encodeWithSelector(EthosLane.OutstandingCap.selector));
        assertFalse(lane.isOpen());
    }

    function test_open_stopsWhilePausedOrWithoutBacking() public {
        vm.prank(guardian);
        lane.pause(1 days);
        uint256 agentId = _register(alice);
        _expectOpenRevert(alicePk, agentId, 1, 1500, abi.encodeWithSelector(GuardianPause.ContractPaused.selector));
        assertFalse(lane.isOpen());
    }

    // ---------------------------------------------------------------------------------------------
    // Reclaim
    // ---------------------------------------------------------------------------------------------

    function test_reclaim_idleLine() public {
        uint256 agentId = _openFor(alicePk);
        vm.expectRevert(EthosLane.NotReclaimable.selector);
        lane.reclaim(agentId);
        vm.warp(block.timestamp + 30 days);
        vm.prank(stranger);
        lane.reclaim(agentId);
        assertFalse(pool.lines(agentId).active);
        assertEq(pool.sponsorInfo(laneId).delegatedOut, 0);
    }

    function test_reclaim_idleClockRestartsOnRepay() public {
        uint256 agentId = _openFor(alicePk);
        vm.warp(block.timestamp + 20 days);
        uint256 loanId = _borrow(alice, agentId, 10e6, 7 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, loanId);
        vm.warp(block.timestamp + 29 days);
        vm.expectRevert(EthosLane.NotReclaimable.selector);
        lane.reclaim(agentId);
        vm.warp(block.timestamp + 1 days);
        lane.reclaim(agentId);
    }

    function test_reclaim_aSaleFreesTheUnusedLineEvenWithALoanOpen() public {
        uint256 agentId = _openFor(alicePk);
        _borrow(alice, agentId, 10e6, 7 days);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agentId);
        lane.reclaim(agentId);
        Line memory l = pool.lines(agentId);
        assertEq(l.delegatedIn, 10e6);
        assertEq(l.principalOut, 10e6);
        // the buyer cannot draw the seller's credibility
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSignature("ExceedsAvailable()"));
        pool.borrow(agentId, 5e6, 1 days, bob, type(uint256).max);
    }

    function test_reclaim_onlyOurLines() public {
        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 10e6, 0);
        vm.warp(block.timestamp + 60 days);
        vm.expectRevert(EthosLane.NotReclaimable.selector);
        lane.reclaim(agentId);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults and the breaker
    // ---------------------------------------------------------------------------------------------

    function test_default_burnsTheLaneRootNeverTheLenders() public {
        uint256 agentId = _openFor(alicePk);
        uint256 loanId = _borrow(alice, agentId, 20e6, 7 days);
        uint256 priceBefore = pool.sharePrice();
        uint256 sharesBefore = pool.sponsorInfo(laneId).shares;
        _markDefault(loanId);
        assertGe(pool.sharePrice(), priceBefore);
        assertLt(pool.sponsorInfo(laneId).shares, sharesBefore);
        assertTrue(lane.defaultProcessed(loanId));
        assertEq(lane.defaultsProcessed(), 1);
        assertEq(lane.breakerWindowLoss(), 20e6 + pool.loans(loanId).fee);
        // the unused 5 USDG went back to the root at once
        assertFalse(pool.lines(agentId).active);
        assertEq(pool.sponsorInfo(laneId).delegatedOut, 0);
    }

    function test_breaker_tripsAfterTheLossLimitAndOnlyTheTimelockClearsIt() public {
        uint256[4] memory loans;
        for (uint256 i; i < 4; i++) {
            uint256 pk = 0x7000 + i;
            uint256 opened = _openFor(pk);
            loans[i] = _borrow(vm.addr(pk), opened, 25e6, 7 days);
            vm.warp(block.timestamp + 1 days); // one line per day keeps under the epoch cap anyway
        }
        for (uint256 i; i < 4; i++) {
            _markDefault(loans[i]);
        }
        assertTrue(lane.breakerTripped());
        uint256 agentId = _register(vm.addr(0x7100));
        _expectOpenRevert(0x7100, agentId, 1, 1500, abi.encodeWithSelector(DefaultBreaker.BreakerIsTripped.selector));

        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        lane.clearBreaker();
        _viaTimelock(address(lane), abi.encodeCall(EthosLane.clearBreaker, ()));
        assertFalse(lane.breakerTripped());
        _openFor(0x7101);
    }

    function test_default_aFailedHookBlocksNewLinesUntilProcessed() public {
        uint256 agentId = _openFor(alicePk);
        uint256 loanId = _borrow(alice, agentId, 25e6, 7 days);
        vm.mockCallRevert(address(lane), abi.encodeWithSelector(ISponsorHook.onDefault.selector), "");
        _markDefault(loanId);
        vm.clearMockedCalls();
        assertFalse(lane.defaultProcessed(loanId));

        uint256 other = _register(bob);
        _expectOpenRevert(bobPk, other, 1, 1500, abi.encodeWithSelector(EthosLane.DefaultsPending.selector));

        vm.prank(stranger);
        lane.processDefault(loanId);
        assertTrue(lane.defaultProcessed(loanId));
        lane.processDefault(loanId); // repeat is a no-op
        assertEq(lane.defaultsProcessed(), 1);
        // processed: the lane opens again
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(other, bob, 1, 1500);
        (Consent memory c, bytes memory csig) = _consent(bobPk, other, laneId, 0);
        lane.open(a, asig, c, csig);
        assertEq(pool.lines(other).sponsorId, laneId);
    }

    function test_processDefault_refusesOtherLoans() public {
        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 10e6, 0);
        uint256 loanId = _borrow(alice, agentId, 10e6, 1 days);
        _markDefault(loanId);
        vm.expectRevert(EthosLane.NotOurLoan.selector);
        lane.processDefault(loanId);
        vm.prank(stranger);
        vm.expectRevert(SponsorBase.NotPool.selector);
        lane.onDefault(loanId, agentId, 0);
    }

    // ---------------------------------------------------------------------------------------------
    // Fees, funding, settings
    // ---------------------------------------------------------------------------------------------

    function test_collect_restakesOrSendsToTheRouter() public {
        uint256 agentId = _openFor(alicePk);
        uint256 loanId = _borrow(alice, agentId, 25e6, 14 days);
        vm.warp(block.timestamp + 14 days);
        _repay(alice, loanId);
        uint256 fees = pool.sponsorInfo(laneId).unclaimedFees;
        assertGt(fees, 0);
        uint256 sharesBefore = pool.sponsorInfo(laneId).shares;
        lane.collect();
        assertGt(pool.sponsorInfo(laneId).shares, sharesBefore);

        vm.prank(address(timelock));
        lane.setFeeRecipient(address(router));
        uint256 loan2 = _borrow(alice, agentId, 25e6, 14 days);
        vm.warp(block.timestamp + 14 days);
        _repay(alice, loan2);
        uint256 fees2 = pool.sponsorInfo(laneId).unclaimedFees;
        lane.collect();
        assertEq(usdg.balanceOf(address(router)), fees2);
        vm.expectRevert(SponsorBase.ZeroAmount.selector);
        lane.collect();
    }

    function test_setLaneParams_boundsAndTermCap() public {
        EthosLane.LaneParams memory lp = lane.laneParams();
        lp.minScore = 2801;
        vm.prank(address(timelock));
        vm.expectRevert(EthosLane.InvalidParams.selector);
        lane.setLaneParams(lp);
        lp = lane.laneParams();
        lp.lineAmount = 101e6;
        vm.prank(address(timelock));
        vm.expectRevert(EthosLane.InvalidParams.selector);
        lane.setLaneParams(lp);
        lp = lane.laneParams();
        lp.maxLoanTerm = 7 days;
        lp.minScore = 1600;
        _viaTimelock(address(lane), abi.encodeCall(EthosLane.setLaneParams, (lp)));
        assertEq(pool.sponsorInfo(laneId).maxTerm, 7 days);
        assertEq(lane.laneParams().minScore, 1600);
        vm.prank(govSafe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, govSafe));
        lane.setLaneParams(lp);
    }

    function test_unstake_onlyToThePayoutThroughTheTimelock() public {
        uint256 shares = pool.sponsorInfo(laneId).shares / 2;
        vm.prank(address(timelock));
        vm.expectRevert(SponsorBase.NotPayout.selector);
        lane.unstake(shares, stranger);
        vm.warp(block.timestamp + 8 days); // past the early-exit window
        _viaTimelock(address(lane), abi.encodeCall(SponsorBase.unstake, (shares, safe)));
        assertGt(usdg.balanceOf(safe), 0);
    }

    /// @dev Any score at or above the bar opens; any below is refused.
    function testFuzz_open_scoreBar(uint256 score) public {
        score = bound(score, 0, 5000);
        uint256 agentId = _register(alice);
        (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, alice, 1, score);
        (Consent memory c, bytes memory csig) = _consent(alicePk, agentId, laneId, 0);
        if (score < 1400) {
            vm.expectRevert(abi.encodeWithSelector(EthosLane.ScoreTooLow.selector, score, 1400));
            lane.open(a, asig, c, csig);
        } else {
            lane.open(a, asig, c, csig);
            assertEq(pool.lines(agentId).delegatedIn, 25e6);
        }
    }

    /// @dev However many owners try within one epoch, the lane never exceeds its caps.
    function testFuzz_open_capsHold(uint8 n) public {
        n = uint8(bound(n, 1, 30));
        uint256 opened;
        for (uint256 i; i < n; i++) {
            uint256 pk = 0x9000 + i;
            address o = vm.addr(pk);
            uint256 agentId = _register(o);
            (EthosLane.EthosAttestation memory a, bytes memory asig) = _attest(agentId, o, 50_000 + i, 2000);
            (Consent memory c, bytes memory csig) = _consent(pk, agentId, laneId, 0);
            try lane.open(a, asig, c, csig) {
                opened++;
            } catch {}
        }
        assertLe(opened, 5);
        assertLe(pool.sponsorInfo(laneId).delegatedOut, lane.laneParams().maxOutstanding);
        assertEq(pool.sponsorInfo(laneId).delegatedOut, opened * 25e6);
    }
}
