// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {DeployV2Gov} from "../../../script/DeployV2Gov.s.sol";

/// @notice The deploy script refuses mainnet and wires a local deployment the way the docs say.
contract DeployV2GovTest is Test {
    function test_refusesRobinhoodMainnet() public {
        DeployV2Gov d = new DeployV2Gov();
        vm.chainId(4663);
        vm.expectRevert(bytes("DeployV2Gov: never run against Robinhood Chain mainnet"));
        d.run();
        vm.expectRevert(bytes("e2e: anvil only"));
        d.e2ePhase1();
    }

    function test_localRun_wiresEverythingToTheTimelock() public {
        vm.chainId(31337);
        DeployV2Gov d = new DeployV2Gov();
        DeployV2Gov.Gov memory g = d.run();
        address tl = address(g.timelock);
        assertEq(g.steward.owner(), tl);
        assertEq(g.router.owner(), tl);
        assertEq(g.buyBack.owner(), tl);
        // the roots are offered to the timelock, which accepts in a timelocked batch
        assertEq(g.lane.pendingOwner(), tl);
        assertEq(g.vault.pendingOwner(), tl);
        assertTrue(g.lane.hasSponsorId());
        assertTrue(g.vault.hasSponsorId());
        assertEq(g.lane.feeRecipient(), address(g.router));
        assertEq(g.vault.feeRecipient(), address(g.router));
        assertEq(g.vault.stakePerUsd(), 2_000e18);
        assertEq(g.timelock.getMinDelay(), 2 days);
        assertEq(g.steward.router(), address(g.router));
        assertEq(g.router.buyAndBack(), address(g.buyBack));
    }
}
