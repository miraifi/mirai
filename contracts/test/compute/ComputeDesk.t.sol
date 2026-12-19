// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {ComputeDesk} from "../../src/compute/ComputeDesk.sol";
import {HourToken} from "../../src/compute/HourToken.sol";
import {ComputeBase} from "./ComputeBase.sol";

contract ComputeDeskTest is ComputeBase {
    event HoursBought(
        uint256 indexed seriesId,
        address indexed buyer,
        address indexed recipient,
        int256 agentId,
        uint256 hoursWad,
        uint256 cost,
        uint256 pricePerHour
    );
    event SessionStarted(
        uint256 indexed sessionId, address indexed user, uint256 indexed seriesId, uint256 hoursWad, uint256 reclaimAt
    );
    event SessionSettled(
        uint256 indexed sessionId,
        address indexed user,
        uint256 indexed seriesId,
        uint256 usedWad,
        uint256 returnedWad,
        uint256 providerPaid
    );
    event SwappedBack(
        uint256 indexed seriesId, address indexed holder, uint256 hoursWad, uint256 paid, uint256 marketPrice
    );

    // ---------------------------------------------------------------------------------------------
    // Construction and roles
    // ---------------------------------------------------------------------------------------------

    function test_constructor_defaults() public view {
        assertEq(address(desk.usdg()), address(usdg));
        assertEq(desk.owner(), admin);
        assertEq(desk.poster(), poster);
        assertEq(desk.operator(), operator);
        assertEq(desk.providerPayout(), provider);
        assertEq(desk.payout(), payoutWallet);
        assertEq(desk.markupBps(), 500);
        assertEq(desk.swapFeeBps(), 500);
        assertEq(desk.maxMoveBps(), 3000);
        assertEq(desk.maxPriceAge(), 36 hours);
        assertEq(desk.sessionTimeout(), 3 days);
        assertEq(desk.sweepDelay(), 180 days);
        assertEq(desk.MIN_HOURS(), WAD / 60);
        assertFalse(desk.paused());
    }

    function test_constructor_rejectsZeroAddresses() public {
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        new ComputeDesk(IERC20(address(0)), admin, poster, operator, provider);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        new ComputeDesk(IERC20(address(usdg)), admin, address(0), operator, provider);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        new ComputeDesk(IERC20(address(usdg)), admin, poster, address(0), provider);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        new ComputeDesk(IERC20(address(usdg)), admin, poster, operator, address(0));
    }

    function test_setPayout_onceOnly() public {
        vm.startPrank(admin);
        vm.expectRevert(ComputeDesk.PayoutLocked.selector);
        desk.setPayout(alice);
        vm.stopPrank();

        ComputeDesk d2 = new ComputeDesk(IERC20(address(usdg)), admin, poster, operator, provider);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        d2.setPayout(alice);
        vm.startPrank(admin);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        d2.setPayout(address(0));
        d2.setPayout(payoutWallet);
        assertEq(d2.payout(), payoutWallet);
        vm.stopPrank();
    }

    function test_roleSetters() public {
        vm.startPrank(admin);
        desk.setPoster(alice);
        desk.setOperator(bob);
        desk.setProviderPayout(alice);
        assertEq(desk.poster(), alice);
        assertEq(desk.operator(), bob);
        assertEq(desk.providerPayout(), alice);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        desk.setPoster(address(0));
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        desk.setOperator(address(0));
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        desk.setProviderPayout(address(0));
        vm.stopPrank();
    }

    function test_ownerOnlyFunctions() public {
        bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice);
        vm.startPrank(alice);
        vm.expectRevert(err);
        desk.setProviderPayout(alice);
        vm.expectRevert(err);
        desk.setPoster(alice);
        vm.expectRevert(err);
        desk.setOperator(alice);
        vm.expectRevert(err);
        desk.setPaused(true);
        vm.expectRevert(err);
        desk.setMarkupBps(1);
        vm.expectRevert(err);
        desk.setSwapFeeBps(1);
        vm.expectRevert(err);
        desk.setMaxMoveBps(1);
        vm.expectRevert(err);
        desk.setMaxPriceAge(1 hours);
        vm.expectRevert(err);
        desk.setSessionTimeout(1 hours);
        vm.expectRevert(err);
        desk.setSweepDelay(30 days);
        vm.expectRevert(err);
        desk.addGpu("x", "X", "X");
        vm.expectRevert(err);
        desk.setGpuActive(gpu, false);
        vm.expectRevert(err);
        desk.setPrice(gpu, 1e6);
        vm.expectRevert(err);
        desk.openSeries(gpu, expiry, 0, 1);
        vm.expectRevert(err);
        desk.setSeriesCap(sid, 1);
        vm.expectRevert(err);
        desk.setSeriesOpen(sid, false);
        vm.expectRevert(err);
        desk.releaseSurplus(sid);
        vm.expectRevert(err);
        desk.withdrawFees();
        vm.stopPrank();
    }

    function test_paramRanges() public {
        vm.startPrank(admin);
        desk.setMarkupBps(2000);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setMarkupBps(2001);
        desk.setSwapFeeBps(2000);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setSwapFeeBps(2001);
        desk.setMaxMoveBps(5000);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setMaxMoveBps(0);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setMaxMoveBps(5001);
        desk.setMaxPriceAge(1 hours);
        desk.setMaxPriceAge(7 days);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setMaxPriceAge(1 hours - 1);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setMaxPriceAge(7 days + 1);
        desk.setSessionTimeout(30 days);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setSessionTimeout(1 hours - 1);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setSessionTimeout(30 days + 1);
        desk.setSweepDelay(730 days);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setSweepDelay(30 days - 1);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setSweepDelay(730 days + 1);
        vm.stopPrank();
    }

    function test_ownership_twoStep() public {
        vm.prank(admin);
        desk.transferOwnership(alice);
        assertEq(desk.owner(), admin);
        vm.prank(alice);
        desk.acceptOwnership();
        assertEq(desk.owner(), alice);
    }

    // ---------------------------------------------------------------------------------------------
    // GPUs and prices
    // ---------------------------------------------------------------------------------------------

    function test_addGpu() public {
        vm.startPrank(admin);
        uint256 id = desk.addGpu("a100", "A100", "A100");
        assertEq(id, 1);
        assertEq(desk.gpuCount(), 2);
        assertEq(desk.gpuIdOf("a100"), 1);
        ComputeDesk.GpuInfo memory g = desk.gpuInfo(id);
        assertEq(g.key, bytes32("a100"));
        assertEq(g.name, "A100");
        assertEq(g.symbol, "A100");
        assertTrue(g.active);
        assertEq(g.price, 0);
        assertFalse(g.fresh);

        vm.expectRevert(ComputeDesk.GpuExists.selector);
        desk.addGpu("a100", "A100 again", "A100B");
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.addGpu(bytes32(0), "A", "A");
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.addGpu("b", "", "A");
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.addGpu("b", "A", "");
        vm.stopPrank();

        vm.expectRevert(ComputeDesk.UnknownGpu.selector);
        desk.gpuIdOf("nope");
        vm.expectRevert(ComputeDesk.UnknownGpu.selector);
        desk.gpuInfo(2);
    }

    function test_postPrices_posterWithinMove() public {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = gpu;
        vm.warp(block.timestamp + 1 hours);

        prices[0] = H100_PRICE * 130 / 100; // exactly +30%
        vm.prank(poster);
        desk.postPrices(ids, prices);
        assertEq(desk.gpuInfo(gpu).price, prices[0]);

        uint256 prev = prices[0];
        prices[0] = prev * 70 / 100; // exactly -30%
        vm.warp(block.timestamp + 1 hours);
        vm.prank(poster);
        desk.postPrices(ids, prices);
        assertEq(desk.gpuInfo(gpu).price, prices[0]);
        assertEq(desk.gpuInfo(gpu).updatedAt, block.timestamp);
    }

    function test_postPrices_posterMustWaitAnHour() public {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = gpu;
        prices[0] = H100_PRICE * 101 / 100;

        // the owner set the price at T0: the poster cannot follow at once
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PostTooSoon.selector);
        desk.postPrices(ids, prices);

        vm.warp(block.timestamp + 1 hours - 1);
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PostTooSoon.selector);
        desk.postPrices(ids, prices);

        vm.warp(block.timestamp + 1);
        vm.prank(poster);
        desk.postPrices(ids, prices);

        // and not again within the hour, so a poster key moves a price at most maxMoveBps per hour
        prices[0] = prices[0] * 101 / 100;
        vm.warp(block.timestamp + 59 minutes);
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PostTooSoon.selector);
        desk.postPrices(ids, prices);

        // the owner is not limited
        vm.prank(admin);
        desk.postPrices(ids, prices);
        assertEq(desk.gpuInfo(gpu).price, prices[0]);
    }

    function test_postPrices_posterLimits() public {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = gpu;
        vm.warp(block.timestamp + 1 hours);

        prices[0] = H100_PRICE * 130 / 100 + 1;
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PriceMoveTooLarge.selector);
        desk.postPrices(ids, prices);

        prices[0] = H100_PRICE * 70 / 100 - 1;
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PriceMoveTooLarge.selector);
        desk.postPrices(ids, prices);

        prices[0] = 0;
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.postPrices(ids, prices);

        prices[0] = H100_PRICE;
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.NotPoster.selector);
        desk.postPrices(ids, prices);

        vm.prank(poster);
        vm.expectRevert(ComputeDesk.LengthMismatch.selector);
        desk.postPrices(ids, new uint256[](2));

        ids[0] = 9;
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.UnknownGpu.selector);
        desk.postPrices(ids, prices);
    }

    function test_postPrices_posterCannotSetFirstPrice() public {
        vm.prank(admin);
        uint256 id = desk.addGpu("a100", "A100", "A100");
        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = id;
        prices[0] = 1.54e6;
        vm.prank(poster);
        vm.expectRevert(ComputeDesk.PriceNotSet.selector);
        desk.postPrices(ids, prices);

        // the owner may, through either entry point
        vm.prank(admin);
        desk.postPrices(ids, prices);
        assertEq(desk.gpuInfo(id).price, 1.54e6);
        assertTrue(desk.gpuInfo(id).fresh);
    }

    function test_setPrice_ownerUnlimited() public {
        vm.startPrank(admin);
        desk.setPrice(gpu, 100e6);
        assertEq(desk.gpuInfo(gpu).price, 100e6);
        desk.setPrice(gpu, 1);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setPrice(gpu, 0);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.setPrice(gpu, 1e12 + 1);
        vm.expectRevert(ComputeDesk.UnknownGpu.selector);
        desk.setPrice(5, 1e6);
        vm.stopPrank();
    }

    function test_gpuInfo_freshness() public {
        assertTrue(desk.gpuInfo(gpu).fresh);
        vm.warp(T0 + 36 hours);
        assertTrue(desk.gpuInfo(gpu).fresh);
        vm.warp(T0 + 36 hours + 1);
        assertFalse(desk.gpuInfo(gpu).fresh);
    }

    // ---------------------------------------------------------------------------------------------
    // Series
    // ---------------------------------------------------------------------------------------------

    function test_openSeries_state() public view {
        ComputeDesk.SeriesInfo memory s = _info();
        assertEq(desk.seriesCount(), 1);
        assertEq(s.gpuId, gpu);
        assertEq(s.expiry, expiry);
        assertEq(s.premiumBps, 200);
        assertEq(s.capHours, 1_000 * WAD);
        assertEq(s.soldHours, 0);
        assertEq(s.outstanding, 0);
        assertEq(s.reserve, 0);
        assertEq(s.paidBase, 0);
        assertTrue(s.open);
        assertEq(s.sweepAt, uint256(expiry) + 180 days);
        assertEq(token.desk(), address(desk));
        assertEq(token.decimals(), 18);
    }

    function test_openSeries_tokenNames() public {
        _checkName(1_805_328_000, "MIRAI H100 hours 2027-03-18", "cH100-270318");
        _checkName(1_805_328_000 + 86_399, "MIRAI H100 hours 2027-03-18", "cH100-270318");
        _checkName(1_835_395_200, "MIRAI H100 hours 2028-02-29", "cH100-280229");
        _checkName(1_830_211_200, "MIRAI H100 hours 2027-12-31", "cH100-271231");
        _checkName(1_830_297_600, "MIRAI H100 hours 2028-01-01", "cH100-280101");
        _checkName(4_102_358_400, "MIRAI H100 hours 2099-12-31", "cH100-991231");
    }

    function _checkName(uint64 exp, string memory name, string memory symbol) internal {
        vm.prank(admin);
        uint256 id = desk.openSeries(gpu, exp, 0, 1);
        HourToken t = HourToken(desk.seriesInfo(id).token);
        assertEq(t.name(), name);
        assertEq(t.symbol(), symbol);
    }

    function test_openSeries_reverts() public {
        vm.startPrank(admin);
        vm.expectRevert(ComputeDesk.UnknownGpu.selector);
        desk.openSeries(7, expiry, 0, 1);
        vm.expectRevert(ComputeDesk.BadExpiry.selector);
        desk.openSeries(gpu, uint64(block.timestamp), 0, 1);
        vm.expectRevert(ComputeDesk.BadExpiry.selector);
        desk.openSeries(gpu, 4_102_444_801, 0, 1);
        vm.expectRevert(ComputeDesk.OutOfRange.selector);
        desk.openSeries(gpu, expiry, 3001, 1);
        desk.setGpuActive(gpu, false);
        vm.expectRevert(ComputeDesk.GpuInactive.selector);
        desk.openSeries(gpu, expiry, 0, 1);
        vm.stopPrank();

        vm.expectRevert(ComputeDesk.UnknownSeries.selector);
        desk.seriesInfo(1);
    }

    function test_sweepAt_isFixedAtOpen() public {
        vm.startPrank(admin);
        desk.setSweepDelay(30 days);
        uint256 id2 = desk.openSeries(gpu, expiry, 0, 1);
        vm.stopPrank();
        assertEq(desk.seriesInfo(sid).sweepAt, uint256(expiry) + 180 days, "old series keeps its delay");
        assertEq(desk.seriesInfo(id2).sweepAt, uint256(expiry) + 30 days);
    }

    // ---------------------------------------------------------------------------------------------
    // Buy
    // ---------------------------------------------------------------------------------------------

    function test_buy_workedExample() public {
        (uint256 qCost, uint256 qPrice) = desk.quote(sid, 10 * WAD);
        assertEq(qPrice, 4_761_500, "4.45 * 1.07");
        assertEq(qCost, 47_615_000);

        uint256 before = usdg.balanceOf(alice);
        vm.expectEmit(true, true, true, true, address(desk));
        emit HoursBought(sid, alice, bob, 42, 10 * WAD, 47_615_000, 4_761_500);
        vm.prank(alice);
        uint256 cost = desk.buy(sid, 10 * WAD, 47_615_000, bob, 42);

        assertEq(cost, 47_615_000);
        assertEq(before - usdg.balanceOf(alice), 47_615_000);
        assertEq(token.balanceOf(bob), 10 * WAD);
        assertEq(token.balanceOf(alice), 0);
        ComputeDesk.SeriesInfo memory s = _info();
        assertEq(s.soldHours, 10 * WAD);
        assertEq(s.outstanding, 10 * WAD);
        assertEq(s.paidBase, 44_500_000, "10 h * 4.45");
        assertEq(s.reserve, 45_390_000, "base + 2% premium");
        assertEq(desk.feesAccrued(), 2_225_000, "5% markup");
        assertEq(desk.totalReserve(), 45_390_000);
        assertEq(desk.coverageBps(sid), 10_200);
        _assertSolvent();
    }

    function test_buy_minimumRoundsUp() public {
        uint256 minHours = WAD / 60;
        vm.prank(alice);
        uint256 cost = desk.buy(sid, minHours, type(uint256).max, alice, -1);
        assertEq(cost, 79_359, "ceil(4.7615 / 60)");
        _assertSolvent();

        vm.prank(alice);
        vm.expectRevert(ComputeDesk.BelowMinimum.selector);
        desk.buy(sid, minHours - 1, type(uint256).max, alice, -1);
    }

    function test_buy_reverts() public {
        vm.startPrank(alice);
        vm.expectRevert(ComputeDesk.CostAboveMax.selector);
        desk.buy(sid, 10 * WAD, 47_614_999, alice, -1);
        vm.expectRevert(ComputeDesk.ZeroAddress.selector);
        desk.buy(sid, WAD, type(uint256).max, address(0), -1);
        vm.expectRevert(ComputeDesk.UnknownSeries.selector);
        desk.buy(3, WAD, type(uint256).max, alice, -1);
        vm.expectRevert(ComputeDesk.CapExceeded.selector);
        desk.buy(sid, 1_000 * WAD + 1, type(uint256).max, alice, -1);
        vm.stopPrank();
    }

    function test_buy_blockedWhenPaused() public {
        vm.prank(admin);
        desk.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.IsPaused.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);
        vm.prank(admin);
        desk.setPaused(false);
        _buy(alice, WAD);
    }

    function test_buy_blockedWhenSeriesClosedOrGpuInactive() public {
        vm.prank(admin);
        desk.setSeriesOpen(sid, false);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.SeriesClosed.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);

        vm.startPrank(admin);
        desk.setSeriesOpen(sid, true);
        desk.setGpuActive(gpu, false);
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.GpuInactive.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);
    }

    function test_buy_stopsAtExpiry() public {
        vm.prank(admin);
        desk.setMaxPriceAge(7 days);
        vm.warp(expiry - 1);
        vm.prank(admin);
        desk.setPrice(gpu, H100_PRICE);
        _buy(alice, WAD);
        vm.warp(expiry);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.SeriesExpired.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);
    }

    function test_buy_needsFreshPrice() public {
        vm.warp(T0 + 36 hours);
        _buy(alice, WAD);
        vm.warp(T0 + 36 hours + 1);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.PriceStale.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);

        vm.prank(admin);
        desk.setPrice(gpu, H100_PRICE);
        _buy(alice, WAD);
    }

    function test_buy_needsAPrice() public {
        vm.startPrank(admin);
        uint256 g2 = desk.addGpu("a100", "A100", "A100");
        uint256 s2 = desk.openSeries(g2, expiry, 0, 10 * WAD);
        vm.stopPrank();
        (uint256 c, uint256 p) = desk.quote(s2, WAD);
        assertEq(c, 0);
        assertEq(p, 0);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.PriceNotSet.selector);
        desk.buy(s2, WAD, type(uint256).max, alice, -1);
    }

    function test_buy_capCountsEverythingEverSold() public {
        vm.prank(admin);
        desk.setSeriesCap(sid, 10 * WAD);
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 10 * WAD);
        vm.prank(operator);
        desk.settle(id, 10 * WAD); // all burned, outstanding back to 0
        assertEq(_info().outstanding, 0);
        assertEq(_info().soldHours, 10 * WAD);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.CapExceeded.selector);
        desk.buy(sid, WAD, type(uint256).max, alice, -1);

        vm.prank(admin);
        desk.setSeriesCap(sid, 11 * WAD);
        _buy(alice, WAD);
    }

    function test_buy_markupChangeAppliesToNewBuys() public {
        vm.prank(admin);
        desk.setMarkupBps(0);
        uint256 cost = _buy(alice, 10 * WAD);
        assertEq(cost, 45_390_000, "4.45 * 1.02 * 10");
        assertEq(desk.feesAccrued(), 0);
        assertEq(_info().reserve, 45_390_000);
        _assertSolvent();
    }

    // ---------------------------------------------------------------------------------------------
    // Sessions
    // ---------------------------------------------------------------------------------------------

    function test_session_startSettlePartial() public {
        _buy(alice, 10 * WAD);

        vm.expectEmit(true, true, true, true, address(desk));
        emit SessionStarted(0, alice, sid, 4 * WAD, T0 + 3 days);
        uint256 id = _start(alice, 4 * WAD); // no token approval given
        assertEq(id, 0);
        assertEq(token.balanceOf(alice), 6 * WAD);
        assertEq(token.balanceOf(address(desk)), 4 * WAD);
        assertEq(_info().escrowed, 4 * WAD);
        assertEq(_info().outstanding, 10 * WAD, "escrowed hours still count");
        ComputeDesk.Session memory x = desk.sessionInfo(id);
        assertEq(x.user, alice);
        assertEq(x.seriesId, sid);
        assertEq(x.hoursWad, 4 * WAD);
        assertEq(x.startedAt, T0);
        assertEq(x.reclaimAt, T0 + 3 days);
        assertEq(uint8(x.status), uint8(ComputeDesk.SessionStatus.Open));
        uint256[] memory open = desk.sessionsOf(alice);
        assertEq(open.length, 1);
        assertEq(open[0], id);

        vm.expectEmit(true, true, true, true, address(desk));
        emit SessionSettled(id, alice, sid, 1.5e18, 2.5e18, 6_675_000);
        vm.prank(operator);
        desk.settle(id, 1.5e18);

        assertEq(token.balanceOf(alice), 8.5e18);
        assertEq(token.balanceOf(address(desk)), 0);
        assertEq(token.totalSupply(), 8.5e18);
        assertEq(usdg.balanceOf(provider), 6_675_000, "1.5 h * 4.45");
        ComputeDesk.SeriesInfo memory s = _info();
        assertEq(s.outstanding, 8.5e18);
        assertEq(s.soldHours, 10 * WAD);
        assertEq(s.escrowed, 0);
        assertEq(s.paidBase, 37_825_000);
        assertEq(s.reserve, 38_715_000);
        x = desk.sessionInfo(id);
        assertEq(uint8(x.status), uint8(ComputeDesk.SessionStatus.Settled));
        assertEq(x.usedWad, 1.5e18);
        assertEq(desk.sessionsOf(alice).length, 0);
        assertEq(desk.sessionCount(), 1);
        _assertSolvent();
    }

    function test_session_settleAll() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 10 * WAD);
        vm.prank(operator);
        desk.settle(id, 10 * WAD);
        assertEq(token.totalSupply(), 0);
        assertEq(usdg.balanceOf(provider), 44_500_000);
        assertEq(_info().paidBase, 0);
        assertEq(_info().reserve, 890_000, "the premium stays as surplus");
        _assertSolvent();
    }

    function test_session_guards() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 4 * WAD);

        vm.prank(alice);
        vm.expectRevert(ComputeDesk.NotOperator.selector);
        desk.settle(id, 1);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.NotOperator.selector);
        desk.cancel(id);

        vm.startPrank(operator);
        vm.expectRevert(ComputeDesk.UsedAboveEscrow.selector);
        desk.settle(id, 4 * WAD + 1);
        vm.expectRevert(ComputeDesk.UnknownSession.selector);
        desk.settle(1, 0);
        desk.settle(id, WAD);
        vm.expectRevert(ComputeDesk.SessionNotOpen.selector);
        desk.settle(id, WAD);
        vm.expectRevert(ComputeDesk.SessionNotOpen.selector);
        desk.cancel(id);
        vm.stopPrank();

        vm.warp(T0 + 4 days);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.SessionNotOpen.selector);
        desk.reclaim(id);
        vm.expectRevert(ComputeDesk.UnknownSession.selector);
        desk.sessionInfo(1);
    }

    function test_session_startGuards() public {
        _buy(alice, 10 * WAD);
        vm.startPrank(alice);
        vm.expectRevert(ComputeDesk.BelowMinimum.selector);
        desk.start(sid, WAD / 60 - 1);
        vm.expectRevert(ComputeDesk.UnknownSeries.selector);
        desk.start(4, WAD);
        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientBalance.selector, alice, 10 * WAD, 10 * WAD + 1));
        desk.start(sid, 10 * WAD + 1);
        vm.stopPrank();

        vm.prank(admin);
        desk.setPaused(true);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.IsPaused.selector);
        desk.start(sid, WAD);
        vm.prank(admin);
        desk.setPaused(false);

        vm.warp(expiry);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.SeriesExpired.selector);
        desk.start(sid, WAD);
    }

    function test_session_cancelReturnsEverything() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 4 * WAD);
        ComputeDesk.SeriesInfo memory before = _info();
        vm.prank(operator);
        desk.cancel(id);
        assertEq(token.balanceOf(alice), 10 * WAD);
        assertEq(usdg.balanceOf(provider), 0);
        ComputeDesk.SeriesInfo memory s = _info();
        assertEq(s.reserve, before.reserve);
        assertEq(s.paidBase, before.paidBase);
        assertEq(s.outstanding, before.outstanding);
        assertEq(s.escrowed, 0);
        _assertSolvent();
    }

    function test_session_reclaimAfterTimeout() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 4 * WAD);

        vm.warp(T0 + 3 days - 1);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.TooEarly.selector);
        desk.reclaim(id);

        vm.warp(T0 + 3 days);
        vm.prank(bob);
        vm.expectRevert(ComputeDesk.NotSessionUser.selector);
        desk.reclaim(id);

        vm.prank(alice);
        desk.reclaim(id);
        assertEq(token.balanceOf(alice), 10 * WAD);
        assertEq(_info().escrowed, 0);
        assertEq(uint8(desk.sessionInfo(id).status), uint8(ComputeDesk.SessionStatus.Reclaimed));
        assertEq(desk.sessionsOf(alice).length, 0);

        vm.prank(operator);
        vm.expectRevert(ComputeDesk.SessionNotOpen.selector);
        desk.settle(id, WAD);
        _assertSolvent();
    }

    function test_session_operatorCanStillSettleAfterTimeout() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 4 * WAD);
        vm.warp(T0 + 10 days);
        vm.prank(operator);
        desk.settle(id, 4 * WAD);
        assertEq(token.balanceOf(alice), 6 * WAD);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.SessionNotOpen.selector);
        desk.reclaim(id);
    }

    function test_session_timeoutIsFixedAtStart() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, WAD);
        vm.prank(admin);
        desk.setSessionTimeout(30 days);
        uint256 id2 = _start(alice, WAD);
        assertEq(desk.sessionInfo(id).reclaimAt, T0 + 3 days);
        assertEq(desk.sessionInfo(id2).reclaimAt, T0 + 30 days);
    }

    function test_session_settleAndReclaimWorkWhilePaused() public {
        _buy(alice, 10 * WAD);
        uint256 a = _start(alice, 2 * WAD);
        uint256 b = _start(alice, 2 * WAD);
        uint256 c = _start(alice, 2 * WAD);
        vm.prank(admin);
        desk.setPaused(true);

        vm.startPrank(operator);
        desk.settle(a, WAD);
        desk.cancel(b);
        vm.stopPrank();
        vm.warp(T0 + 3 days);
        vm.prank(alice);
        desk.reclaim(c);
        assertEq(token.balanceOf(alice), 9 * WAD);

        // plain transfers are never paused
        vm.prank(alice);
        token.transfer(bob, WAD);
        assertEq(token.balanceOf(bob), WAD);
        _assertSolvent();
    }

    function test_sessionsOf_tracksOpenSessions() public {
        _buy(alice, 10 * WAD);
        _buy(bob, 10 * WAD);
        uint256 a0 = _start(alice, WAD);
        uint256 b0 = _start(bob, WAD);
        uint256 a1 = _start(alice, WAD);
        uint256 a2 = _start(alice, WAD);
        assertEq(desk.sessionsOf(alice).length, 3);
        assertEq(desk.sessionsOf(bob).length, 1);

        vm.prank(operator);
        desk.cancel(a0); // the last entry (a2) moves into its slot
        uint256[] memory open = desk.sessionsOf(alice);
        assertEq(open.length, 2);
        assertEq(open[0], a2);
        assertEq(open[1], a1);

        vm.prank(operator);
        desk.settle(a1, WAD);
        open = desk.sessionsOf(alice);
        assertEq(open.length, 1);
        assertEq(open[0], a2);

        vm.prank(operator);
        desk.cancel(a2);
        assertEq(desk.sessionsOf(alice).length, 0);
        assertEq(desk.sessionsOf(bob)[0], b0);
    }

    function test_session_usesAverageBasePrice() public {
        _buy(alice, 10 * WAD); // base 4.45
        vm.prank(admin);
        desk.setPrice(gpu, 6e6);
        _buy(bob, 10 * WAD); // base 6.00
        assertEq(_info().paidBase, 104_500_000);

        uint256 id = _start(alice, 2 * WAD);
        vm.prank(operator);
        desk.settle(id, 2 * WAD);
        assertEq(usdg.balanceOf(provider), 10_450_000, "2 h * 5.225 average");
        assertEq(_info().paidBase, 94_050_000);
        assertEq(_info().paidBase * WAD / _info().outstanding, 5_225_000, "average unchanged for the rest");
        _assertSolvent();
    }

    // ---------------------------------------------------------------------------------------------
    // Swap-back
    // ---------------------------------------------------------------------------------------------

    function test_swapBack_notBeforeExpiry() public {
        _buy(alice, 10 * WAD);
        vm.warp(expiry - 1);
        vm.prank(alice);
        vm.expectRevert(ComputeDesk.NotExpired.selector);
        desk.swapBack(sid, WAD, 0);
    }

    function test_swapBack_atMarketLessFee() public {
        _buy(alice, 10 * WAD);
        vm.warp(expiry);
        vm.prank(admin);
        desk.setPrice(gpu, H100_PRICE);

        (uint256 q, uint256 perHour) = desk.swapQuote(sid, 10 * WAD);
        assertEq(perHour, 4_227_500, "4.45 * 0.95");
        assertEq(q, 42_275_000);

        uint256 before = usdg.balanceOf(alice);
        vm.expectEmit(true, true, true, true, address(desk));
        emit SwappedBack(sid, alice, 10 * WAD, 42_275_000, H100_PRICE);
        vm.prank(alice);
        uint256 paid = desk.swapBack(sid, 10 * WAD, 42_275_000);
        assertEq(paid, 42_275_000);
        assertEq(usdg.balanceOf(alice) - before, 42_275_000);
        assertEq(token.totalSupply(), 0);
        ComputeDesk.SeriesInfo memory s = _info();
        assertEq(s.outstanding, 0);
        assertEq(s.paidBase, 0);
        assertEq(s.reserve, 3_115_000, "what the swap did not take stays as surplus");
        _assertSolvent();
    }

    function test_swapBack_cappedByAverageBasePaid() public {
        _buy(alice, 10 * WAD);
        vm.warp(expiry);
        vm.prank(admin);
        desk.setPrice(gpu, 10e6); // market more than doubled

        (uint256 q, uint256 perHour) = desk.swapQuote(sid, 4 * WAD);
        assertEq(perHour, H100_PRICE, "never more than the base paid");
        assertEq(q, 17_800_000);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 4 * WAD, 0), 17_800_000);
        assertEq(_info().paidBase, 26_700_000);
        _assertSolvent();
    }

    function test_swapBack_afterSweepOnlyTopUpsRemain() public {
        _buy(alice, 10 * WAD);
        // sweep the reserve after the delay: paidBase is cleared, so a later top-up is not paid out as base
        vm.warp(uint256(expiry) + 180 days);
        vm.prank(admin);
        desk.releaseSurplus(sid);
        assertEq(_info().reserve, 0);
        (uint256 q0,) = desk.swapQuote(sid, WAD);
        assertEq(q0, 0);

        vm.prank(bob);
        desk.topUp(sid, 10e6);
        (uint256 q, uint256 perHour) = desk.swapQuote(sid, 5 * WAD);
        assertEq(perHour, 0, "paidBase was cleared by the sweep");
        assertEq(q, 0);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 5 * WAD, 0), 0);
        _assertSolvent();
    }

    function test_swapBack_worksWithStalePriceAndWhilePaused() public {
        _buy(alice, 10 * WAD);
        vm.prank(admin);
        desk.setPaused(true);
        vm.warp(uint256(expiry) + 100 days); // price is 130 days old
        assertFalse(desk.gpuInfo(gpu).fresh);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 10 * WAD, 0), 42_275_000);
        _assertSolvent();
    }

    function test_swapBack_worksWhenGpuInactiveAndSeriesClosed() public {
        _buy(alice, 10 * WAD);
        vm.startPrank(admin);
        desk.setGpuActive(gpu, false);
        desk.setSeriesOpen(sid, false);
        vm.stopPrank();
        vm.warp(expiry);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 10 * WAD, 0), 42_275_000);
    }

    function test_swapBack_guards() public {
        _buy(alice, 10 * WAD);
        _buy(bob, 5 * WAD);
        vm.warp(expiry);
        vm.startPrank(alice);
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.swapBack(sid, 0, 0);
        vm.expectRevert(ComputeDesk.InsufficientHours.selector);
        desk.swapBack(sid, 15 * WAD + 1, 0);
        vm.expectRevert(ComputeDesk.PayoutBelowMin.selector);
        desk.swapBack(sid, 10 * WAD, 42_275_001);
        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientBalance.selector, alice, 10 * WAD, 11 * WAD));
        desk.swapBack(sid, 11 * WAD, 0);
        vm.expectRevert(ComputeDesk.UnknownSeries.selector);
        desk.swapBack(8, WAD, 0);
        vm.stopPrank();
    }

    function test_swapBack_transferredHours() public {
        _buy(alice, 10 * WAD);
        vm.prank(alice);
        token.transfer(bob, 3 * WAD);
        vm.warp(expiry);
        uint256 before = usdg.balanceOf(bob);
        vm.prank(bob);
        desk.swapBack(sid, 3 * WAD, 0);
        assertEq(usdg.balanceOf(bob) - before, 12_682_500, "3 h * 4.2275");
    }

    function test_swapBack_afterSessionOpenAtExpiry() public {
        _buy(alice, 10 * WAD);
        uint256 a = _start(alice, 4 * WAD);
        vm.warp(expiry - 1);
        uint256 b = _start(alice, 2 * WAD);
        vm.warp(expiry + 1 days);

        // settle one after expiry, reclaim the other, then swap everything left
        vm.prank(operator);
        desk.settle(a, WAD);
        vm.warp(expiry + 3 days);
        vm.prank(alice);
        desk.reclaim(b);
        assertEq(token.balanceOf(alice), 9 * WAD);
        vm.prank(alice);
        uint256 paid = desk.swapBack(sid, 9 * WAD, 0);
        assertEq(paid, 38_047_500, "9 h * 4.2275");
        assertEq(token.totalSupply(), 0);
        _assertSolvent();
    }

    function test_swapBack_lowerMarketLeavesSurplus() public {
        _buy(alice, 10 * WAD);
        vm.warp(expiry);
        vm.prank(admin);
        desk.setPrice(gpu, 2e6);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 10 * WAD, 0), 19_000_000, "10 h * 2.00 * 0.95");
        assertEq(_info().reserve, 26_390_000);
        vm.prank(admin);
        assertEq(desk.releaseSurplus(sid), 26_390_000);
        assertEq(usdg.balanceOf(payoutWallet), 26_390_000);
        _assertSolvent();
    }

    // ---------------------------------------------------------------------------------------------
    // Reserve and fees
    // ---------------------------------------------------------------------------------------------

    function test_topUp() public {
        _buy(alice, 10 * WAD);
        vm.prank(bob);
        desk.topUp(sid, 4_610_000);
        assertEq(_info().reserve, 50_000_000);
        assertEq(_info().paidBase, 44_500_000, "a top-up is not base");
        assertEq(desk.coverageBps(sid), 11_235, "50 / 44.5");
        vm.prank(bob);
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.topUp(sid, 0);
        vm.prank(bob);
        vm.expectRevert(ComputeDesk.UnknownSeries.selector);
        desk.topUp(2, 1);
        _assertSolvent();
    }

    function test_coverageBps_edges() public {
        assertEq(desk.coverageBps(sid), type(uint256).max, "nothing outstanding");
        _buy(alice, 10 * WAD);
        vm.prank(admin);
        desk.setPrice(gpu, 8.9e6); // market doubles: the reserve covers half
        assertEq(desk.coverageBps(sid), 5_100);
    }

    function test_releaseSurplus_lockedWhileHoursExist() public {
        _buy(alice, 10 * WAD);
        vm.startPrank(admin);
        vm.expectRevert(ComputeDesk.ReserveLocked.selector);
        desk.releaseSurplus(sid);
        vm.warp(uint256(expiry) + 180 days - 1);
        vm.expectRevert(ComputeDesk.ReserveLocked.selector);
        desk.releaseSurplus(sid);
        vm.stopPrank();
    }

    function test_releaseSurplus_lockedWhileHoursAreEscrowed() public {
        _buy(alice, 10 * WAD);
        _start(alice, 10 * WAD);
        vm.prank(admin);
        vm.expectRevert(ComputeDesk.ReserveLocked.selector);
        desk.releaseSurplus(sid);
    }

    function test_releaseSurplus_whenAllBurned() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 10 * WAD);
        vm.prank(operator);
        desk.settle(id, 10 * WAD);
        vm.prank(admin);
        uint256 amount = desk.releaseSurplus(sid);
        assertEq(amount, 890_000);
        assertEq(usdg.balanceOf(payoutWallet), 890_000);
        assertEq(_info().reserve, 0);
        vm.prank(admin);
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.releaseSurplus(sid);
        _assertSolvent();

        // the series keeps working afterwards
        _buy(bob, WAD);
        _assertSolvent();
    }

    function test_releaseSurplus_afterSweepDelay() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 2 * WAD);
        vm.warp(uint256(expiry) + 180 days);
        vm.prank(admin);
        assertEq(desk.releaseSurplus(sid), 45_390_000);
        assertEq(usdg.balanceOf(payoutWallet), 45_390_000);
        assertEq(_info().reserve, 0);
        assertEq(_info().paidBase, 0);

        // hours left over are worth nothing now, but nothing reverts
        vm.prank(operator);
        desk.settle(id, WAD);
        assertEq(usdg.balanceOf(provider), 0);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 9 * WAD, 0), 0);
        assertEq(token.totalSupply(), 0);
        _assertSolvent();
    }

    function test_releaseSurplus_needsPayout() public {
        ComputeDesk d2 = new ComputeDesk(IERC20(address(usdg)), admin, poster, operator, provider);
        vm.startPrank(admin);
        uint256 g = d2.addGpu("h100", "H100", "H100");
        uint256 s = d2.openSeries(g, expiry, 0, 1);
        vm.expectRevert(ComputeDesk.PayoutNotSet.selector);
        d2.releaseSurplus(s);
        vm.expectRevert(ComputeDesk.PayoutNotSet.selector);
        d2.withdrawFees();
        vm.stopPrank();
    }

    function test_withdrawFees() public {
        _buy(alice, 10 * WAD);
        vm.startPrank(admin);
        assertEq(desk.withdrawFees(), 2_225_000);
        assertEq(usdg.balanceOf(payoutWallet), 2_225_000);
        assertEq(desk.feesAccrued(), 0);
        assertEq(_info().reserve, 45_390_000, "fees never touch the reserve");
        vm.expectRevert(ComputeDesk.ZeroAmount.selector);
        desk.withdrawFees();
        vm.stopPrank();
        _assertSolvent();
    }

    function test_donationsAreNotCounted() public {
        _buy(alice, 10 * WAD);
        usdg.mint(address(desk), 5e6);
        assertEq(desk.totalReserve() + desk.feesAccrued(), 47_615_000);
        assertEq(usdg.balanceOf(address(desk)), 52_615_000);
    }

    function test_twoSeriesKeepSeparateBooks() public {
        vm.startPrank(admin);
        uint256 g2 = desk.addGpu("a100", "A100", "A100");
        desk.setPrice(g2, 1.54e6);
        uint256 s2 = desk.openSeries(g2, uint64(T0 + 90 days), 0, 100 * WAD);
        vm.stopPrank();
        _buy(alice, 10 * WAD);
        vm.prank(bob);
        desk.buy(s2, 10 * WAD, type(uint256).max, bob, -1);

        assertEq(desk.seriesInfo(s2).reserve, 15_400_000);
        assertEq(desk.seriesInfo(s2).paidBase, 15_400_000);
        assertEq(_info().reserve, 45_390_000);
        assertEq(desk.totalReserve(), 60_790_000);
        assertEq(desk.feesAccrued(), 2_225_000 + 770_000);

        // series 0 expires; series 1 is still live and its tokens cannot be swapped
        vm.warp(expiry);
        vm.prank(bob);
        vm.expectRevert(ComputeDesk.NotExpired.selector);
        desk.swapBack(s2, WAD, 0);
        vm.prank(alice);
        desk.swapBack(sid, 10 * WAD, 0);
        assertEq(desk.seriesInfo(s2).reserve, 15_400_000);
        assertEq(usdg.balanceOf(address(desk)), desk.totalReserve() + desk.feesAccrued());
    }

    /// The numbers of the worked example in src/compute/INTERFACE.md.
    function test_workedExample_endToEnd() public {
        _buy(alice, 10 * WAD);
        uint256 id = _start(alice, 4 * WAD);
        vm.prank(operator);
        desk.settle(id, 1.5e18);
        vm.warp(expiry);
        uint256 snap = vm.snapshotState();

        vm.prank(alice);
        assertEq(desk.swapBack(sid, 8.5e18, 0), 35_933_750);
        assertEq(_info().reserve, 2_781_250);
        vm.startPrank(admin);
        assertEq(desk.releaseSurplus(sid), 2_781_250);
        assertEq(desk.withdrawFees(), 2_225_000);
        vm.stopPrank();
        assertEq(usdg.balanceOf(address(desk)), 0, "47.615 = 2.225 + 6.675 + 35.93375 + 2.78125");
        assertEq(usdg.balanceOf(payoutWallet), 2_781_250 + 2_225_000);
        assertEq(usdg.balanceOf(provider), 6_675_000);

        vm.revertToState(snap);
        vm.prank(admin);
        desk.setPrice(gpu, 6e6);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 8.5e18, 0), 37_825_000);
        assertEq(_info().reserve, 890_000);

        vm.revertToState(snap);
        vm.prank(admin);
        desk.setPrice(gpu, 2e6);
        vm.prank(alice);
        assertEq(desk.swapBack(sid, 8.5e18, 0), 16_150_000);
        assertEq(_info().reserve, 22_565_000);
    }
}
