// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {RevenueRouter} from "../../../src/v2/gov/RevenueRouter.sol";
import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {IReserveFunder} from "../../../src/v2/gov/interfaces/IGovDeps.sol";

import {GovTestBase} from "./GovTestBase.sol";
import {MockFreezableUSD, MockReserveSink} from "./mocks/GovMocks.sol";

contract RevenueRouterTest is GovTestBase {
    function _arrive(uint256 amount) internal {
        _mint(address(router), amount);
    }

    function test_distribute_splitsIntoTreasuryStakeBuyAndReserve() public {
        uint256 treasuryShares = pool.sponsorInfo(treasuryId).shares;
        uint256 reserveBefore = pool.reserve();
        _arrive(100e6);
        vm.prank(stranger);
        (uint256 t, uint256 b, uint256 r) = router.distribute();
        assertEq(t, 50e6);
        assertEq(b, 30e6);
        assertEq(r, 20e6);
        assertGt(pool.sponsorInfo(treasuryId).shares, treasuryShares); // staked under the treasury root
        assertEq(usdg.balanceOf(address(treasury)), 0);
        assertEq(usdg.balanceOf(address(buyBack)), 30e6);
        assertEq(pool.reserve(), reserveBefore + 20e6);
        assertEq(usdg.balanceOf(address(router)), 0);
        assertEq(router.totalSplit(), 100e6);
    }

    function test_endToEnd_reserveSweepFlowsThroughTheRouter() public {
        _deposit(lender, 2_000e6);
        _fundReserve(300e6);
        steward.sweep(); // 200 above the keep
        router.distribute();
        assertEq(usdg.balanceOf(address(buyBack)), 60e6);
        assertEq(pool.reserve(), 100e6 + 40e6);
    }

    function test_distribute_nothingOrDust() public {
        vm.expectRevert(RevenueRouter.NothingToDistribute.selector);
        router.distribute();
        _arrive(0.5e6);
        vm.expectRevert(RevenueRouter.NothingToDistribute.selector);
        router.distribute();
        _arrive(0.5e6);
        router.distribute(); // dust added up to the minimum
        assertEq(router.totalSplit(), 1e6);
    }

    function test_distribute_needsGasForEveryLeg() public {
        _arrive(10e6);
        vm.expectRevert(RevenueRouter.NotEnoughGas.selector);
        router.distribute{gas: 150_000}();
    }

    function test_distribute_stopsWhilePaused() public {
        _arrive(10e6);
        vm.prank(guardian);
        router.pause(1 days);
        vm.expectRevert(GuardianPause.ContractPaused.selector);
        router.distribute();
    }

    function test_aFrozenLegKeepsItsShareAndNeverBlocksTheOthers() public {
        MockFreezableUSD fusd = new MockFreezableUSD();
        MockReserveSink sink = new MockReserveSink(IERC20(address(fusd)));
        address treas = address(new MockReserveSink(IERC20(address(fusd))));
        address buyer = makeAddr("buyer");
        RevenueRouter r2 = new RevenueRouter(
            IERC20(address(fusd)), IReserveFunder(address(sink)), treas, buyer, address(this), guardian
        );
        fusd.mint(address(r2), 100e6);
        fusd.setFrozen(buyer, true);
        (uint256 t, uint256 b, uint256 rs) = r2.distribute();
        assertEq(t, 50e6);
        assertEq(b, 0);
        assertEq(rs, 20e6);
        assertEq(r2.owedBuy(), 30e6);
        assertEq(MockReserveSink(treas).sweeps(), 1);

        // the split changes; the owed share keeps its old size and is not split again
        r2.setSplit(2_000, 8_000, 0);
        fusd.mint(address(r2), 10e6);
        fusd.setFrozen(buyer, false);
        (t, b, rs) = r2.distribute();
        assertEq(t, 2e6);
        assertEq(b, 30e6 + 8e6);
        assertEq(rs, 0);
        assertEq(fusd.balanceOf(buyer), 38e6);
        assertEq(fusd.balanceOf(address(r2)), 0);
        assertEq(r2.totalSplit(), r2.paidTreasury() + r2.paidBuy() + r2.paidReserve());
    }

    function test_aFailingTreasurySweepStillDeliversTheUsdg() public {
        MockFreezableUSD fusd = new MockFreezableUSD();
        MockReserveSink sink = new MockReserveSink(IERC20(address(fusd)));
        MockReserveSink treas = new MockReserveSink(IERC20(address(fusd)));
        treas.setFailSweep(true);
        RevenueRouter r2 = new RevenueRouter(
            IERC20(address(fusd)), IReserveFunder(address(sink)), address(treas), address(0), address(this), guardian
        );
        fusd.mint(address(r2), 10e6);
        (uint256 t, uint256 b,) = r2.distribute();
        assertEq(t, 5e6);
        assertEq(fusd.balanceOf(address(treas)), 5e6);
        // no buy destination yet: its share waits
        assertEq(b, 0);
        assertEq(r2.owedBuy(), 3e6);
        r2.setBuyAndBack(makeAddr("later"));
        (, b,) = r2.distribute();
        assertEq(b, 3e6);
    }

    function test_anAccountWithoutCodeAsTreasuryStillGetsPaid() public {
        MockFreezableUSD fusd = new MockFreezableUSD();
        MockReserveSink sink = new MockReserveSink(IERC20(address(fusd)));
        address eoa = makeAddr("eoaTreasury");
        RevenueRouter r2 = new RevenueRouter(
            IERC20(address(fusd)), IReserveFunder(address(sink)), eoa, address(0), address(this), guardian
        );
        fusd.mint(address(r2), 10e6);
        (uint256 t,,) = r2.distribute();
        assertEq(t, 5e6);
        assertEq(fusd.balanceOf(eoa), 5e6);
    }

    function test_aFrozenReserveLegWaits() public {
        MockFreezableUSD fusd = new MockFreezableUSD();
        MockReserveSink sink = new MockReserveSink(IERC20(address(fusd)));
        RevenueRouter r2 = new RevenueRouter(
            IERC20(address(fusd)), IReserveFunder(address(sink)), address(0), address(0), address(this), guardian
        );
        fusd.mint(address(r2), 10e6);
        fusd.setFrozen(address(sink), true);
        (,, uint256 rs) = r2.distribute();
        assertEq(rs, 0);
        assertEq(r2.owedReserve(), 2e6);
        assertEq(fusd.allowance(address(r2), address(sink)), 0);
        fusd.setFrozen(address(sink), false);
        (,, rs) = r2.distribute();
        assertEq(rs, 2e6);
        assertEq(sink.funded(), 2e6);
    }

    function test_setSplit_boundsAndOwner() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(RevenueRouter.BadSplit.selector);
        router.setSplit(5_000, 3_000, 1_000);
        vm.expectRevert(RevenueRouter.BadSplit.selector);
        router.setSplit(1_000, 9_000, 0);
        vm.expectRevert(RevenueRouter.BadSplit.selector);
        router.setSplit(4_000, 0, 6_000);
        router.setSplit(2_000, 8_000, 0);
        vm.stopPrank();
        assertEq(router.buyBps(), 8_000);
        vm.prank(govSafe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, govSafe));
        router.setSplit(10_000, 0, 0);
    }

    function test_rescue_neverUsdg() public {
        mirai.mint(address(router), 5e18);
        vm.startPrank(address(timelock));
        vm.expectRevert(RevenueRouter.CannotRescueUsdg.selector);
        router.rescue(IERC20(address(usdg)), safe, 1);
        router.rescue(IERC20(address(mirai)), safe, 5e18);
        vm.stopPrank();
        assertEq(mirai.balanceOf(safe), 5e18);
    }

    /// @dev Whatever arrives, in whatever pieces and splits, every unit split is paid or owed, never lost or doubled.
    function testFuzz_conservation(uint256 seed) public {
        uint256 arrivedTotal;
        for (uint256 i; i < 6; i++) {
            uint256 amount = bound(uint256(keccak256(abi.encode(seed, i))), 0, 1_000e6);
            _arrive(amount);
            arrivedTotal += amount;
            if (i == 3) {
                uint256 buyBps = bound(seed >> 8, 0, 8_000);
                uint256 reserveBps = bound(seed >> 24, 0, 10_000 - buyBps > 5_000 ? 5_000 : 10_000 - buyBps);
                vm.prank(address(timelock));
                router.setSplit(10_000 - buyBps - reserveBps, buyBps, reserveBps);
            }
            try router.distribute() {} catch {}
        }
        uint256 owed = router.owedTreasury() + router.owedBuy() + router.owedReserve();
        assertEq(router.totalSplit(), router.paidTreasury() + router.paidBuy() + router.paidReserve() + owed);
        assertEq(usdg.balanceOf(address(router)), owed + router.unsplit());
        assertEq(arrivedTotal, router.totalSplit() + router.unsplit());
    }
}
