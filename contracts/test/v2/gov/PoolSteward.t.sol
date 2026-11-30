// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Params} from "../../../src/MiraiTypes.sol";
import {IIdentityRegistry} from "../../../src/interfaces/IIdentityRegistry.sol";
import {PoolSteward} from "../../../src/v2/gov/PoolSteward.sol";
import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {IStewardPool} from "../../../src/v2/gov/interfaces/IGovDeps.sol";

import {GovTestBase} from "./GovTestBase.sol";

contract PoolStewardTest is GovTestBase {
    // ---------------------------------------------------------------------------------------------
    // Taking the pool
    // ---------------------------------------------------------------------------------------------

    function test_acceptance_stewardOwnsThePool() public view {
        assertEq(pool.owner(), address(steward));
        assertTrue(steward.ownsPool());
        assertEq(steward.assetsMark(), pool.totalAssets());
        assertEq(steward.owner(), address(timelock));
        assertFalse(steward.halted());
    }

    function test_acceptance_needsThePoolOwnerToStartIt() public {
        PoolSteward other = new PoolSteward(IStewardPool(address(pool)), address(router), address(timelock), guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(other)));
        other.acceptPoolOwnership();
    }

    function test_acceptance_aPausedPoolStaysPausedAsAHalt() public {
        MiraiPool p2 = new MiraiPool(IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin);
        PoolSteward s2 = new PoolSteward(IStewardPool(address(p2)), address(router), address(timelock), guardian);
        vm.startPrank(admin);
        p2.pause();
        p2.transferOwnership(address(s2));
        vm.stopPrank();
        s2.acceptPoolOwnership();
        assertTrue(s2.halted());
        assertTrue(p2.paused());
        s2.syncPool(); // nobody but the timelock lifts a halt
        assertTrue(p2.paused());
        _viaTimelock(address(s2), abi.encodeCall(GuardianPause.setHalted, (false)));
        assertFalse(p2.paused());
    }

    function test_oldOwnerHasNoPowerLeft() public {
        Params memory p = _defaultParams();
        vm.startPrank(admin);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, admin));
        pool.setParams(p);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, admin));
        pool.pause();
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // setParams policy
    // ---------------------------------------------------------------------------------------------

    function test_setParams_throughTheTimelock() public {
        Params memory p = _defaultParams();
        p.feeBps = 150;
        p.maxLoan = 1_000e6;
        _viaTimelock(address(steward), abi.encodeCall(PoolSteward.setParams, (p)));
        assertEq(pool.getParams().feeBps, 150);
        assertEq(pool.getParams().maxLoan, 1_000e6);
    }

    function test_setParams_onlyTheTimelock() public {
        Params memory p = _defaultParams();
        address[3] memory callers = [govSafe, admin, guardian];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, callers[i]));
            steward.setParams(p);
        }
    }

    function test_setParams_timelockCannotExecuteEarly() public {
        Params memory p = _defaultParams();
        bytes memory data = abi.encodeCall(PoolSteward.setParams, (p));
        vm.prank(govSafe);
        timelock.schedule(address(steward), 0, data, bytes32(0), bytes32(uint256(77)), TL_DELAY);
        vm.warp(block.timestamp + TL_DELAY - 1);
        vm.prank(govSafe);
        vm.expectRevert();
        timelock.execute(address(steward), 0, data, bytes32(0), bytes32(uint256(77)));
        // and a stranger can neither schedule nor execute
        vm.prank(stranger);
        vm.expectRevert();
        timelock.schedule(address(steward), 0, data, bytes32(0), bytes32(uint256(78)), TL_DELAY);
    }

    function test_setParams_outOfPolicyRevertsThroughTheTimelock() public {
        Params memory p = _defaultParams();
        p.feeBps = 300; // the pool itself would accept up to 500
        _viaTimelockExpectRevert(
            address(steward),
            abi.encodeCall(PoolSteward.setParams, (p)),
            abi.encodeWithSelector(PoolSteward.FeeOutOfPolicy.selector, 300)
        );
        assertEq(pool.getParams().feeBps, 100);
    }

    function test_checkParams_eachRule() public {
        Params memory p;

        p = _defaultParams();
        p.feeBps = 24;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.FeeOutOfPolicy.selector, 24));
        steward.checkParams(p);

        p = _defaultParams();
        p.feeBps = 201;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.FeeOutOfPolicy.selector, 201));
        steward.checkParams(p);

        p = _defaultParams();
        p.sponsorFeeBps = 3001;
        p.protocolFeeBps = 0;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.SponsorShareOutOfPolicy.selector, 3001));
        steward.checkParams(p);

        p = _defaultParams();
        p.protocolFeeBps = 3001;
        p.sponsorFeeBps = 0;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.ProtocolShareOutOfPolicy.selector, 3001));
        steward.checkParams(p);

        p = _defaultParams();
        p.sponsorFeeBps = 3000;
        p.protocolFeeBps = 2600; // lenders 4,400 < 4,500
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.LenderShareOutOfPolicy.selector, 4400));
        steward.checkParams(p);

        p = _defaultParams();
        p.keeperBounty = 1;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.KeeperBountyOutOfPolicy.selector, 1));
        steward.checkParams(p);

        p = _defaultParams();
        p.maxLoan = 5_001e6;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.LoanSizeOutOfPolicy.selector, 5e6, 5_001e6));
        steward.checkParams(p);

        p = _defaultParams();
        p.minLoan = 0.5e6;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.LoanSizeOutOfPolicy.selector, 0.5e6, 500e6));
        steward.checkParams(p);

        p = _defaultParams();
        p.minTerm = 12 hours;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.TermOutOfPolicy.selector, 12 hours, 30 days));
        steward.checkParams(p);

        p = _defaultParams();
        p.maxTerm = 61 days;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.TermOutOfPolicy.selector, 1 days, 61 days));
        steward.checkParams(p);

        p = _defaultParams();
        p.grace = 15 days;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.GraceOutOfPolicy.selector, 15 days));
        steward.checkParams(p);

        p = _defaultParams();
        p.minStake = 0;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.MinStakeOutOfPolicy.selector, 0));
        steward.checkParams(p);

        p = _defaultParams();
        p.maxUtilizationBps = 7_999;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.UtilizationOutOfPolicy.selector, 7_999));
        steward.checkParams(p);

        p = _defaultParams();
        p.minScoreTerm = 1 hours;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.ScoreTermOutOfPolicy.selector, 1 hours));
        steward.checkParams(p);

        p = _defaultParams();
        p.earlyExitBps = 101;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.EarlyExitOutOfPolicy.selector, 101, 7 days));
        steward.checkParams(p);

        p = _defaultParams();
        p.reserveFloor = 9e6;
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.ReserveFloorOutOfPolicy.selector, 9e6));
        steward.checkParams(p);

        // the pool's launch parameters are inside the policy
        steward.checkParams(_defaultParams());
        assertTrue(steward.isWithinPolicy(pool.getParams()));
    }

    /// @dev Whatever the timelock asks for, the pool's parameters stay inside the policy.
    function testFuzz_setParams_neverLeavesThePolicy(Params memory p) public {
        vm.prank(address(timelock));
        try steward.setParams(p) {
            // accepted: it must be inside the policy and it is now the pool's
            steward.checkParams(p);
            assertEq(pool.getParams().feeBps, p.feeBps);
        } catch {}
        steward.checkParams(pool.getParams());
    }

    /// @dev Same, with every field drawn near the policy's edges so both sides of each bound are hit.
    function testFuzz_setParams_nearTheEdges(uint256 seed) public {
        Params memory p = _defaultParams();
        p.feeBps = uint16(bound(seed, 20, 210));
        p.sponsorFeeBps = uint16(bound(seed >> 8, 2900, 3100));
        p.protocolFeeBps = uint16(bound(seed >> 16, 2400, 3100));
        p.keeperBounty = uint64(bound(seed >> 24, 0, 1));
        p.maxLoan = uint64(bound(seed >> 32, 4_990e6, 5_010e6));
        p.minTerm = uint32(bound(seed >> 64, 1 days - 10, 1 days + 10));
        p.maxTerm = uint32(bound(seed >> 96, 60 days - 10, 60 days + 10));
        p.grace = uint32(bound(seed >> 128, 14 days - 10, 14 days + 10));
        p.maxUtilizationBps = uint16(bound(seed >> 160, 7_990, 10_010));
        p.earlyExitBps = uint16(bound(seed >> 176, 95, 105));
        vm.prank(address(timelock));
        try steward.setParams(p) {
            steward.checkParams(p);
        } catch {}
        steward.checkParams(pool.getParams());
        Params memory q = pool.getParams();
        assertLe(q.feeBps, 200);
        assertGe(q.feeBps, 25);
        assertEq(q.keeperBounty, 0);
        assertGe(10_000 - uint256(q.sponsorFeeBps) - q.protocolFeeBps, 4_500);
        assertLe(q.maxLoan, 5_000e6);
        assertLe(q.maxTerm, 60 days);
        assertGe(q.maxUtilizationBps, 8_000);
    }

    /// @dev Parameters drawn inside the policy are always accepted (the policy is not stricter than stated).
    function testFuzz_setParams_insidePolicyAccepted(uint256 seed) public {
        Params memory p = _defaultParams();
        p.feeBps = uint16(bound(seed, 25, 200));
        p.sponsorFeeBps = uint16(bound(seed >> 16, 0, 3000));
        p.protocolFeeBps = uint16(bound(seed >> 32, 0, 5500 - p.sponsorFeeBps > 3000 ? 3000 : 5500 - p.sponsorFeeBps));
        p.minLoan = uint64(bound(seed >> 48, 1e6, 100e6));
        p.maxLoan = uint64(bound(seed >> 80, p.minLoan, 5_000e6));
        p.minTerm = uint32(bound(seed >> 112, 1 days, 10 days));
        p.maxTerm = uint32(bound(seed >> 128, p.minTerm, 60 days));
        p.grace = uint32(bound(seed >> 144, 1 days, 14 days));
        p.maxUtilizationBps = uint16(bound(seed >> 160, 8000, 10_000));
        vm.prank(address(timelock));
        steward.setParams(p);
        assertEq(pool.getParams().maxTerm, p.maxTerm);
    }

    function test_setCustodian_throughTheTimelock() public {
        _viaTimelock(address(steward), abi.encodeCall(PoolSteward.setCustodian, (carol, true)));
        assertTrue(pool.isCustodian(carol));
    }

    // ---------------------------------------------------------------------------------------------
    // Reserve
    // ---------------------------------------------------------------------------------------------

    function test_withdrawReserve_neverBelowTheKeep() public {
        _deposit(lender, 2_000e6);
        _fundReserve(300e6);
        uint256 keep = steward.reserveKeep(); // max(50, 5% of 2,000) = 100
        assertEq(keep, 100e6);
        _viaTimelockExpectRevert(
            address(steward),
            abi.encodeCall(PoolSteward.withdrawReserve, (safe, 201e6)),
            abi.encodeWithSelector(PoolSteward.BelowKeep.selector, 300e6, 201e6, 100e6)
        );
        _viaTimelock(address(steward), abi.encodeCall(PoolSteward.withdrawReserve, (safe, 200e6)));
        assertEq(pool.reserve(), 100e6);
        assertEq(usdg.balanceOf(safe), 200e6);
    }

    function test_setKeep_bounds() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadKeep.selector, 24e6, 500));
        steward.setKeep(24e6, 500);
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadKeep.selector, 50e6, 99));
        steward.setKeep(50e6, 99);
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadKeep.selector, 50e6, 2001));
        steward.setKeep(50e6, 2001);
        steward.setKeep(200e6, 1000);
        vm.stopPrank();
        assertEq(steward.keepAbs(), 200e6);
        assertEq(steward.keepBps(), 1000);
    }

    function test_keepNeverUnderThePoolsOwnFloor() public {
        Params memory p = _defaultParams();
        p.reserveFloor = 400e6;
        vm.prank(address(timelock));
        steward.setParams(p);
        assertEq(steward.reserveKeep(), 400e6);
    }

    // ---------------------------------------------------------------------------------------------
    // Sweep
    // ---------------------------------------------------------------------------------------------

    function test_sweep_sendsTheExcessToTheRouter() public {
        _deposit(lender, 2_000e6);
        _fundReserve(300e6);
        vm.prank(stranger);
        uint256 sent = steward.sweep();
        assertEq(sent, 200e6);
        assertEq(usdg.balanceOf(address(router)), 200e6);
        assertEq(pool.reserve(), 100e6);
        assertEq(steward.lastSweepAt(), block.timestamp);
    }

    function test_sweep_onceADay() public {
        _deposit(lender, 2_000e6);
        _fundReserve(300e6);
        steward.sweep();
        _fundReserve(100e6);
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.SweepTooSoon.selector, block.timestamp + 1 days));
        steward.sweep();
        vm.warp(block.timestamp + 1 days);
        assertEq(steward.sweep(), 100e6);
    }

    function test_sweep_underTheMinimumChangesNothing() public {
        _deposit(lender, 2_000e6);
        _fundReserve(109e6); // 9 above the keep of 100
        assertEq(steward.sweep(), 0);
        assertEq(steward.lastSweepAt(), 0);
        assertEq(pool.reserve(), 109e6);
    }

    function test_sweep_aLenderLeavingJustBeforeCannotShrinkTheKeep() public {
        _deposit(lender, 1_000e6);
        _deposit(lender2, 9_000e6);
        _fundReserve(600e6);
        steward.sweep(); // keep = 5% of 10,000 = 500; sends 100, mark = 10,000
        assertEq(pool.reserve(), 500e6);

        vm.warp(block.timestamp + 1 days);
        _fundReserve(100e6);
        // the big lender leaves right before the sweep: total assets fall to ~1,000
        uint256 shares = pool.sharesOf(lender2);
        vm.prank(lender2);
        pool.withdraw(shares, lender2, 0);
        // the keep is still measured against the 10,000 of the last sweep
        assertEq(steward.reserveKeep(), 500e6);
        assertEq(steward.sweep(), 100e6);
        assertEq(pool.reserve(), 500e6);
    }

    function test_sweep_stopsWhilePaused() public {
        _deposit(lender, 2_000e6);
        _fundReserve(300e6);
        vm.prank(guardian);
        steward.pause(1 days);
        vm.expectRevert(GuardianPause.ContractPaused.selector);
        steward.sweep();
    }

    function test_sweep_borrowAndRepayAroundItChangeNothing() public {
        _deposit(lender, 2_000e6);
        uint256 sid = _enroll(sponsorEoa, 500e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 400e6, 0);
        uint256 loanId = _borrow(alice, agentId, 400e6, 7 days);
        _fundReserve(300e6);
        uint256 keepWithLoan = steward.reserveKeep();
        _repay(alice, loanId);
        // repaying moves principal back to liquid, so total assets (the keep's base) barely move (only the fee)
        assertGe(steward.reserveKeep(), keepWithLoan);
    }

    function test_setRouter() public {
        vm.prank(address(timelock));
        vm.expectRevert(PoolSteward.ZeroAddress.selector);
        steward.setRouter(address(0));
        vm.prank(address(timelock));
        steward.setRouter(stranger);
        assertEq(steward.router(), stranger);
    }

    // ---------------------------------------------------------------------------------------------
    // Pause mirroring
    // ---------------------------------------------------------------------------------------------

    function test_guardianPause_pausesThePoolButNeverTheExits() public {
        _deposit(lender, 1_000e6);
        uint256 sid = _enroll(sponsorEoa, 200e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 100e6, 0);
        uint256 loanId = _borrow(alice, agentId, 50e6, 7 days);
        uint256 loan2 = _borrow(alice, agentId, 50e6, 7 days);

        vm.prank(guardian);
        steward.pause(3 days);
        assertTrue(pool.paused());

        // new risk stops
        _mint(lender2, 10e6);
        vm.startPrank(lender2);
        usdg.approve(address(pool), 10e6);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.deposit(10e6, lender2, 0);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        pool.borrow(agentId, 5e6, 1 days, alice, type(uint256).max);

        // exits keep working: repay, withdraw, markDefault
        _repay(alice, loanId);
        uint256 shares = pool.sharesOf(lender) / 10;
        vm.prank(lender);
        pool.withdraw(shares, lender, 0);
        vm.prank(guardian); // the guardian cannot unpause with any call
        steward.syncPool();
        assertTrue(pool.paused());
        _markDefault(loan2); // warps past the pause too
        assertEq(uint8(pool.loans(loan2).status), 3);
    }

    function test_guardianPause_endsOnlyByExpiryOrTheTimelock() public {
        vm.prank(guardian);
        steward.pause(2 days);
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        steward.liftPause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        steward.setHalted(false);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        steward.setGuardian(guardian);
        vm.stopPrank();
        assertTrue(pool.paused());

        vm.warp(block.timestamp + 2 days);
        assertTrue(pool.paused()); // the pool has no expiry of its own...
        vm.prank(stranger);
        steward.syncPool(); // ...so anyone ends it once the guardian's pause ran out
        assertFalse(pool.paused());
    }

    function test_guardianPause_liftedEarlyByTheTimelock() public {
        vm.prank(guardian);
        steward.pause(7 days);
        vm.prank(address(timelock));
        steward.liftPause();
        assertFalse(pool.paused());
        assertFalse(steward.paused());
        // the cooldown counts from the lift
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(GuardianPause.PauseCoolingDown.selector, block.timestamp + 7 days));
        steward.pause(1 days);
    }

    function test_halt_outlastsTheGuardianPause() public {
        vm.prank(guardian);
        steward.pause(1 days);
        vm.prank(address(timelock));
        steward.setHalted(true);
        vm.warp(block.timestamp + 2 days);
        steward.syncPool();
        assertTrue(pool.paused());
        vm.prank(address(timelock));
        steward.setHalted(false);
        assertFalse(pool.paused());
    }

    function test_unhaltDuringAGuardianPause_keepsThePoolPaused() public {
        vm.prank(address(timelock));
        steward.setHalted(true);
        vm.prank(guardian);
        steward.pause(2 days);
        vm.prank(address(timelock));
        steward.setHalted(false);
        assertTrue(pool.paused());
        vm.warp(block.timestamp + 2 days);
        steward.syncPool();
        assertFalse(pool.paused());
    }

    // ---------------------------------------------------------------------------------------------
    // Handback
    // ---------------------------------------------------------------------------------------------

    function test_handback_announcedThenExecutedThenAccepted() public {
        _viaTimelock(address(steward), abi.encodeCall(PoolSteward.proposeHandback, (address(timelock))));
        uint256 readyAt = steward.handbackReadyAt();
        assertEq(readyAt, block.timestamp + 3 days);

        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.HandbackNotReady.selector, readyAt));
        steward.executeHandback();

        vm.warp(readyAt);
        address[] memory targets = new address[](2);
        targets[0] = address(steward);
        targets[1] = address(pool);
        bytes[] memory datas = new bytes[](2);
        datas[0] = abi.encodeCall(PoolSteward.executeHandback, ());
        datas[1] = abi.encodeWithSignature("acceptOwnership()");
        _viaTimelockBatch(targets, datas);
        assertEq(pool.owner(), address(timelock));
        assertFalse(steward.ownsPool());
    }

    function test_handback_expiresAfterItsWindow() public {
        vm.prank(address(timelock));
        steward.proposeHandback(address(timelock));
        uint256 readyAt = steward.handbackReadyAt();
        vm.warp(readyAt + 14 days + 1);
        vm.prank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.HandbackExpired.selector, readyAt + 14 days));
        steward.executeHandback();
    }

    function test_handback_cancelAfterExecutionClearsThePendingOwner() public {
        vm.startPrank(address(timelock));
        steward.proposeHandback(stranger);
        vm.warp(block.timestamp + 3 days);
        steward.executeHandback();
        assertEq(pool.pendingOwner(), stranger);
        vm.expectRevert(PoolSteward.NoHandback.selector);
        steward.executeHandback(); // once only
        steward.cancelHandback();
        vm.stopPrank();
        assertEq(pool.pendingOwner(), address(0));
        vm.prank(stranger);
        vm.expectRevert();
        pool.acceptOwnership();
        assertEq(pool.owner(), address(steward));
    }

    function test_handback_aNewProposalClearsAnUnacceptedOne() public {
        vm.startPrank(address(timelock));
        steward.proposeHandback(stranger);
        vm.warp(block.timestamp + 3 days);
        steward.executeHandback();
        steward.proposeHandback(address(timelock));
        vm.stopPrank();
        assertEq(pool.pendingOwner(), address(0));
    }

    function test_handback_badTargets() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadHandbackTarget.selector, address(0)));
        steward.proposeHandback(address(0));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadHandbackTarget.selector, address(steward)));
        steward.proposeHandback(address(steward));
        vm.expectRevert(abi.encodeWithSelector(PoolSteward.BadHandbackTarget.selector, address(pool)));
        steward.proposeHandback(address(pool));
        vm.stopPrank();
        vm.prank(govSafe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, govSafe));
        steward.proposeHandback(govSafe);
    }

    function test_renounceIsDisabled() public {
        vm.prank(address(timelock));
        vm.expectRevert(GuardianPause.RenounceDisabled.selector);
        steward.renounceOwnership();
        assertEq(steward.owner(), address(timelock));
    }

    function test_timelockCanMoveTheStewardToANewTimelock() public {
        address[] memory roles = new address[](1);
        roles[0] = govSafe;
        TimelockController tl2 = new TimelockController(3 days, roles, roles, address(0));
        _viaTimelock(address(steward), abi.encodeWithSignature("transferOwnership(address)", address(tl2)));
        assertEq(steward.pendingOwner(), address(tl2));
        bytes memory data = abi.encodeWithSignature("acceptOwnership()");
        vm.prank(govSafe);
        tl2.schedule(address(steward), 0, data, bytes32(0), bytes32(0), 3 days);
        vm.warp(block.timestamp + 3 days);
        vm.prank(govSafe);
        tl2.execute(address(steward), 0, data, bytes32(0), bytes32(0));
        assertEq(steward.owner(), address(tl2));
    }
}
