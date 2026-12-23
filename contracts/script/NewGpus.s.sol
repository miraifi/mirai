// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one batch of owner actions through the 48-hour timelock: three more GPU models on the ComputeDesk, each with
// its first price and the same three series the first models have, capped small while the models are new.
//   addGpu("l40s", "L40S", "L40S") · addGpu("h200", "H200", "H200") · addGpu("rtx5090", "RTX 5090", "RTX5090")
//   setPrice(id, market median today) for each, 6 decimals, the same reading the price poster uses
//   openSeries(id, 18 Jan / 19 Mar / 17 Jun 2027, 2% / 6% / 12% premium, 100 hours) for each
// The desk's 5% markup and the series premium come on top of the price, as for the first three models. After it runs,
// the price poster keeps the three prices current (server/compute/prices.mjs: lock true for these keys).
//
// Dry run:   forge script script/NewGpus.s.sol:NewGpusSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key> (writes OUT, default deployments/fork-newgpus.json)
// After the wait: :NewGpusExecute

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library NewGpus {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    ComputeDesk constant DESK = ComputeDesk(0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a);
    bytes32 constant SALT = keccak256("MIRAI: L40S, H200 and RTX 5090 on the desk");
    uint256 constant FIRST_ID = 3; // the desk lists RTX 4090, A100 80GB, H100 today
    uint256 constant CAP = 100e18;

    function gpus()
        internal
        pure
        returns (bytes32[3] memory keys, string[3] memory names, string[3] memory symbols, uint256[3] memory prices)
    {
        keys = [bytes32("l40s"), bytes32("h200"), bytes32("rtx5090")];
        names = ["L40S", "H200", "RTX 5090"];
        symbols = ["L40S", "H200", "RTX5090"];
        // market medians on 22 Dec 2026 (miraifi.family/api/compute), USD per hour, 6 decimals
        prices = [uint256(1_675_000), uint256(4_732_400), uint256(861_900)];
    }

    function series() internal pure returns (uint64[3] memory expiries, uint16[3] memory premiums) {
        expiries = [uint64(1_800_230_400), uint64(1_805_414_400), uint64(1_813_190_400)]; // 18 Jan, 19 Mar, 17 Jun 2027
        premiums = [uint16(200), uint16(600), uint16(1_200)];
    }

    function calls() internal pure returns (bytes[] memory out) {
        (bytes32[3] memory keys, string[3] memory names, string[3] memory symbols, uint256[3] memory prices) = gpus();
        (uint64[3] memory expiries, uint16[3] memory premiums) = series();
        out = new bytes[](15);
        uint256 n;
        for (uint256 i; i < 3; ++i) {
            out[n++] = abi.encodeCall(ComputeDesk.addGpu, (keys[i], names[i], symbols[i]));
        }
        for (uint256 i; i < 3; ++i) {
            out[n++] = abi.encodeCall(ComputeDesk.setPrice, (FIRST_ID + i, prices[i]));
        }
        for (uint256 i; i < 3; ++i) {
            for (uint256 j; j < 3; ++j) {
                out[n++] = abi.encodeCall(ComputeDesk.openSeries, (FIRST_ID + i, expiries[j], premiums[j], CAP));
            }
        }
    }

    function batch()
        internal
        pure
        returns (address[] memory targets, uint256[] memory values, bytes[] memory payloads)
    {
        bytes[] memory c = calls();
        targets = new address[](c.length);
        values = new uint256[](c.length);
        payloads = new bytes[](c.length);
        for (uint256 i; i < c.length; ++i) {
            targets[i] = GUARD;
            payloads[i] = abi.encodeCall(MiraiGuard.execute, (address(DESK), 0, c[i]));
        }
    }

    function opId() internal view returns (bytes32) {
        (address[] memory t, uint256[] memory v, bytes[] memory p) = batch();
        return TimelockController(TIMELOCK).hashOperationBatch(t, v, p, bytes32(0), SALT);
    }

    /// @dev What the batch expects to find: the first three models and nothing else, and these keys free.
    function requireReady() internal view {
        require(DESK.owner() == GUARD, "desk owner");
        require(DESK.gpuCount() == FIRST_ID, "the desk does not list exactly three GPUs");
        (bytes32[3] memory keys,,,) = gpus();
        for (uint256 i; i < FIRST_ID; ++i) {
            bytes32 k = DESK.gpuInfo(i).key;
            require(k != keys[0] && k != keys[1] && k != keys[2], "key taken");
        }
    }
}

contract NewGpusSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        NewGpus.requireReady();
        TimelockController tl = TimelockController(NewGpus.TIMELOCK);
        uint256 delay = tl.getMinDelay();
        (uint64[3] memory expiries,) = NewGpus.series();
        require(block.timestamp + delay + 7 days < expiries[0], "too late for the first expiry");
        _tryNow();
        _schedule(tl, delay);

        opId = NewGpus.opId();
        console2.log("op id");
        console2.logBytes32(opId);
        console2.log("ready at (unix)", tl.getTimestamp(opId));
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return opId;
        require(tl.isOperationPending(opId), "not scheduled");
        string memory o = "newgpus";
        o.serialize("salt", NewGpus.SALT);
        o.serialize("opId", opId);
        vm.writeJson(
            o.serialize("readyAt", tl.getTimestamp(opId)), vm.envOr("OUT", string("deployments/fork-newgpus.json"))
        );
    }

    /// @dev The same calls, made now by the owner, all go through.
    function _tryNow() internal {
        uint256 snap = vm.snapshotState();
        bytes[] memory c = NewGpus.calls();
        uint256 seriesBefore = NewGpus.DESK.seriesCount();
        for (uint256 i; i < c.length; ++i) {
            vm.prank(NewGpus.GUARD);
            (bool ok,) = address(NewGpus.DESK).call(c[i]);
            require(ok, "a call fails now");
        }
        require(NewGpus.DESK.gpuCount() == NewGpus.FIRST_ID + 3, "gpus");
        require(NewGpus.DESK.seriesCount() == seriesBefore + 9, "series");
        console2.log("calls in the batch", c.length);
        vm.revertToState(snap);
    }

    function _schedule(TimelockController tl, uint256 delay) internal {
        (address[] memory t, uint256[] memory v, bytes[] memory p) = NewGpus.batch();
        vm.startBroadcast();
        tl.scheduleBatch(t, v, p, bytes32(0), NewGpus.SALT, delay);
        vm.stopBroadcast();
    }
}

contract NewGpusExecute is Script {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        NewGpus.requireReady();
        TimelockController tl = TimelockController(NewGpus.TIMELOCK);
        (address[] memory t, uint256[] memory v, bytes[] memory p) = NewGpus.batch();
        uint256 seriesBefore = NewGpus.DESK.seriesCount();

        vm.startBroadcast();
        tl.executeBatch(t, v, p, bytes32(0), NewGpus.SALT);
        vm.stopBroadcast();

        require(NewGpus.DESK.gpuCount() == NewGpus.FIRST_ID + 3, "gpus");
        require(NewGpus.DESK.seriesCount() == seriesBefore + 9, "series");
        console2.log("three GPUs listed; first new series id", seriesBefore);
    }
}
