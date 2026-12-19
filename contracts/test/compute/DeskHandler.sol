// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {ComputeDesk} from "../../src/compute/ComputeDesk.sol";
import {HourToken} from "../../src/compute/HourToken.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";

/// @notice Drives the desk through buys, transfers, sessions (settle, cancel, reclaim), swap-backs,
///         price posts (poster and owner), time, top-ups, releases, fee withdrawals, parameter
///         changes and pauses. Every call is built to succeed (the suite runs with
///         fail_on_revert), and each money movement is checked against its own bound as it happens.
contract DeskHandler is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant MIN_HOURS = WAD / 60;

    ComputeDesk public immutable desk;
    MockUSDG public immutable usdg;
    address public immutable admin;
    address public immutable poster;
    address public immutable operator;
    address public immutable provider;
    address public immutable payoutWallet;

    address[] public actors;

    /// USDG that entered the desk (buys, top-ups) and left it (provider, swaps, payout)
    uint256 public ghostIn;
    uint256 public ghostOut;
    /// a swap-back paid more per hour than reserve / outstanding, the average base, or market less fee
    bool public ghostSwapOverpaid;
    /// a settle paid the provider more per hour than the average base, or more than the reserve
    bool public ghostProviderOverpaid;
    /// the owner got reserve out while hours existed before the sweep time
    bool public ghostEarlyRelease;
    /// a buy booked less into the reserve than its base, or charged less than the locked price
    bool public ghostUnderbooked;
    mapping(bytes32 => uint256) public calls;

    constructor(
        ComputeDesk desk_,
        MockUSDG usdg_,
        address admin_,
        address poster_,
        address operator_,
        address provider_,
        address payout_
    ) {
        desk = desk_;
        usdg = usdg_;
        admin = admin_;
        poster = poster_;
        operator = operator_;
        provider = provider_;
        payoutWallet = payout_;
        for (uint256 i; i < 4; i++) {
            address a = makeAddr(string(abi.encodePacked("holder", vm.toString(i))));
            actors.push(a);
            usdg.mint(a, 1e24);
            vm.prank(a);
            usdg.approve(address(desk), type(uint256).max);
        }
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    // ---------------------------------------------------------------------------------------------
    // Holders
    // ---------------------------------------------------------------------------------------------

    function buy(uint256 actorSeed, uint256 seriesSeed, uint256 hoursWad, bool toOther) external {
        calls["buy"]++;
        (uint256 sid, ComputeDesk.SeriesInfo memory s) = _liveSeries(seriesSeed);
        if (desk.paused() || !s.open || block.timestamp >= s.expiry) return;
        ComputeDesk.GpuInfo memory g = desk.gpuInfo(s.gpuId);
        if (!g.active) return;
        if (!g.fresh) {
            vm.prank(admin);
            desk.setPrice(s.gpuId, g.price);
        }
        if (s.capHours < s.soldHours + MIN_HOURS) return;
        hoursWad = bound(hoursWad, MIN_HOURS, _min(200 * WAD, s.capHours - s.soldHours));
        _doBuy(_actor(actorSeed), toOther ? _other(actorSeed) : _actor(actorSeed), sid, hoursWad, s);
    }

    function _doBuy(address a, address to, uint256 sid, uint256 hoursWad, ComputeDesk.SeriesInfo memory s) internal {
        (uint256 quoted, uint256 locked) = desk.quote(sid, hoursWad);
        uint256 feesBefore = desk.feesAccrued();
        vm.prank(a);
        uint256 cost = desk.buy(sid, hoursWad, quoted, to, int256(hoursWad % 3) - 1);
        ghostIn += cost;

        ComputeDesk.SeriesInfo memory n = desk.seriesInfo(sid);
        uint256 fee = desk.feesAccrued() - feesBefore;
        if (cost != quoted || cost * WAD < hoursWad * locked) ghostUnderbooked = true;
        if (n.reserve - s.reserve + fee != cost) ghostUnderbooked = true;
        if (n.reserve - s.reserve < n.paidBase - s.paidBase) ghostUnderbooked = true;
        calls["buy.ok"]++;
    }

    function transfer(uint256 actorSeed, uint256 seriesSeed, uint256 amount) external {
        calls["transfer"]++;
        (, ComputeDesk.SeriesInfo memory s) = _series(seriesSeed);
        address a = _holder(actorSeed, HourToken(s.token));
        uint256 bal = HourToken(s.token).balanceOf(a);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        address to = _other(actorSeed);
        vm.prank(a);
        HourToken(s.token).transfer(to, amount);
    }

    function start(uint256 actorSeed, uint256 seriesSeed, uint256 hoursWad) external {
        calls["start"]++;
        (uint256 sid, ComputeDesk.SeriesInfo memory s) = _liveSeries(seriesSeed);
        if (desk.paused() || block.timestamp >= s.expiry) return;
        address a = _holder(actorSeed, HourToken(s.token));
        uint256 bal = HourToken(s.token).balanceOf(a);
        if (bal < MIN_HOURS) return;
        hoursWad = bound(hoursWad, MIN_HOURS, bal);
        vm.prank(a);
        desk.start(sid, hoursWad);
        calls["start.ok"]++;
    }

    function swapBack(uint256 actorSeed, uint256 seriesSeed, uint256 hoursWad) external {
        calls["swapBack"]++;
        (uint256 sid, ComputeDesk.SeriesInfo memory s) = _expiredSeries(seriesSeed);
        if (block.timestamp < s.expiry) return;
        address a = _holder(actorSeed, HourToken(s.token));
        uint256 bal = HourToken(s.token).balanceOf(a);
        if (bal == 0) return;
        hoursWad = hoursWad % 3 == 0 ? bal : bound(hoursWad, 1, bal);
        uint256 market = desk.gpuInfo(s.gpuId).price;
        uint256 fee = desk.swapFeeBps();
        (uint256 quoted,) = desk.swapQuote(sid, hoursWad);

        uint256 before = usdg.balanceOf(a);
        vm.prank(a);
        uint256 paid = desk.swapBack(sid, hoursWad, quoted);
        ghostOut += paid;

        if (usdg.balanceOf(a) - before != paid || paid != quoted) ghostSwapOverpaid = true;
        if (paid * s.outstanding > hoursWad * s.reserve) ghostSwapOverpaid = true;
        if (paid * s.outstanding > hoursWad * s.paidBase) ghostSwapOverpaid = true;
        if (paid * WAD * BPS > hoursWad * market * (BPS - fee)) ghostSwapOverpaid = true;
        calls["swapBack.ok"]++;
    }

    function reclaim(uint256 sessionSeed) external {
        calls["reclaim"]++;
        (bool found, uint256 id, ComputeDesk.Session memory x) = _openSession(sessionSeed);
        if (!found || block.timestamp < x.reclaimAt) return;
        vm.prank(x.user);
        desk.reclaim(id);
        calls["reclaim.ok"]++;
    }

    function topUp(uint256 actorSeed, uint256 seriesSeed, uint256 amount) external {
        calls["topUp"]++;
        (uint256 sid,) = _series(seriesSeed);
        amount = bound(amount, 1, 500e6);
        vm.prank(_actor(actorSeed));
        desk.topUp(sid, amount);
        ghostIn += amount;
    }

    // ---------------------------------------------------------------------------------------------
    // Operator
    // ---------------------------------------------------------------------------------------------

    function settle(uint256 sessionSeed, uint256 usedWad, bool all) external {
        calls["settle"]++;
        (bool found, uint256 id, ComputeDesk.Session memory x) = _openSession(sessionSeed);
        if (!found) return;
        usedWad = all ? x.hoursWad : bound(usedWad, 0, x.hoursWad);
        ComputeDesk.SeriesInfo memory s = desk.seriesInfo(x.seriesId);

        uint256 before = usdg.balanceOf(provider);
        vm.prank(operator);
        desk.settle(id, usedWad);
        uint256 paid = usdg.balanceOf(provider) - before;
        ghostOut += paid;

        if (paid > s.reserve || paid * s.outstanding > usedWad * s.paidBase) ghostProviderOverpaid = true;
        calls["settle.ok"]++;
    }

    function cancel(uint256 sessionSeed) external {
        calls["cancel"]++;
        (bool found, uint256 id,) = _openSession(sessionSeed);
        if (!found) return;
        vm.prank(operator);
        desk.cancel(id);
    }

    // ---------------------------------------------------------------------------------------------
    // Poster and owner
    // ---------------------------------------------------------------------------------------------

    function posterMove(uint256 gpuSeed, uint256 moveBps, bool up) external {
        calls["posterMove"]++;
        uint256 gid = gpuSeed % desk.gpuCount();
        uint256 prev = desk.gpuInfo(gid).price;
        uint256 diff = prev * bound(moveBps, 0, desk.maxMoveBps()) / BPS;
        uint256 next = up ? prev + diff : prev - diff;
        if (next == 0 || next > desk.MAX_PRICE()) return;
        if (block.timestamp < uint256(desk.gpuInfo(gid).updatedAt) + desk.MIN_POST_INTERVAL()) return; // the poster must wait
        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = gid;
        prices[0] = next;
        vm.prank(poster);
        desk.postPrices(ids, prices);
    }

    function ownerPrice(uint256 gpuSeed, uint256 price) external {
        calls["ownerPrice"]++;
        uint256 gid = gpuSeed % desk.gpuCount();
        vm.prank(admin);
        desk.setPrice(gid, bound(price, 1e4, 200e6));
    }

    function setParams(uint16 markup, uint16 swapFee) external {
        calls["setParams"]++;
        vm.startPrank(admin);
        desk.setMarkupBps(uint16(bound(markup, 0, 2000)));
        desk.setSwapFeeBps(uint16(bound(swapFee, 0, 2000)));
        vm.stopPrank();
    }

    function togglePause(uint256 seed) external {
        calls["togglePause"]++;
        // paused about one call in four, so most of the run still trades
        vm.prank(admin);
        desk.setPaused(seed % 4 == 0);
    }

    function toggleSeries(uint256 seriesSeed, bool open, uint256 cap) external {
        calls["toggleSeries"]++;
        (uint256 sid,) = _series(seriesSeed);
        vm.startPrank(admin);
        desk.setSeriesOpen(sid, open || cap % 2 == 0);
        desk.setSeriesCap(sid, bound(cap, 500 * WAD, 5_000 * WAD));
        vm.stopPrank();
    }

    function releaseSurplus(uint256 seriesSeed) external {
        calls["releaseSurplus"]++;
        (uint256 sid, ComputeDesk.SeriesInfo memory s) = _series(seriesSeed);
        if (s.reserve == 0) return;
        bool allowed = s.outstanding == 0 || block.timestamp >= s.sweepAt;
        if (!allowed) {
            vm.prank(admin);
            vm.expectRevert(ComputeDesk.ReserveLocked.selector);
            desk.releaseSurplus(sid);
            return;
        }
        uint256 before = usdg.balanceOf(payoutWallet);
        vm.prank(admin);
        uint256 amount = desk.releaseSurplus(sid);
        ghostOut += amount;
        if (usdg.balanceOf(payoutWallet) - before != amount || amount != s.reserve) ghostEarlyRelease = true;
        calls["releaseSurplus.ok"]++;
    }

    function withdrawFees() external {
        calls["withdrawFees"]++;
        if (desk.feesAccrued() == 0) return;
        vm.prank(admin);
        ghostOut += desk.withdrawFees();
    }

    function warp(uint256 secs) external {
        calls["warp"]++;
        // mostly hours to a few days; one call in five jumps weeks, to reach expiries and sweep times
        uint256 step = secs % 5 == 0 ? bound(secs, 5 days, 40 days) : bound(secs, 1 hours, 2 days);
        vm.warp(block.timestamp + step);
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    /// @dev The first actor from `seed` on that holds some of `t` (or the seeded actor if none does).
    function _holder(uint256 seed, HourToken t) internal view returns (address) {
        uint256 n = actors.length;
        uint256 from = seed % n;
        for (uint256 i; i < n; i++) {
            address a = actors[(from + i) % n];
            if (t.balanceOf(a) >= MIN_HOURS) return a;
        }
        return actors[from];
    }

    /// @dev The first series from `seed` on that has not expired (or the seeded one if all have).
    function _liveSeries(uint256 seed) internal view returns (uint256 sid, ComputeDesk.SeriesInfo memory s) {
        uint256 n = desk.seriesCount();
        uint256 from = seed % n;
        for (uint256 i; i < n; i++) {
            sid = (from + i) % n;
            s = desk.seriesInfo(sid);
            if (block.timestamp < s.expiry) return (sid, s);
        }
        return _series(seed);
    }

    /// @dev The first series from `seed` on that has expired and still has hours (or the seeded one).
    function _expiredSeries(uint256 seed) internal view returns (uint256 sid, ComputeDesk.SeriesInfo memory s) {
        uint256 n = desk.seriesCount();
        uint256 from = seed % n;
        for (uint256 i; i < n; i++) {
            sid = (from + i) % n;
            s = desk.seriesInfo(sid);
            if (block.timestamp >= s.expiry && s.outstanding > s.escrowed) return (sid, s);
        }
        return _series(seed);
    }

    function _other(uint256 seed) internal view returns (address) {
        return actors[(seed % actors.length + 1) % actors.length];
    }

    function _series(uint256 seed) internal view returns (uint256 sid, ComputeDesk.SeriesInfo memory s) {
        sid = seed % desk.seriesCount();
        s = desk.seriesInfo(sid);
    }

    /// @dev Scan forward from a random id for a session that is still open.
    function _openSession(uint256 seed) internal view returns (bool found, uint256 id, ComputeDesk.Session memory x) {
        uint256 n = desk.sessionCount();
        if (n == 0) return (false, 0, x);
        uint256 from = seed % n;
        for (uint256 i; i < n; i++) {
            id = (from + i) % n;
            x = desk.sessionInfo(id);
            if (x.status == ComputeDesk.SessionStatus.Open) return (true, id, x);
        }
        return (false, 0, x);
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
