// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent):
//   FORK=1 forge test --evm-version cancun --match-path test/fork/StockFunderFork.t.sol --fork-url <rpc> -vv

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiSeatFunder} from "../../src/buyback/MiraiSeatFunder.sol";

interface IPoolFree {
    function free(uint256 sponsorId) external view returns (uint256);
}

contract StockFunderForkTest is Test {
    address payable constant SEAT_FUNDER = payable(0xE6DFaDaDDfD0f1fE94A412573D975B986C2CCbAD);
    address constant STOCK_VAULT = 0x4bce4206A844Ba477cD9d3a4c045b13e9cb43B49;
    address constant GUARD = 0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA;
    address constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    uint256 constant STOCK_SPONSOR = 28412;

    MiraiSeatFunder sf;
    MiraiSeatFunder live;

    function setUp() public {
        if (!vm.envOr("FORK", false)) return;
        live = MiraiSeatFunder(SEAT_FUNDER);
        sf = new MiraiSeatFunder(
            MiraiSeatFunder.Config({
                usdg: address(live.usdg()),
                seatVault: STOCK_VAULT,
                router: address(live.router()),
                poolFee: live.poolFee(),
                tickSpacing: live.tickSpacing(),
                poolHooks: live.poolHooks(),
                maxChunk: live.maxChunk(),
                minInterval: live.minInterval()
            }),
            GUARD,
            live.operator()
        );
    }

    function test_fork_team_eth_becomes_stock_vault_usdg() public {
        if (!vm.envOr("FORK", false)) return;
        assertEq(sf.owner(), GUARD);
        assertEq(address(sf.seatVault()), STOCK_VAULT);

        address team = makeAddr("team");
        vm.deal(team, 0.002 ether);
        vm.prank(team);
        (bool ok,) = address(sf).call{value: 0.0015 ether}("");
        assertTrue(ok);

        uint256 before = IPoolFree(POOL).free(STOCK_SPONSOR);
        uint256 chunk = sf.nextChunk();
        assertEq(chunk, 0.0015 ether);
        vm.prank(live.operator());
        uint256 got = sf.fund(chunk, 1);
        assertGt(got, 0);
        assertEq(address(sf).balance, 0);
        assertEq(IERC20(address(live.usdg())).balanceOf(address(sf)), 0);
        assertApproxEqAbs(IPoolFree(POOL).free(STOCK_SPONSOR), before + got, 1);
        emit log_named_uint("USDG added to the stock vault (6 dp)", got);
    }

    function test_fork_only_operator_or_owner_swaps() public {
        if (!vm.envOr("FORK", false)) return;
        vm.deal(address(sf), 0.001 ether);
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MiraiSeatFunder.NotOperator.selector);
        sf.fund(0.001 ether, 1);
    }
}
