// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// MiraiDailyFeeder on Robinhood Chain: holds ETH the team puts in and sends the daily part of the creator fee to the live
// MiraiDailySplit by itself, once a day between 17:00 and 18:00 UTC. The ETH can only go to MiraiDailySplit or back
// to the team's wallet (kan3). The operator is the server's keeper key: it can only start the daily send.
//
// Dry run:   forge script script/DeployDailyFeeder.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --slow --private-key <deployer key>; writes deployments/dailyfeeder-4663.json

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {MiraiDailyFeeder} from "../src/buyback/MiraiDailyFeeder.sol";

contract DeployDailyFeeder is Script {
    address internal constant DAILY = 0x0cE057be7A2510Cff29B19de780bEcA594B04931;
    address payable internal constant TEAM = payable(0xCa79D86D6a616fdfF1F1308CBa482A0fAe08A5f7);
    address internal constant KEEPER = 0x4A564F1C18cF7127cc182A08303D62E82FB5510E;

    function run() external returns (MiraiDailyFeeder f) {
        require(block.chainid == 4663, "Robinhood Chain only");
        require(DAILY.code.length > 0, "daily split missing");
        vm.startBroadcast();
        f = new MiraiDailyFeeder(DAILY, TEAM, KEEPER);
        vm.stopBroadcast();
        require(address(f.daily()) == DAILY && f.team() == TEAM && f.operator() == KEEPER, "wiring");
        console2.log("MiraiDailyFeeder", address(f));
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            string memory o = "feeder";
            vm.serializeUint(o, "block", block.number);
            vm.serializeAddress(o, "daily", DAILY);
            vm.serializeAddress(o, "team", TEAM);
            vm.serializeAddress(o, "operator", KEEPER);
            vm.writeJson(vm.serializeAddress(o, "dailyFeeder", address(f)), "deployments/dailyfeeder-4663.json");
        }
    }
}
