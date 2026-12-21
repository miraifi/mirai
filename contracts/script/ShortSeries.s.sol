// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one owner action through the 48-hour timelock: a short series of RTX 4090 hours on the ComputeDesk.
//   openSeries(0, 28 Dec 2026 00:00 UTC, 1% premium, 20 hours)
// The first series ends on 18 Jan 2027. A short one gives buyers a cheaper choice for hours they use this week, and lets
// the swap-back of unused hours be seen on mainnet within days. No price, fee or other series changes.
//
// Dry run:   forge script script/ShortSeries.s.sol:ShortSeriesSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>
// After the wait: the same with :ShortSeriesExecute

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library ShortSeries {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    ComputeDesk constant DESK = ComputeDesk(0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a);
    bytes32 constant SALT = keccak256("MIRAI: short RTX 4090 series to 28 Dec 2026");
    uint256 constant GPU = 0; // RTX 4090
    uint64 constant EXPIRY = 1_798_416_000; // 28 Dec 2026 00:00 UTC
    uint16 constant PREMIUM_BPS = 100;
    uint256 constant CAP = 20e18;

    function payload() internal pure returns (bytes memory) {
        return abi.encodeCall(
            MiraiGuard.execute, (address(DESK), 0, abi.encodeCall(ComputeDesk.openSeries, (GPU, EXPIRY, PREMIUM_BPS, CAP)))
        );
    }
}

contract ShortSeriesSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(ShortSeries.TIMELOCK);
        bytes memory data = ShortSeries.payload();
        uint256 delay = tl.getMinDelay();
        require(block.timestamp + delay + 1 days < ShortSeries.EXPIRY, "too late for this expiry");

        vm.startBroadcast();
        tl.schedule(ShortSeries.GUARD, 0, data, bytes32(0), ShortSeries.SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperation(ShortSeries.GUARD, 0, data, bytes32(0), ShortSeries.SALT);
        require(tl.isOperationPending(opId), "not scheduled");
        console2.logBytes32(opId);
        console2.log("ready at (unix) ", tl.getTimestamp(opId));
        string memory o = "short";
        o.serialize("payload", data);
        o.serialize("salt", ShortSeries.SALT);
        o.serialize("opId", opId);
        o.serialize("expiry", uint256(ShortSeries.EXPIRY));
        vm.writeJson(
            o.serialize("readyAt", tl.getTimestamp(opId)),
            vm.envOr("OUT", string("deployments/fork-shortseries.json"))
        );
    }
}

contract ShortSeriesExecute is Script {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(ShortSeries.TIMELOCK);
        uint256 id = ShortSeries.DESK.seriesCount();

        vm.startBroadcast();
        tl.execute(ShortSeries.GUARD, 0, ShortSeries.payload(), bytes32(0), ShortSeries.SALT);
        vm.stopBroadcast();

        require(ShortSeries.DESK.seriesCount() == id + 1, "no new series");
        console2.log("series open, id ", id);
    }
}
