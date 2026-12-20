// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

/// @title DeployGuard
/// @notice Deploys the 48-hour TimelockController and MiraiGuard, then hands every live MIRAI contract the deployer owns
///         to the guard (transferOwnership by the deployer, accept through the guard).
/// @dev env: PROPOSER (proposer, executor and canceller of the timelock; default the broadcaster), GUARDIAN (default
///      the broadcaster), DELAY (default 48 hours). Run with --broadcast to send; without it the run is a dry run.
///   forge script script/DeployGuard.s.sol --rpc-url <rpc> --private-key <deployer> --evm-version cancun [--broadcast]
interface IOwned2 {
    function owner() external view returns (address);
    function transferOwnership(address) external;
}

contract DeployGuard is Script {
    address constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address constant INVITE_BOND = 0x4C4B9E603546269Af1FB8F3Cf204739A0F1Bce1A;
    address constant TREASURY = 0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0;
    address constant STOCK_VAULT = 0xdF2492e22898643cf4Fc6299033Ede904F2D3378;
    address constant SEAT_VAULT = 0xBC27dE7eBff0D912049c98725a7d5169b1d2080e;
    address constant SEAT_ORACLE = 0x786217574f222035Ab90160A23728C8C812eEa88;
    address constant COMPUTE_DESK = 0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a;
    address constant FEE_SPLITTER = 0xf2a670a722406775E8d1017DDA76077BBbc55C78;
    address constant SEAT_FUNDER = 0xE6DFaDaDDfD0f1fE94A412573D975B986C2CCbAD;

    function run() external {
        require(block.chainid == 4663, "DeployGuard: Robinhood Chain only");
        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        address proposer = vm.envOr("PROPOSER", me);
        address guardianKey = vm.envOr("GUARDIAN", me);
        uint256 delay = vm.envOr("DELAY", uint256(48 hours));

        address[9] memory targets =
            [POOL, INVITE_BOND, TREASURY, STOCK_VAULT, SEAT_VAULT, SEAT_ORACLE, COMPUTE_DESK, FEE_SPLITTER, SEAT_FUNDER];
        for (uint256 i; i < targets.length; i++) {
            require(IOwned2(targets[i]).owner() == me, "DeployGuard: broadcaster must own every target");
        }

        address[] memory roles = new address[](1);
        roles[0] = proposer;
        TimelockController tl = new TimelockController(delay, roles, roles, address(0));
        MiraiGuard guard = new MiraiGuard(address(tl), POOL, COMPUTE_DESK, guardianKey);

        for (uint256 i; i < targets.length; i++) {
            IOwned2(targets[i]).transferOwnership(address(guard));
            guard.accept(targets[i]);
        }
        vm.stopBroadcast();

        for (uint256 i; i < targets.length; i++) {
            require(IOwned2(targets[i]).owner() == address(guard), "DeployGuard: handover incomplete");
        }
        console2.log("TIMELOCK=%s", address(tl));
        console2.log("GUARD=%s", address(guard));
        console2.log("DELAY=%s", delay);

        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            string memory j = "guard";
            vm.serializeAddress(j, "timelock", address(tl));
            vm.serializeAddress(j, "guard", address(guard));
            vm.serializeAddress(j, "proposer", proposer);
            vm.serializeAddress(j, "guardian", guardianKey);
            string memory out = vm.serializeUint(j, "delay", delay);
            vm.writeJson(out, "deployments/guard-4663.json");
        }
    }
}

import {VmSafe} from "forge-std/Vm.sol";
