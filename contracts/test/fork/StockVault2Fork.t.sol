// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent):
//   FORK=1 forge test --evm-version cancun --match-path test/fork/StockVault2Fork.t.sol --fork-url <rpc> -vv

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {StockVault} from "../../src/StockVault.sol";
import {MiraiGuard} from "../../src/gov/MiraiGuard.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";

interface IOldVault {
    function treasury() external view returns (address);
    function payout() external view returns (address);
}

interface IPoolSponsor {
    function free(uint256 sponsorId) external view returns (uint256);
}

contract StockVault2ForkTest is Test {
    using stdJson for string;

    address constant DEPLOYER = 0xD266182ECa7BEB3F057620597f7CA629811C6CeB;
    address constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address constant OLD_VAULT = 0xdF2492e22898643cf4Fc6299033Ede904F2D3378;
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);

    StockVault vault;
    address[] tokens;
    address[] feeds;
    uint256[] ltv;

    function setUp() public {
        if (!vm.envOr("FORK", false)) return;
        string memory list = vm.readFile("deployments/stock-list-4663.json");
        tokens = list.readAddressArray(".tokens");
        feeds = list.readAddressArray(".feeds");
        ltv = list.readUintArray(".ltvBps");

        // the same steps as script/DeployStockVault2.s.sol, from the deployer
        vm.startPrank(DEPLOYER);
        vault = new StockVault(
            IMiraiPool(POOL), IERC20(USDG), IIdentityRegistry(REGISTRY), IOldVault(OLD_VAULT).treasury(), DEPLOYER
        );
        vault.registerIdentity();
        vault.setPayout(IOldVault(OLD_VAULT).payout());
        for (uint256 i; i < tokens.length; ++i) {
            vault.listToken(tokens[i], IAggregatorV3(feeds[i]), uint16(ltv[i]), StockVault.TokenStatus.Open);
        }
        vault.transferOwnership(GUARD);
        MiraiGuard(GUARD).accept(address(vault));
        vm.stopPrank();
    }

    function test_fork_listed_and_handed_over() public {
        if (!vm.envOr("FORK", false)) return;
        assertEq(vault.owner(), GUARD);
        assertEq(tokens.length, 35);
        for (uint256 i; i < tokens.length; ++i) {
            (IAggregatorV3 feed, uint16 l, StockVault.TokenStatus st,,, bool listed) = vault.tokens(tokens[i]);
            assertTrue(listed);
            assertEq(address(feed), feeds[i]);
            assertEq(l, ltv[i]);
            assertEq(uint8(st), uint8(StockVault.TokenStatus.Open));
        }
        assertEq(vault.payout(), IOldVault(OLD_VAULT).payout());
        assertEq(vault.treasury(), IOldVault(OLD_VAULT).treasury());
        // the team key can no longer change it: only the timelock (through the guard)
        vm.prank(DEPLOYER);
        vm.expectRevert();
        vault.setTokenStatus(tokens[0], StockVault.TokenStatus.Open);
    }

    function test_fork_anyone_funds_and_line_opens_on_fresh_price() public {
        if (!vm.envOr("FORK", false)) return;
        address funder = makeAddr("funder");
        deal(USDG, funder, 20e6);
        vm.startPrank(funder);
        IERC20(USDG).approve(address(vault), 20e6);
        vault.fund(20e6);
        vm.stopPrank();
        assertApproxEqAbs(IPoolSponsor(POOL).free(vault.sponsorId()), 20e6, 1); // share rounding

        // weekend: prices are stale, so no new line opens
        address aapl = tokens[0];
        assertFalse(vault.canOpen(aapl));

        // once the feed moves again (market open), lines open
        address feed = feeds[0];
        (uint80 rid, int256 p,,,) = IAggregatorV3(feed).latestRoundData();
        vm.mockCall(
            feed,
            abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector),
            abi.encode(rid + 1, p, block.timestamp, block.timestamp, rid + 1)
        );
        vm.mockCall(
            feed,
            abi.encodeWithSelector(IAggregatorV3.getRoundData.selector, rid),
            abi.encode(rid, p, block.timestamp - 60, block.timestamp - 60, rid)
        );
        assertTrue(vault.canOpen(aapl));
    }
}
