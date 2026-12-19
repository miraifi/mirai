// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {ComputeDesk} from "../../src/compute/ComputeDesk.sol";
import {HourToken} from "../../src/compute/HourToken.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";

/// @notice Shared fixture for the compute tests: a desk with one GPU (H100 at $4.45) and one
///         30-day series (premium 2%, cap 1,000 hours), plus funded users.
abstract contract ComputeBase is Test {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant H100_PRICE = 4.45e6;
    uint256 internal constant T0 = 1_800_000_000;

    MockUSDG internal usdg;
    ComputeDesk internal desk;
    HourToken internal token;

    address internal admin = makeAddr("admin");
    address internal poster = makeAddr("poster");
    address internal operator = makeAddr("operator");
    address internal provider = makeAddr("provider");
    address internal payoutWallet = makeAddr("payout");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    uint256 internal gpu;
    uint256 internal sid;
    uint64 internal expiry;

    function setUp() public virtual {
        vm.warp(T0);
        usdg = new MockUSDG();
        desk = new ComputeDesk(IERC20(address(usdg)), admin, poster, operator, provider);
        expiry = uint64(T0 + 30 days);

        vm.startPrank(admin);
        desk.setPayout(payoutWallet);
        gpu = desk.addGpu("h100", "H100", "H100");
        desk.setPrice(gpu, H100_PRICE);
        sid = desk.openSeries(gpu, expiry, 200, 1_000 * WAD);
        vm.stopPrank();
        token = HourToken(desk.seriesInfo(sid).token);

        _fund(alice, 1_000_000e6);
        _fund(bob, 1_000_000e6);
    }

    function _fund(address who, uint256 amount) internal {
        usdg.mint(who, amount);
        vm.prank(who);
        usdg.approve(address(desk), type(uint256).max);
    }

    function _buy(address who, uint256 hoursWad) internal returns (uint256 cost) {
        vm.prank(who);
        cost = desk.buy(sid, hoursWad, type(uint256).max, who, -1);
    }

    function _start(address who, uint256 hoursWad) internal returns (uint256 sessionId) {
        vm.prank(who);
        sessionId = desk.start(sid, hoursWad);
    }

    function _info() internal view returns (ComputeDesk.SeriesInfo memory) {
        return desk.seriesInfo(sid);
    }

    /// @dev The cash check every test can call: the desk holds exactly its reserves plus its fees.
    function _assertSolvent() internal view {
        assertEq(usdg.balanceOf(address(desk)), desk.totalReserve() + desk.feesAccrued(), "cash == reserve + fees");
        ComputeDesk.SeriesInfo memory s = _info();
        assertGe(s.reserve, s.paidBase, "reserve >= paidBase");
        assertEq(s.outstanding, token.totalSupply(), "outstanding == supply");
        assertGe(token.balanceOf(address(desk)), s.escrowed, "desk holds the escrow");
    }
}
