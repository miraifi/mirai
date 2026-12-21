// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockV4Manager} from "../mocks/MockV4Manager.sol";
import {SeatMarket} from "../../src/v3/SeatMarket.sol";

contract SeatMarketTest is Test {
    bytes32 constant TP = keccak256("t");
    bytes32 constant UP = keccak256("u");
    uint256 constant P = 19_690_000_000_000; // $0.00001969, the token's size of price
    MockV4Manager manager;
    SeatMarket market;
    address admin = makeAddr("admin");
    address keeper = makeAddr("keeper");

    function setUp() public {
        vm.warp(1_800_000_000);
        manager = new MockV4Manager();
        market = new SeatMarket(makeAddr("token"), 18, address(manager), TP, UP, admin, keeper);
        manager.setPrice(UP, 1_518_700_000, 1e18);
        _spot(P);
    }

    function _spot(uint256 p) internal {
        manager.setPrice(TP, uint256(1_518_700_000) * 1e12 * 1e18, p * 1e18);
    }

    function _post(uint256 p) internal {
        vm.prank(keeper);
        market.post(p);
    }

    function _day(uint256 p, uint256 posts) internal {
        // to the next day's start, then `posts` posts
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        for (uint256 i; i < posts; ++i) {
            _post(p);
            skip(30 minutes);
        }
    }

    function testFuzz_spot_precise(uint256 p) public {
        p = bound(p, 1e9, 1e19); // $0.000000001 to $10
        _spot(p);
        assertApproxEqRel(market.spotPrice(), p, 1e12); // a millionth
    }

    function test_noPrice() public {
        (uint256 p, bool calm, bool live) = market.lendingPrice();
        assertEq(p, 0);
        assertFalse(calm);
        assertFalse(live);
        _post(P);
        manager.setSqrt(TP, 0);
        (,, live) = market.lendingPrice();
        assertFalse(live);
        assertEq(market.depth(), 0);
    }

    function test_post_limits() public {
        vm.expectRevert(SeatMarket.NotKeeper.selector);
        market.post(P);
        vm.startPrank(keeper);
        vm.expectRevert(SeatMarket.ZeroPrice.selector);
        market.post(0);
        market.post(P);
        vm.expectRevert(SeatMarket.TooSoon.selector);
        market.post(P);
        skip(5 minutes);
        vm.expectRevert(SeatMarket.JumpTooLarge.selector);
        market.post(P * 151 / 100);
        market.post(P * 150 / 100);
        skip(5 minutes);
        market.post(P / 100); // falls are free
        vm.stopPrank();
    }

    function test_weekLow_holds_thenDropsOut() public {
        _day(P / 2, 20);
        for (uint256 i; i < 7; ++i) {
            _day(P * 3 / 4, 20);
        }
        _spot(P);
        (uint256 p, bool calm,) = market.lendingPrice();
        assertEq(p, P / 2); // seven days back, still counted
        assertTrue(calm); // 1.5x range
        _day(P * 3 / 4, 1);
        (p,,) = market.lendingPrice();
        assertEq(p, P * 3 / 4);
        assertEq(market.steadyPrice(), P * 3 / 4);
    }

    function test_calm_needsAFullQuietWeek() public {
        for (uint256 i; i < 7; ++i) {
            _day(P, 12);
        }
        (,, bool full) = market.week();
        assertFalse(full); // the first of the eight days is missing
        _day(P, 12);
        (, bool calm,) = market.lendingPrice();
        assertTrue(calm);
        _post(P * 65 / 100);
        (, calm,) = market.lendingPrice();
        assertFalse(calm); // the range is over 1.5x
        // a day with too few posts breaks the week
        _day(P * 65 / 100, 11);
        _day(P * 65 / 100, 12);
        (,, full) = market.week();
        assertFalse(full);
    }

    function test_live_ageAndDrop() public {
        _post(P);
        (,, bool live) = market.lendingPrice();
        assertTrue(live);
        _spot(P * 79 / 100);
        (,, live) = market.lendingPrice();
        assertFalse(live);
        _spot(P);
        skip(2 hours + 1);
        (,, live) = market.lendingPrice();
        assertFalse(live);
    }

    function test_silentForWeeks_keepsLastPrice() public {
        _post(P);
        skip(30 days);
        (uint256 low, uint256 high, bool full) = market.week();
        assertEq(low, P);
        assertEq(high, P);
        assertFalse(full);
    }

    function test_admin() public {
        SeatMarket.Limits memory l = market.limits();
        vm.expectRevert();
        market.setLimits(l);
        vm.expectRevert();
        market.setKeeper(address(this));
        vm.startPrank(admin);
        l.maxDropBps = 5_001;
        vm.expectRevert(SeatMarket.BadLimits.selector);
        market.setLimits(l);
        l.maxDropBps = 1_000;
        market.setLimits(l);
        market.setKeeper(admin);
        market.post(P);
        vm.stopPrank();
    }
}
