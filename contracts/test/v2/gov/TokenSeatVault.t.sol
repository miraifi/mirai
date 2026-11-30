// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {Consent, Line, LoanStatus} from "../../../src/MiraiTypes.sol";
import {IMiraiPool} from "../../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../../src/interfaces/IIdentityRegistry.sol";
import {IPriceOracle} from "../../../src/interfaces/IPriceOracle.sol";
import {ISponsorHook} from "../../../src/interfaces/ISponsorHook.sol";
import {SponsorBase} from "../../../src/base/SponsorBase.sol";
import {TokenSeatVault} from "../../../src/v2/gov/TokenSeatVault.sol";
import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {DefaultBreaker} from "../../../src/v2/gov/base/DefaultBreaker.sol";

import {GovTestBase} from "./GovTestBase.sol";

contract TokenSeatVaultTest is GovTestBase {
    uint256 internal constant STAKE_25 = 50_000e18; // exactly what a 25 USDG line needs at 2,000 per USDG

    function setUp() public override {
        super.setUp();
        _deposit(lender, 10_000e6);
        _fundSeatVault(2_000e6);
        address[3] memory owners = [alice, bob, carol];
        for (uint256 i; i < owners.length; i++) {
            mirai.mint(owners[i], 10_000_000e18);
            vm.prank(owners[i]);
            mirai.approve(address(vault), type(uint256).max);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _open(uint256 pk, uint256 agentId, uint256 stake, uint256 line) internal {
        (Consent memory c, bytes memory sig) = _consent(pk, agentId, vaultId, 0);
        vm.prank(vm.addr(pk));
        vault.open(agentId, stake, line, c, sig);
    }

    function _newSeat(uint256 pk, uint256 stake, uint256 line) internal returns (uint256 agentId) {
        agentId = _register(vm.addr(pk));
        _open(pk, agentId, stake, line);
    }

    function _expectOpenRevert(uint256 pk, uint256 agentId, uint256 stake, uint256 line, bytes memory err) internal {
        (Consent memory c, bytes memory sig) = _consent(pk, agentId, vaultId, 0);
        vm.prank(vm.addr(pk));
        vm.expectRevert(err);
        vault.open(agentId, stake, line, c, sig);
    }

    function _setParams(TokenSeatVault.SeatParams memory sp) internal {
        vm.prank(address(timelock));
        vault.setSeatParams(sp);
    }

    // ---------------------------------------------------------------------------------------------
    // Opening
    // ---------------------------------------------------------------------------------------------

    function test_open_ownerStakesTheVaultBacksTheLine() public {
        uint256 agentId = _register(alice);
        uint256 balBefore = mirai.balanceOf(alice);
        vm.expectEmit(true, true, false, true, address(vault));
        emit TokenSeatVault.SeatOpened(agentId, alice, STAKE_25, 25e6);
        _open(alicePk, agentId, STAKE_25, 25e6);

        TokenSeatVault.Seat memory s = vault.seats(agentId);
        assertEq(s.owner, alice);
        assertEq(s.staked, STAKE_25);
        assertEq(vault.totalStaked(), STAKE_25);
        assertEq(mirai.balanceOf(address(vault)), STAKE_25);
        assertEq(mirai.balanceOf(alice), balBefore - STAKE_25);
        (uint256 sid, uint256 line,,) = pool.lineOf(agentId);
        assertEq(sid, vaultId);
        assertEq(line, 25e6);
        // the root's USDG fully backs it
        assertGe(pool.sponsorInfo(vaultId).backing, pool.sponsorInfo(vaultId).delegatedOut);
        assertEq(pool.sponsorInfo(vaultId).maxTerm, 10 days);
        _borrow(alice, agentId, 25e6, 10 days);
    }

    function test_open_onlyTheAgentsOwner() public {
        uint256 agentId = _register(alice);
        // bob, with alice's consent in hand, still cannot stake behind her agent
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, vaultId, 0);
        vm.prank(bob);
        vm.expectRevert(SponsorBase.NotAgentOwner.selector);
        vault.open(agentId, STAKE_25, 25e6, c, sig);
    }

    function test_open_stakeAndLineRules() public {
        uint256 agentId = _register(alice);
        _expectOpenRevert(
            alicePk,
            agentId,
            STAKE_25 - 1,
            25e6,
            abi.encodeWithSelector(TokenSeatVault.InsufficientStake.selector, STAKE_25 - 1, STAKE_25)
        );
        _expectOpenRevert(
            alicePk, agentId, STAKE_25, 24e6, abi.encodeWithSelector(TokenSeatVault.LineOutOfRange.selector)
        );
        _expectOpenRevert(
            alicePk, agentId, 1_000_000e18, 101e6, abi.encodeWithSelector(TokenSeatVault.LineOutOfRange.selector)
        );
        _open(alicePk, agentId, STAKE_25, 25e6);
        _expectOpenRevert(
            alicePk, agentId, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.SeatAlreadyOpen.selector)
        );
    }

    function test_open_ownerCooldown() public {
        _newSeat(alicePk, STAKE_25, 25e6);
        uint256 second = _register(alice);
        _expectOpenRevert(
            alicePk,
            second,
            STAKE_25,
            25e6,
            abi.encodeWithSelector(TokenSeatVault.Cooldown.selector, block.timestamp + 7 days)
        );
        vm.warp(block.timestamp + 7 days);
        _open(alicePk, second, STAKE_25, 25e6);
    }

    function test_open_epochAndVouchCaps() public {
        TokenSeatVault.SeatParams memory sp = vault.seatParams();
        sp.epochCap = 60e6;
        _setParams(sp);
        _newSeat(alicePk, 100_000e18, 50e6);
        uint256 b = _register(bob);
        _expectOpenRevert(bobPk, b, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.EpochCapReached.selector));
        vm.warp(block.timestamp + 7 days);
        sp.vouchCap = 70e6;
        _setParams(sp);
        _expectOpenRevert(bobPk, b, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.VouchCapReached.selector));
        sp.vouchCap = 75e6;
        _setParams(sp);
        _open(bobPk, b, STAKE_25, 25e6);
    }

    function test_open_needsTheRootsFreeBacking() public {
        TokenSeatVault empty = new TokenSeatVault(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IERC20(address(mirai)),
            IPriceOracle(address(oracle)),
            address(0),
            address(this),
            guardian
        );
        uint256 rootId = empty.registerIdentity();
        empty.setSizing(1, 1e30, STAKE_PER_USD);
        _mint(address(this), 10e6);
        usdg.approve(address(empty), 10e6);
        empty.fund(10e6);
        uint256 agentId = _register(alice);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, rootId, 0);
        vm.startPrank(alice);
        mirai.approve(address(empty), type(uint256).max);
        vm.expectRevert(TokenSeatVault.InsufficientCapacity.selector);
        empty.open(agentId, STAKE_25, 25e6, c, sig);
        vm.stopPrank();
    }

    function test_open_tokenAndSizingMustBeSet() public {
        TokenSeatVault v2 = new TokenSeatVault(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IERC20(address(0)),
            IPriceOracle(address(0)),
            address(0),
            address(this),
            guardian
        );
        uint256 rootId = v2.registerIdentity();
        uint256 agentId = _register(alice);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, rootId, 0);
        vm.prank(alice);
        vm.expectRevert(TokenSeatVault.TokenNotSet.selector);
        v2.open(agentId, STAKE_25, 25e6, c, sig);
        v2.setToken(IERC20(address(mirai)));
        vm.expectRevert(TokenSeatVault.TokenAlreadySet.selector);
        v2.setToken(IERC20(address(usdg)));
        vm.prank(alice);
        vm.expectRevert(TokenSeatVault.SizingNotSet.selector);
        v2.open(agentId, STAKE_25, 25e6, c, sig);
        assertEq(v2.sink(), DEAD);
    }

    function test_open_historyGateAndBlockedAgents() public {
        TokenSeatVault.SeatParams memory sp = vault.seatParams();
        sp.minRepaid = 1;
        _setParams(sp);
        uint256 agentId = _register(alice);
        _expectOpenRevert(
            alicePk, agentId, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.NotEnoughHistory.selector)
        );
        sp.minRepaid = 0;
        _setParams(sp);

        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 bad = _register(bob);
        _vouch(sponsorEoa, sid, bobPk, bad, 10e6, 0);
        _markDefault(_borrow(bob, bad, 10e6, 1 days));
        uint256 fresh = _register(bob);
        _expectOpenRevert(bobPk, fresh, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.AgentBlocked.selector));
    }

    function test_open_stopsWhilePaused() public {
        vm.prank(guardian);
        vault.pause(1 days);
        uint256 agentId = _register(alice);
        _expectOpenRevert(
            alicePk, agentId, STAKE_25, 25e6, abi.encodeWithSelector(GuardianPause.ContractPaused.selector)
        );
    }

    // ---------------------------------------------------------------------------------------------
    // Owner actions
    // ---------------------------------------------------------------------------------------------

    function test_addStake_andRaise() public {
        uint256 agentId = _newSeat(alicePk, STAKE_25, 25e6);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(TokenSeatVault.InsufficientStake.selector, STAKE_25, 100_000e18));
        vault.raise(agentId, 50e6);
        vm.prank(alice);
        vault.addStake(agentId, STAKE_25);
        vm.prank(alice);
        vault.raise(agentId, 50e6);
        assertEq(pool.lines(agentId).delegatedIn, 50e6);
        vm.prank(alice);
        vm.expectRevert(TokenSeatVault.LineOutOfRange.selector);
        vault.raise(agentId, 101e6);
        vm.prank(bob);
        vm.expectRevert(TokenSeatVault.NotSeatOwner.selector);
        vault.addStake(agentId, 1e18);
    }

    function test_withdrawExcess_keepsTheLineCovered() public {
        uint256 agentId = _newSeat(alicePk, 3 * STAKE_25, 25e6);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(TokenSeatVault.InsufficientStake.selector, STAKE_25 - 1, STAKE_25));
        vault.withdrawExcess(agentId, 2 * STAKE_25 + 1);
        vault.withdrawExcess(agentId, 2 * STAKE_25);
        vm.stopPrank();
        assertEq(vault.seats(agentId).staked, STAKE_25);
        assertEq(vault.totalStaked(), STAKE_25);
    }

    function test_close_returnsEveryTokenAndTheLine() public {
        uint256 agentId = _newSeat(alicePk, STAKE_25, 25e6);
        uint256 loanId = _borrow(alice, agentId, 10e6, 7 days);
        vm.prank(alice);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.close(agentId);
        vm.prank(stranger);
        vm.expectRevert(TokenSeatVault.NotSeatOwner.selector);
        vault.close(agentId);
        _repay(alice, loanId);
        uint256 bal = mirai.balanceOf(alice);
        vm.prank(alice);
        vault.close(agentId);
        assertEq(mirai.balanceOf(alice), bal + STAKE_25);
        assertFalse(pool.lines(agentId).active);
        assertEq(vault.totalStaked(), 0);
        assertEq(vault.openSeats(), 0);
        assertEq(vault.seats(agentId).owner, address(0));
    }

    // ---------------------------------------------------------------------------------------------
    // Sales, idle seats, sizing
    // ---------------------------------------------------------------------------------------------

    function test_sale_anyoneTrimsAndClosesEveryTokenBackToTheSeller() public {
        uint256 agentId = _newSeat(alicePk, STAKE_25, 25e6);
        uint256 loanId = _borrow(alice, agentId, 10e6, 7 days);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agentId);

        // the buyer cannot act on the seat
        vm.prank(bob);
        vm.expectRevert(TokenSeatVault.NotSeatOwner.selector);
        vault.addStake(agentId, 1e18);
        // anyone trims the unused line so the buyer cannot draw on the seller's stake
        vm.prank(stranger);
        vault.refresh(agentId);
        assertEq(pool.lines(agentId).delegatedIn, 10e6);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSignature("ExceedsAvailable()"));
        pool.borrow(agentId, 5e6, 1 days, bob, type(uint256).max);

        _repay(bob, loanId);
        uint256 bal = mirai.balanceOf(alice);
        vm.prank(stranger);
        vault.close(agentId);
        assertEq(mirai.balanceOf(alice), bal + STAKE_25);
        assertEq(mirai.balanceOf(bob), 10_000_000e18);
    }

    function test_expire_idleSeatsGoHomeWhole() public {
        uint256 agentId = _newSeat(alicePk, STAKE_25, 25e6);
        vm.warp(block.timestamp + 20 days);
        uint256 loanId = _borrow(alice, agentId, 10e6, 7 days);
        vm.warp(block.timestamp + 7 days);
        _repay(alice, loanId);
        vm.warp(block.timestamp + 29 days);
        vm.expectRevert(TokenSeatVault.NotIdle.selector);
        vault.expire(agentId);
        vm.warp(block.timestamp + 1 days);
        uint256 bal = mirai.balanceOf(alice);
        vm.prank(stranger);
        vault.expire(agentId);
        assertEq(mirai.balanceOf(alice), bal + STAKE_25);
        assertEq(pool.sponsorInfo(vaultId).delegatedOut, 0);
    }

    function test_resize_followsThePriceWithinBounds() public {
        // price halves: the size doubles at once
        oracle.setPrice(address(mirai), 500, block.timestamp, false);
        vm.prank(stranger);
        assertEq(vault.resize(), 4_000e18);
        vm.expectRevert(TokenSeatVault.Unchanged.selector);
        vault.resize();

        // price x8: the size falls at most by half, once a day
        oracle.setPrice(address(mirai), 4_000, block.timestamp, false);
        assertEq(vault.resize(), 2_000e18);
        vm.expectRevert(abi.encodeWithSelector(TokenSeatVault.CutTooSoon.selector, block.timestamp + 1 days));
        vault.resize();
        vm.warp(block.timestamp + 1 days);
        oracle.setPrice(address(mirai), 4_000, block.timestamp, true);
        vm.expectRevert(TokenSeatVault.PriceVolatile.selector);
        vault.resize();
        oracle.setPrice(address(mirai), 4_000, block.timestamp, false);
        assertEq(vault.resize(), 1_000e18);
        vm.warp(block.timestamp + 1 days);
        oracle.setPrice(address(mirai), 4_000, block.timestamp, false);
        assertEq(vault.resize(), 500e18); // the target

        // stale or broken prices are unusable
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(TokenSeatVault.PriceUnusable.selector);
        vault.resize();
        oracle.setBroken(true);
        vm.expectRevert(TokenSeatVault.PriceUnusable.selector);
        vault.resize();
        oracle.setBroken(false);

        // a collapse is clamped at the owner's ceiling
        oracle.setPrice(address(mirai), 1, block.timestamp, true);
        assertEq(vault.resize(), 1_000_000e18);
    }

    function test_refresh_trimsAnUndercoveredSeatToWhatItsStakeCovers() public {
        uint256 agentId = _newSeat(alicePk, 2 * STAKE_25, 50e6);
        _borrow(alice, agentId, 10e6, 7 days);
        oracle.setPrice(address(mirai), 500, block.timestamp, false);
        vault.resize(); // 4,000 per USDG: 100,000 tokens cover 25 USDG
        vm.prank(stranger);
        vault.refresh(agentId);
        assertEq(pool.lines(agentId).delegatedIn, 25e6);
        vm.expectRevert(TokenSeatVault.NothingToTrim.selector);
        vault.refresh(agentId);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    function test_default_burns75PercentToTheSinkAndReturnsTheRest() public {
        uint256 agentId = _newSeat(alicePk, 100_000e18, 25e6);
        uint256 loanId = _borrow(alice, agentId, 25e6, 7 days);
        uint256 price = pool.sharePrice();
        uint256 bal = mirai.balanceOf(alice);
        _markDefault(loanId);
        assertEq(mirai.balanceOf(DEAD), 75_000e18);
        assertEq(mirai.balanceOf(alice), bal + 25_000e18);
        assertEq(vault.totalStaked(), 0);
        assertEq(vault.seats(agentId).owner, address(0));
        assertGe(pool.sharePrice(), price);
        assertEq(vault.defaultsProcessed(), 1);
        assertGe(pool.sponsorInfo(vaultId).backing, pool.sponsorInfo(vaultId).delegatedOut);
    }

    function test_default_withAnotherLoanOpen_waitsThenSettles() public {
        uint256 agentId = _newSeat(alicePk, 100_000e18, 50e6);
        uint256 l1 = _borrow(alice, agentId, 25e6, 3 days);
        uint256 l2 = _borrow(alice, agentId, 25e6, 10 days);
        _markDefault(l1);
        TokenSeatVault.Seat memory s = vault.seats(agentId);
        assertTrue(s.slashed);
        assertEq(s.staked, 25_000e18);
        assertEq(mirai.balanceOf(DEAD), 75_000e18);
        // no more drawing, no withdrawal while the other loan runs
        vm.prank(alice);
        vm.expectRevert(TokenSeatVault.SeatSlashedAlready.selector);
        vault.withdrawExcess(agentId, 1);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.close(agentId);
        _repay(alice, l2);
        uint256 bal = mirai.balanceOf(alice);
        vm.prank(stranger);
        vault.close(agentId);
        assertEq(mirai.balanceOf(alice), bal + 25_000e18);
    }

    function test_default_secondDefaultBurnsNothingMore() public {
        uint256 agentId = _newSeat(alicePk, 100_000e18, 50e6);
        uint256 l1 = _borrow(alice, agentId, 25e6, 3 days);
        uint256 l2 = _borrow(alice, agentId, 25e6, 4 days);
        _markDefault(l1);
        _markDefault(l2);
        assertEq(mirai.balanceOf(DEAD), 75_000e18);
        assertEq(vault.seats(agentId).owner, address(0));
        assertEq(vault.defaultsProcessed(), 2);
    }

    /// @dev The exploit a failed hook would open: the owner closes before the burn. Refused until processed.
    function test_default_aFailedHookCannotBeUsedToEscapeTheBurn() public {
        uint256 agentId = _newSeat(alicePk, 100_000e18, 25e6);
        uint256 loanId = _borrow(alice, agentId, 25e6, 7 days);
        vm.mockCallRevert(address(vault), abi.encodeWithSelector(ISponsorHook.onDefault.selector), "");
        _markDefault(loanId);
        vm.clearMockedCalls();
        assertFalse(vault.defaultProcessed(loanId));

        vm.startPrank(alice);
        vm.expectRevert(TokenSeatVault.DefaultPending.selector);
        vault.close(agentId);
        vm.expectRevert(TokenSeatVault.DefaultPending.selector);
        vault.withdrawExcess(agentId, 1e18);
        vm.stopPrank();
        vm.warp(block.timestamp + 60 days);
        vm.expectRevert(TokenSeatVault.DefaultPending.selector);
        vault.expire(agentId);
        uint256 b = _register(bob);
        _expectOpenRevert(bobPk, b, STAKE_25, 25e6, abi.encodeWithSelector(TokenSeatVault.DefaultsPending.selector));

        vault.processDefault(loanId);
        assertEq(mirai.balanceOf(DEAD), 75_000e18);
        assertEq(vault.seats(agentId).owner, address(0));
    }

    function test_breaker_stopsNewSeatsAfterTheLossLimit() public {
        TokenSeatVault.SeatParams memory sp = vault.seatParams();
        sp.breakerLoss = 40e6;
        sp.ownerCooldown = 0;
        _setParams(sp);
        uint256 a1 = _newSeat(alicePk, 200_000e18, 25e6);
        uint256 a2 = _newSeat(alicePk, 200_000e18, 25e6);
        uint256 l1 = _borrow(alice, a1, 25e6, 3 days);
        uint256 l2 = _borrow(alice, a2, 25e6, 3 days);
        _markDefault(l1);
        assertFalse(vault.breakerTripped());
        _markDefault(l2);
        assertTrue(vault.breakerTripped());
        uint256 b = _register(bob);
        _expectOpenRevert(bobPk, b, STAKE_25, 25e6, abi.encodeWithSelector(DefaultBreaker.BreakerIsTripped.selector));
        vm.prank(address(timelock));
        vault.clearBreaker();
        _freshPrice();
        _open(bobPk, b, STAKE_25, 25e6);
    }

    function test_processDefault_onlyOurLoans() public {
        uint256 sid = _enroll(sponsorEoa, 100e6);
        uint256 agentId = _register(alice);
        _vouch(sponsorEoa, sid, alicePk, agentId, 10e6, 0);
        uint256 loanId = _borrow(alice, agentId, 10e6, 1 days);
        _markDefault(loanId);
        vm.expectRevert(TokenSeatVault.NotOurLoan.selector);
        vault.processDefault(loanId);
    }

    // ---------------------------------------------------------------------------------------------
    // Settings and fees
    // ---------------------------------------------------------------------------------------------

    function test_settings_onlyTheTimelockAndWithinBounds() public {
        TokenSeatVault.SeatParams memory sp = vault.seatParams();
        vm.prank(govSafe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, govSafe));
        vault.setSeatParams(sp);
        sp.burnBps = 4999;
        vm.prank(address(timelock));
        vm.expectRevert(TokenSeatVault.InvalidParams.selector);
        vault.setSeatParams(sp);
        sp = vault.seatParams();
        sp.coverBps = 9999;
        vm.prank(address(timelock));
        vm.expectRevert(TokenSeatVault.InvalidParams.selector);
        vault.setSeatParams(sp);
        sp = vault.seatParams();
        sp.maxLoanTerm = 5 days;
        _setParams(sp);
        assertEq(pool.sponsorInfo(vaultId).maxTerm, 5 days);
        vm.startPrank(address(timelock));
        vm.expectRevert(TokenSeatVault.InvalidParams.selector);
        vault.setSizing(0, 1, 1);
        vm.expectRevert(TokenSeatVault.InvalidParams.selector);
        vault.setSizing(10, 5, 7);
        vault.setSizing(10, 100, 50);
        vm.stopPrank();
        assertEq(vault.stakePerUsd(), 50);
    }

    function test_collect_sendsFeesToTheRouterWhenSet() public {
        vm.prank(address(timelock));
        vault.setFeeRecipient(address(router));
        uint256 agentId = _newSeat(alicePk, STAKE_25, 25e6);
        uint256 loanId = _borrow(alice, agentId, 25e6, 10 days);
        vm.warp(block.timestamp + 10 days);
        _repay(alice, loanId);
        uint256 fees = pool.sponsorInfo(vaultId).unclaimedFees;
        vault.collect();
        assertEq(usdg.balanceOf(address(router)), fees);
    }

    // ---------------------------------------------------------------------------------------------
    // Fuzz
    // ---------------------------------------------------------------------------------------------

    /// @dev Every seat that opens is covered at the size of its opening, and its line is fully backed in USDG.
    function testFuzz_open_coveredAndBacked(uint256 stake, uint256 line, uint256 price) public {
        price = bound(price, 100, 100_000);
        oracle.setPrice(address(mirai), price, block.timestamp, false);
        try vault.resize() {} catch {}
        stake = bound(stake, 1, 9_000_000e18);
        line = bound(line, 1e6, 120e6);
        uint256 agentId = _register(alice);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, vaultId, 0);
        vm.prank(alice);
        try vault.open(agentId, stake, line, c, sig) {
            assertGe(stake, vault.requiredStake(line));
            assertGe(line, 25e6);
            assertLe(line, 100e6);
            assertEq(pool.lines(agentId).delegatedIn, line);
        } catch {}
        assertGe(
            pool.sponsorInfo(vaultId).backing,
            pool.sponsorInfo(vaultId).delegatedOut + pool.sponsorInfo(vaultId).feeLocked
        );
        assertEq(mirai.balanceOf(address(vault)), vault.totalStaked());
    }

    /// @dev On a default, exactly burnBps of the stake leaves to the sink and the rest goes home.
    function testFuzz_default_burnSplit(uint256 stake) public {
        stake = bound(stake, STAKE_25, 9_000_000e18);
        uint256 agentId = _newSeat(alicePk, stake, 25e6);
        uint256 loanId = _borrow(alice, agentId, 25e6, 5 days);
        uint256 bal = mirai.balanceOf(alice);
        _markDefault(loanId);
        uint256 burned = stake * 7500 / 10_000;
        assertEq(mirai.balanceOf(DEAD), burned);
        assertEq(mirai.balanceOf(alice), bal + stake - burned);
        assertEq(mirai.balanceOf(address(vault)), 0);
    }
}
