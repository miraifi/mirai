// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one owner action through the 48-hour timelock: the smallest $MIRAI line goes from $25 to $5.
//   minOpenLine 25e6 -> 5e6
// Every other rule is read from the vault and written back unchanged: the stake is still worth 5x the line (4x after
// a calm, fully recorded week), so a $5 line takes about $25 of $MIRAI.
//
// Dry run:   forge script script/SeatMin.s.sol:SeatMinSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>
// After the wait: the same with :SeatMinExecute

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {SeatVault2} from "../src/v3/SeatVault2.sol";
import {Rules} from "../src/v3/SeatTypes.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library SeatMin {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    SeatVault2 constant VAULT = SeatVault2(0xec73B5A132f5A17d9cB393777a52ab910299ae5c);
    bytes32 constant SALT = keccak256("MIRAI: smallest seat line 5 USDG");
    uint64 constant MIN_LINE = 5e6;

    function next() internal view returns (Rules memory r) {
        r = VAULT.rules();
        r.minOpenLine = MIN_LINE;
    }

    function payload(Rules memory r) internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (address(VAULT), 0, abi.encodeCall(SeatVault2.setRules, (r))));
    }
}

contract SeatMinSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(SeatMin.TIMELOCK);
        bytes memory data = SeatMin.payload(SeatMin.next());
        uint256 delay = tl.getMinDelay();

        vm.startBroadcast();
        tl.schedule(SeatMin.GUARD, 0, data, bytes32(0), SeatMin.SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperation(SeatMin.GUARD, 0, data, bytes32(0), SeatMin.SALT);
        require(tl.isOperationPending(opId), "not scheduled");
        console2.logBytes32(opId);
        console2.log("ready at (unix) ", tl.getTimestamp(opId));
        string memory o = "seatmin";
        o.serialize("payload", data);
        o.serialize("salt", SeatMin.SALT);
        o.serialize("opId", opId);
        o.serialize("minOpenLine", uint256(SeatMin.MIN_LINE));
        vm.writeJson(
            o.serialize("readyAt", tl.getTimestamp(opId)),
            vm.envOr("OUT", string("deployments/fork-seatmin.json"))
        );
    }
}

contract SeatMinExecute is Script {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(SeatMin.TIMELOCK);
        bytes memory data = vm.readFile("deployments/seatmin-4663.json").readBytes(".payload");
        bytes32 before = keccak256(abi.encode(SeatMin.next()));

        vm.startBroadcast();
        tl.execute(SeatMin.GUARD, 0, data, bytes32(0), SeatMin.SALT);
        vm.stopBroadcast();

        require(SeatMin.VAULT.rules().minOpenLine == SeatMin.MIN_LINE, "minimum not set");
        require(keccak256(abi.encode(SeatMin.VAULT.rules())) == before, "another rule changed");
        console2.log("smallest seat line is now 5 USDG");
    }
}
