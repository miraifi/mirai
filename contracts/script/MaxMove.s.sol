// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one owner action through the 48-hour timelock: the compute desk's poster may move a GPU price at most 10% in one
// post, down from 30%.
//   ComputeDesk.setMaxMoveBps(1000)
// Why (review, 22 Dec 2026): the poster is a hot key on the server, held to one post an hour per GPU. At 30% a stolen key
// walks a price to 0.02% of itself in a day, buys a series' remaining hours for cents and dilutes the average that
// swap-back pays. At 10% the same day ends at about 8%, and the server's watchdog tells the owner long before, so the
// guardian can pause the desk. The poster reads maxMoveBps from the contract, so nothing else changes.
//
// Dry run:   forge script script/MaxMove.s.sol:MaxMoveSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key> (writes OUT, default deployments/fork-maxmove.json)
// After the wait: :MaxMoveExecute with the same OUT.

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library MaxMove {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    ComputeDesk constant DESK = ComputeDesk(0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a);
    uint16 constant BPS = 1_000;
    bytes32 constant SALT = keccak256("MIRAI: compute desk max move 10%");

    function payload() internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (address(DESK), 0, abi.encodeCall(ComputeDesk.setMaxMoveBps, (BPS))));
    }
}

contract MaxMoveSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        require(MaxMove.DESK.owner() == MaxMove.GUARD, "desk owner");
        require(MaxMove.DESK.maxMoveBps() != MaxMove.BPS, "already 10%");
        TimelockController tl = TimelockController(MaxMove.TIMELOCK);
        bytes memory data = MaxMove.payload();
        uint256 delay = tl.getMinDelay();

        // the same call, made now by the owner, goes through
        uint256 snap = vm.snapshotState();
        vm.prank(MaxMove.GUARD);
        MaxMove.DESK.setMaxMoveBps(MaxMove.BPS);
        require(MaxMove.DESK.maxMoveBps() == MaxMove.BPS, "not set");
        vm.revertToState(snap);

        vm.startBroadcast();
        tl.schedule(MaxMove.GUARD, 0, data, bytes32(0), MaxMove.SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperation(MaxMove.GUARD, 0, data, bytes32(0), MaxMove.SALT);
        console2.log("max move now (bps)", MaxMove.DESK.maxMoveBps(), "-> 1000");
        console2.log("op id");
        console2.logBytes32(opId);
        console2.log("ready at (unix)", tl.getTimestamp(opId));
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return opId;
        require(tl.isOperationPending(opId), "not scheduled");
        string memory o = "maxmove";
        o.serialize("payload", data);
        o.serialize("salt", MaxMove.SALT);
        o.serialize("opId", opId);
        vm.writeJson(o.serialize("readyAt", tl.getTimestamp(opId)), vm.envOr("OUT", string("deployments/fork-maxmove.json")));
    }
}

contract MaxMoveExecute is Script {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(MaxMove.TIMELOCK);
        vm.startBroadcast();
        tl.execute(MaxMove.GUARD, 0, MaxMove.payload(), bytes32(0), MaxMove.SALT);
        vm.stopBroadcast();
        require(MaxMove.DESK.maxMoveBps() == MaxMove.BPS, "not 10%");
        console2.log("compute desk max move is 10%");
    }
}
