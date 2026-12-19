// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {ComputeDesk} from "../../src/compute/ComputeDesk.sol";
import {HourToken} from "../../src/compute/HourToken.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {DeskHandler} from "./DeskHandler.sol";

/// @notice Stateful invariants of the compute desk.
///   C1 solvency : USDG balance >= sum of series reserves + unclaimed fees (here exactly equal, and
///                 equal to everything paid in minus everything paid out)
///   C2 backing  : for every series reserve >= paidBase, and paidBase is 0 when no hours exist
///   C3 payouts  : no swap-back ever paid more per hour than reserve / outstanding hours, the average
///                 base paid, or market less the swap fee; no settle paid the provider more than the
///                 average base; no buy was booked short
///   C4 supply   : outstanding == token totalSupply <= soldHours, for every series
///   C5 escrow   : escrowed == the hours of the series' open sessions <= the desk's token balance,
///                 and sessionsOf lists exactly the open sessions
///   C6 lock     : the owner never got reserve out while hours existed before the sweep time
contract ComputeInvariantTest is StdInvariant, Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant T0 = 1_800_000_000;

    MockUSDG internal usdg;
    ComputeDesk internal desk;
    DeskHandler internal handler;
    address internal admin = makeAddr("admin");
    address internal poster = makeAddr("poster");
    address internal operator = makeAddr("operator");
    address internal provider = makeAddr("provider");
    address internal payoutWallet = makeAddr("payout");

    function setUp() public {
        vm.warp(T0);
        usdg = new MockUSDG();
        desk = new ComputeDesk(IERC20(address(usdg)), admin, poster, operator, provider);

        vm.startPrank(admin);
        desk.setPayout(payoutWallet);
        desk.setSweepDelay(30 days); // short, so runs reach the sweep time
        uint256 h100 = desk.addGpu("h100", "H100", "H100");
        uint256 a100 = desk.addGpu("a100", "A100", "A100");
        desk.setPrice(h100, 4.45e6);
        desk.setPrice(a100, 1.54e6);
        desk.openSeries(h100, uint64(T0 + 6 days), 200, 2_000 * WAD);
        desk.openSeries(h100, uint64(T0 + 45 days), 800, 2_000 * WAD);
        desk.openSeries(a100, uint64(T0 + 15 days), 0, 2_000 * WAD);
        vm.stopPrank();

        handler = new DeskHandler(desk, usdg, admin, poster, operator, provider, payoutWallet);

        bytes4[] memory selectors = new bytes4[](19);
        selectors[0] = DeskHandler.buy.selector;
        selectors[1] = DeskHandler.buy.selector;
        selectors[2] = DeskHandler.buy.selector;
        selectors[3] = DeskHandler.transfer.selector;
        selectors[4] = DeskHandler.start.selector;
        selectors[5] = DeskHandler.start.selector;
        selectors[6] = DeskHandler.settle.selector;
        selectors[7] = DeskHandler.cancel.selector;
        selectors[8] = DeskHandler.reclaim.selector;
        selectors[9] = DeskHandler.swapBack.selector;
        selectors[10] = DeskHandler.swapBack.selector;
        selectors[11] = DeskHandler.posterMove.selector;
        selectors[12] = DeskHandler.ownerPrice.selector;
        selectors[13] = DeskHandler.warp.selector;
        selectors[14] = DeskHandler.topUp.selector;
        selectors[15] = DeskHandler.releaseSurplus.selector;
        selectors[16] = DeskHandler.withdrawFees.selector;
        selectors[17] = DeskHandler.setParams.selector;
        selectors[18] = DeskHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        bytes4[] memory rare = new bytes4[](2);
        rare[0] = DeskHandler.togglePause.selector;
        rare[1] = DeskHandler.toggleSeries.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: rare}));
        targetContract(address(handler));
    }

    /// C1
    function invariant_solvency() public view {
        uint256 sum;
        uint256 n = desk.seriesCount();
        for (uint256 i; i < n; i++) {
            sum += desk.seriesInfo(i).reserve;
        }
        assertEq(sum, desk.totalReserve(), "totalReserve == sum of reserves");
        uint256 bal = usdg.balanceOf(address(desk));
        assertGe(bal, sum + desk.feesAccrued(), "cash >= reserves + fees");
        assertEq(bal, sum + desk.feesAccrued(), "no unbooked cash");
        assertEq(bal, handler.ghostIn() - handler.ghostOut(), "cash == in - out");
    }

    /// C2
    function invariant_reserveCoversBase() public view {
        uint256 n = desk.seriesCount();
        for (uint256 i; i < n; i++) {
            ComputeDesk.SeriesInfo memory s = desk.seriesInfo(i);
            assertGe(s.reserve, s.paidBase, "reserve >= paidBase");
            if (s.outstanding == 0) assertEq(s.paidBase, 0, "no hours, no base");
        }
    }

    /// C3 and C6
    function invariant_noOverpayment() public view {
        assertFalse(handler.ghostSwapOverpaid(), "swap-back overpaid");
        assertFalse(handler.ghostProviderOverpaid(), "provider overpaid");
        assertFalse(handler.ghostUnderbooked(), "buy booked short");
        assertFalse(handler.ghostEarlyRelease(), "reserve released early");
    }

    /// C3, forward looking: what a holder could swap right now is within the reserve per hour.
    function invariant_swapQuoteWithinReserve() public view {
        uint256 n = desk.seriesCount();
        for (uint256 i; i < n; i++) {
            ComputeDesk.SeriesInfo memory s = desk.seriesInfo(i);
            if (s.outstanding == 0) continue;
            (uint256 all, uint256 perHour) = desk.swapQuote(i, s.outstanding);
            assertLe(all, s.reserve, "all hours together fit in the reserve");
            assertLe(perHour * s.outstanding / WAD, s.reserve, "per-hour price fits in the reserve");
        }
    }

    /// C4
    function invariant_supply() public view {
        uint256 n = desk.seriesCount();
        for (uint256 i; i < n; i++) {
            ComputeDesk.SeriesInfo memory s = desk.seriesInfo(i);
            HourToken t = HourToken(s.token);
            assertEq(s.outstanding, t.totalSupply(), "outstanding == supply");
            assertLe(s.outstanding, s.soldHours, "outstanding <= sold");
            uint256 held = t.balanceOf(address(desk));
            uint256 m = handler.actorCount();
            for (uint256 a; a < m; a++) {
                held += t.balanceOf(handler.actors(a));
            }
            assertEq(held, t.totalSupply(), "balances add up");
        }
    }

    /// C5
    function invariant_escrow() public view {
        uint256 n = desk.seriesCount();
        uint256[] memory open = new uint256[](n);
        uint256 openCount;
        uint256 k = desk.sessionCount();
        for (uint256 id; id < k; id++) {
            ComputeDesk.Session memory x = desk.sessionInfo(id);
            if (x.status == ComputeDesk.SessionStatus.Open) {
                open[x.seriesId] += x.hoursWad;
                openCount++;
            } else {
                assertLe(x.usedWad, x.hoursWad);
            }
        }
        for (uint256 i; i < n; i++) {
            ComputeDesk.SeriesInfo memory s = desk.seriesInfo(i);
            assertEq(s.escrowed, open[i], "escrowed == open sessions");
            assertEq(HourToken(s.token).balanceOf(address(desk)), s.escrowed, "desk holds exactly the escrow");
            assertLe(s.escrowed, s.outstanding);
        }
        uint256 listed;
        uint256 m = handler.actorCount();
        for (uint256 a; a < m; a++) {
            address who = handler.actors(a);
            uint256[] memory ids = desk.sessionsOf(who);
            listed += ids.length;
            for (uint256 j; j < ids.length; j++) {
                ComputeDesk.Session memory x = desk.sessionInfo(ids[j]);
                assertEq(x.user, who, "listed under its user");
                assertTrue(x.status == ComputeDesk.SessionStatus.Open, "listed sessions are open");
            }
        }
        assertEq(listed, openCount, "every open session is listed once");
    }

    function afterInvariant() public view {
        console2.log("buy ok        ", handler.calls("buy.ok"), "/", handler.calls("buy"));
        console2.log("start ok      ", handler.calls("start.ok"), "/", handler.calls("start"));
        console2.log("settle ok     ", handler.calls("settle.ok"), "/", handler.calls("settle"));
        console2.log("reclaim ok    ", handler.calls("reclaim.ok"), "/", handler.calls("reclaim"));
        console2.log("swapBack ok   ", handler.calls("swapBack.ok"), "/", handler.calls("swapBack"));
        console2.log("release ok    ", handler.calls("releaseSurplus.ok"), "/", handler.calls("releaseSurplus"));
    }
}
