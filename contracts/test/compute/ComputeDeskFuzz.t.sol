// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {ComputeDesk} from "../../src/compute/ComputeDesk.sol";
import {ComputeBase} from "./ComputeBase.sol";

contract ComputeDeskFuzzTest is ComputeBase {
    uint256 internal constant MIN_HOURS = WAD / 60;

    function setUp() public override {
        super.setUp();
        vm.prank(admin);
        desk.setSeriesCap(sid, type(uint128).max);
        usdg.mint(alice, 1e30);
        usdg.mint(bob, 1e30);
    }

    function _setPrice(uint256 price) internal {
        vm.prank(admin);
        desk.setPrice(gpu, price);
    }

    /// cost is the locked price rounded up, and it splits into fee + reserve with reserve >= base.
    function testFuzz_buy_accounting(uint256 hoursWad, uint256 price, uint16 markup, uint16 premium) public {
        hoursWad = bound(hoursWad, MIN_HOURS, 1_000_000 * WAD);
        price = bound(price, 1, 1e12);
        markup = uint16(bound(markup, 0, 2000));
        premium = uint16(bound(premium, 0, 3000));
        vm.startPrank(admin);
        desk.setMarkupBps(markup);
        desk.setPrice(gpu, price);
        uint256 s2 = desk.openSeries(gpu, expiry, premium, type(uint128).max);
        vm.stopPrank();

        (uint256 qCost, uint256 qPrice) = desk.quote(s2, hoursWad);
        vm.prank(alice);
        uint256 cost = desk.buy(s2, hoursWad, qCost, alice, -1);

        uint256 locked = Math.mulDiv(price, BPS + markup + premium, BPS, Math.Rounding.Ceil);
        assertEq(qPrice, locked);
        assertEq(cost, qCost);
        assertEq(cost, Math.mulDiv(hoursWad, locked, WAD, Math.Rounding.Ceil));

        ComputeDesk.SeriesInfo memory s = desk.seriesInfo(s2);
        uint256 fee = desk.feesAccrued();
        assertEq(s.reserve + fee, cost, "every unit of cost is booked");
        assertEq(s.paidBase, hoursWad * price / WAD);
        assertGe(s.reserve, s.paidBase, "reserve covers the base");
        assertLe(fee, Math.mulDiv(hoursWad, price * markup, WAD * BPS), "fee never rounds up");
        assertEq(usdg.balanceOf(address(desk)), desk.totalReserve() + fee);
    }

    /// settle pays the provider used * average base, never more, and keeps the average for the rest.
    function testFuzz_settle_accounting(uint256 bought, uint256 escrow, uint256 used, uint256 price) public {
        bought = bound(bought, MIN_HOURS, 100_000 * WAD);
        escrow = bound(escrow, MIN_HOURS, bought);
        used = bound(used, 0, escrow);
        price = bound(price, 1e4, 1e9);
        _setPrice(price);
        _buy(alice, bought);
        ComputeDesk.SeriesInfo memory b = _info();

        uint256 id = _start(alice, escrow);
        vm.prank(operator);
        desk.settle(id, used);

        ComputeDesk.SeriesInfo memory a = _info();
        uint256 paid = usdg.balanceOf(provider);
        assertEq(a.outstanding, bought - used);
        assertEq(token.balanceOf(alice), bought - used);
        assertEq(a.escrowed, 0);
        assertEq(b.reserve - a.reserve, paid);
        assertEq(b.paidBase - a.paidBase, paid);
        assertLe(paid, Math.mulDiv(used, price, WAD), "never above used * base price");
        // provider is paid pro rata: paid / used <= paidBase / outstanding (cross-multiplied)
        assertLe(paid * b.outstanding, used * b.paidBase);
        if (used == bought) assertEq(a.paidBase, 0);
        _assertSolvent();
    }

    /// swap-back never pays above any of its three caps, and everyone can always get out.
    function testFuzz_swapBack_caps(
        uint256 h1,
        uint256 h2,
        uint256 p1,
        uint256 p2,
        uint256 pSwap,
        uint256 part,
        uint16 swapFee
    ) public {
        h1 = bound(h1, MIN_HOURS, 100_000 * WAD);
        h2 = bound(h2, MIN_HOURS, 100_000 * WAD);
        p1 = bound(p1, 1e4, 1e9);
        p2 = bound(p2, 1e4, 1e9);
        pSwap = bound(pSwap, 1, 1e12);
        swapFee = uint16(bound(swapFee, 0, 2000));
        part = bound(part, 1, h1);

        _setPrice(p1);
        _buy(alice, h1);
        _setPrice(p2);
        _buy(bob, h2);
        vm.warp(expiry);
        vm.startPrank(admin);
        desk.setPrice(gpu, pSwap);
        desk.setSwapFeeBps(swapFee);
        vm.stopPrank();

        ComputeDesk.SeriesInfo memory b = _info();
        (uint256 q,) = desk.swapQuote(sid, part);
        vm.prank(alice);
        uint256 paid = desk.swapBack(sid, part, 0);
        assertEq(paid, q, "quote matches");
        assertLe(paid * b.outstanding, part * b.reserve, "<= reserve per outstanding hour");
        assertLe(paid * b.outstanding, part * b.paidBase, "<= average base paid");
        assertLe(paid * WAD * BPS, part * pSwap * (BPS - swapFee), "<= market less fee");
        _assertSolvent();

        // everyone leaves; the books close exactly
        if (part < h1) {
            vm.prank(alice);
            desk.swapBack(sid, h1 - part, 0);
        }
        vm.prank(bob);
        desk.swapBack(sid, h2, 0);
        ComputeDesk.SeriesInfo memory a = _info();
        assertEq(a.outstanding, 0);
        assertEq(a.paidBase, 0);
        assertEq(token.totalSupply(), 0);
        _assertSolvent();

        uint256 left = a.reserve;
        if (left != 0) {
            vm.prank(admin);
            desk.releaseSurplus(sid);
            assertEq(usdg.balanceOf(payoutWallet), left);
        }
        assertEq(usdg.balanceOf(address(desk)), desk.feesAccrued());
    }

    /// a lone buyer can never take out more USDG than they put in, whatever the parameters and prices.
    function testFuzz_roundTripNeverProfits(
        uint256 hoursWad,
        uint256 pBuy,
        uint256 pSwap,
        uint16 markup,
        uint16 swapFee,
        uint256 chunks
    ) public {
        hoursWad = bound(hoursWad, MIN_HOURS, 100_000 * WAD);
        pBuy = bound(pBuy, 1, 1e12);
        pSwap = bound(pSwap, 1, 1e12);
        markup = uint16(bound(markup, 0, 2000));
        swapFee = uint16(bound(swapFee, 0, 2000));
        chunks = bound(chunks, 1, 8);
        vm.startPrank(admin);
        desk.setMarkupBps(markup);
        desk.setSwapFeeBps(swapFee);
        uint256 s2 = desk.openSeries(gpu, expiry, 0, type(uint128).max);
        desk.setPrice(gpu, pBuy);
        vm.stopPrank();

        uint256 before = usdg.balanceOf(alice);
        vm.prank(alice);
        desk.buy(s2, hoursWad, type(uint256).max, alice, -1);
        vm.warp(expiry);
        _setPrice(pSwap);

        // swap out in several pieces, to give rounding every chance
        uint256 left = hoursWad;
        vm.startPrank(alice);
        for (uint256 i; i < chunks && left != 0; i++) {
            uint256 piece = i == chunks - 1 ? left : left / (chunks - i);
            if (piece == 0) continue;
            desk.swapBack(s2, piece, 0);
            left -= piece;
        }
        if (left != 0) desk.swapBack(s2, left, 0);
        vm.stopPrank();

        assertLe(usdg.balanceOf(alice), before, "no profit");
        assertEq(desk.seriesInfo(s2).outstanding, 0);
        assertEq(usdg.balanceOf(address(desk)), desk.totalReserve() + desk.feesAccrued());
    }

    /// a late buyer at a higher price cannot be drained below the reserve by an early holder.
    function testFuzz_swapOrderDoesNotBreakSolvency(uint256 h1, uint256 h2, uint256 p1, uint256 p2, bool aliceFirst)
        public
    {
        h1 = bound(h1, MIN_HOURS, 10_000 * WAD);
        h2 = bound(h2, MIN_HOURS, 10_000 * WAD);
        p1 = bound(p1, 1e4, 1e9);
        p2 = bound(p2, 1e4, 1e9);
        _setPrice(p1);
        _buy(alice, h1);
        _setPrice(p2);
        _buy(bob, h2);
        vm.warp(expiry);
        _setPrice(1e12); // market far above everything: only the base and reserve caps bind

        uint256 totalBase = _info().paidBase;
        (address first, uint256 hf, address second, uint256 hs) =
            aliceFirst ? (alice, h1, bob, h2) : (bob, h2, alice, h1);
        vm.prank(first);
        uint256 a = desk.swapBack(sid, hf, 0);
        vm.prank(second);
        uint256 b = desk.swapBack(sid, hs, 0);
        assertEq(a + b, totalBase, "together they get exactly the base paid");
        _assertSolvent();
    }

    /// the poster can never move a price by more than maxMoveBps in one post.
    function testFuzz_posterMoveBound(uint256 prev, uint256 next, uint16 maxMove) public {
        prev = bound(prev, 1, 1e12);
        next = bound(next, 1, 1e12);
        maxMove = uint16(bound(maxMove, 1, 5000));
        vm.startPrank(admin);
        desk.setMaxMoveBps(maxMove);
        desk.setPrice(gpu, prev);
        vm.stopPrank();
        vm.warp(block.timestamp + 1 hours);

        uint256[] memory ids = new uint256[](1);
        uint256[] memory prices = new uint256[](1);
        ids[0] = gpu;
        prices[0] = next;
        uint256 diff = next > prev ? next - prev : prev - next;
        vm.prank(poster);
        if (diff * BPS > prev * maxMove) {
            vm.expectRevert(ComputeDesk.PriceMoveTooLarge.selector);
            desk.postPrices(ids, prices);
            assertEq(desk.gpuInfo(gpu).price, prev);
        } else {
            desk.postPrices(ids, prices);
            assertEq(desk.gpuInfo(gpu).price, next);
        }
    }

    /// token names carry the right UTC date for any expiry.
    function testFuzz_seriesDate(uint64 exp) public {
        exp = uint64(bound(exp, T0 + 1, 4_102_444_800));
        vm.prank(admin);
        uint256 id = desk.openSeries(gpu, exp, 0, 1);
        string memory name = HourTokenName(desk.seriesInfo(id).token).name();
        // the date is the last 10 characters: YYYY-MM-DD
        bytes memory n = bytes(name);
        uint256 y = _num(n, n.length - 10, 4);
        uint256 m = _num(n, n.length - 5, 2);
        uint256 d = _num(n, n.length - 2, 2);
        assertEq(_daysFromCivil(y, m, d), exp / 1 days);
    }

    function _num(bytes memory b, uint256 from, uint256 len) internal pure returns (uint256 v) {
        for (uint256 i; i < len; i++) {
            v = v * 10 + (uint8(b[from + i]) - 48);
        }
    }

    /// @dev Independent inverse (civil date -> days since 1970-01-01), by counting.
    function _daysFromCivil(uint256 y, uint256 m, uint256 d) internal pure returns (uint256 n) {
        require(m >= 1 && m <= 12 && d >= 1, "bad date");
        uint8[12] memory dim = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        for (uint256 yy = 1970; yy < y; yy++) {
            n += _leap(yy) ? 366 : 365;
        }
        for (uint256 mm = 1; mm < m; mm++) {
            n += dim[mm - 1];
            if (mm == 2 && _leap(y)) n += 1;
        }
        uint256 monthLen = dim[m - 1] + (m == 2 && _leap(y) ? 1 : 0);
        require(d <= monthLen, "bad day");
        n += d - 1;
    }

    function _leap(uint256 y) internal pure returns (bool) {
        return (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    }
}

interface HourTokenName {
    function name() external view returns (string memory);
}
