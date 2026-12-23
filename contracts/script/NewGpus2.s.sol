// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues the second batch of new GPU models through the 48-hour timelock, after NewGpus (its predecessor: this batch
// cannot run before that one has). Four more models, from the cheapest to the fastest, so the desk lists ten:
//   addGpu("b200", "B200", "B200") · addGpu("pro6000", "RTX PRO 6000", "PRO6000")
//   addGpu("a6000", "RTX A6000", "A6000") · addGpu("rtx3090", "RTX 3090", "RTX3090")
//   setPrice(id, market median today) for each, 6 decimals: the middle of the two open datasets, as the poster reads them
//   openSeries(id, 18 Jan / 19 Mar / 17 Jun 2027, 2% / 6% / 12% premium, 100 hours) for each
// The desk's 5% markup and the series premium come on top of the price, as for the first three models. After it runs,
// the price poster keeps the three prices current (server/compute/prices.mjs: lock true for these keys).
//
// Dry run:   forge script script/NewGpus2.s.sol:NewGpus2Schedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key> (writes OUT, default deployments/fork-newgpus2.json)
// After the wait, and after NewGpus has run: :NewGpus2Execute

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {NewGpus} from "./NewGpus.s.sol";

library NewGpus2 {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    ComputeDesk constant DESK = ComputeDesk(0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a);
    bytes32 constant SALT = keccak256("MIRAI: B200, RTX PRO 6000, RTX A6000 and RTX 3090 on the desk");
    uint256 constant FIRST_ID = 6; // after RTX 4090, A100 80GB, H100, and L40S, H200, RTX 5090 from NewGpus
    uint256 constant N = 4;
    uint256 constant CAP = 100e18;

    function gpus()
        internal
        pure
        returns (bytes32[4] memory keys, string[4] memory names, string[4] memory symbols, uint256[4] memory prices)
    {
        keys = [bytes32("b200"), bytes32("pro6000"), bytes32("a6000"), bytes32("rtx3090")];
        names = ["B200", "RTX PRO 6000", "RTX A6000", "RTX 3090"];
        symbols = ["B200", "PRO6000", "A6000", "RTX3090"];
        // 22 Dec 2026, USD per hour, 6 decimals: the middle of GPUPerHour's daily median and GetDeploying's weekly
        // on-demand median (B200 10.44 / 8.6269, RTX PRO 6000 2.0739 / 2.628, RTX A6000 0.57 / 0.69, RTX 3090 0.2971 / 0.185)
        prices = [uint256(9_533_450), uint256(2_350_950), uint256(630_000), uint256(241_050)];
    }

    function series() internal pure returns (uint64[3] memory expiries, uint16[3] memory premiums) {
        expiries = [uint64(1_800_230_400), uint64(1_805_414_400), uint64(1_813_190_400)]; // 18 Jan, 19 Mar, 17 Jun 2027
        premiums = [uint16(200), uint16(600), uint16(1_200)];
    }

    function calls() internal pure returns (bytes[] memory out) {
        (bytes32[4] memory keys, string[4] memory names, string[4] memory symbols, uint256[4] memory prices) = gpus();
        (uint64[3] memory expiries, uint16[3] memory premiums) = series();
        out = new bytes[](5 * N);
        uint256 n;
        for (uint256 i; i < N; ++i) {
            out[n++] = abi.encodeCall(ComputeDesk.addGpu, (keys[i], names[i], symbols[i]));
        }
        for (uint256 i; i < N; ++i) {
            out[n++] = abi.encodeCall(ComputeDesk.setPrice, (FIRST_ID + i, prices[i]));
        }
        for (uint256 i; i < N; ++i) {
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
        return TimelockController(TIMELOCK).hashOperationBatch(t, v, p, predecessor(), SALT);
    }

    /// @dev This batch runs only after NewGpus has.
    function predecessor() internal view returns (bytes32) {
        return NewGpus.opId();
    }

    /// @dev What the batch expects to find when it runs: the six models before it and nothing else, these keys free.
    function requireReady() internal view {
        require(DESK.owner() == GUARD, "desk owner");
        require(DESK.gpuCount() == FIRST_ID, "the desk does not list exactly six GPUs");
        (bytes32[4] memory keys,,,) = gpus();
        for (uint256 i; i < FIRST_ID; ++i) {
            bytes32 k = DESK.gpuInfo(i).key;
            require(k != keys[0] && k != keys[1] && k != keys[2] && k != keys[3], "key taken");
        }
    }
}

contract NewGpus2Schedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(NewGpus2.TIMELOCK);
        require(tl.isOperationPending(NewGpus2.predecessor()), "NewGpus is not queued");
        uint256 delay = tl.getMinDelay();
        (uint64[3] memory expiries,) = NewGpus2.series();
        require(block.timestamp + delay + 7 days < expiries[0], "too late for the first expiry");
        _tryNow();
        _schedule(tl, delay);

        opId = NewGpus2.opId();
        console2.log("op id");
        console2.logBytes32(opId);
        console2.log("ready at (unix)", tl.getTimestamp(opId));
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return opId;
        require(tl.isOperationPending(opId), "not scheduled");
        string memory o = "newgpus2";
        o.serialize("salt", NewGpus2.SALT);
        o.serialize("predecessor", NewGpus2.predecessor());
        o.serialize("opId", opId);
        vm.writeJson(
            o.serialize("readyAt", tl.getTimestamp(opId)), vm.envOr("OUT", string("deployments/fork-newgpus2.json"))
        );
    }

    /// @dev NewGpus first, then these calls, made now by the owner: all go through.
    function _tryNow() internal {
        uint256 snap = vm.snapshotState();
        NewGpus.requireReady();
        bytes[] memory first = NewGpus.calls();
        for (uint256 i; i < first.length; ++i) {
            vm.prank(NewGpus2.GUARD);
            (bool ok1,) = address(NewGpus2.DESK).call(first[i]);
            require(ok1, "a NewGpus call fails now");
        }
        NewGpus2.requireReady();
        bytes[] memory c = NewGpus2.calls();
        uint256 seriesBefore = NewGpus2.DESK.seriesCount();
        for (uint256 i; i < c.length; ++i) {
            vm.prank(NewGpus2.GUARD);
            (bool ok,) = address(NewGpus2.DESK).call(c[i]);
            require(ok, "a call fails now");
        }
        require(NewGpus2.DESK.gpuCount() == NewGpus2.FIRST_ID + NewGpus2.N, "gpus");
        require(NewGpus2.DESK.seriesCount() == seriesBefore + 3 * NewGpus2.N, "series");
        console2.log("calls in the batch", c.length);
        vm.revertToState(snap);
    }

    function _schedule(TimelockController tl, uint256 delay) internal {
        (address[] memory t, uint256[] memory v, bytes[] memory p) = NewGpus2.batch();
        bytes32 pre = NewGpus2.predecessor();
        vm.startBroadcast();
        tl.scheduleBatch(t, v, p, pre, NewGpus2.SALT, delay);
        vm.stopBroadcast();
    }
}

contract NewGpus2Execute is Script {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        NewGpus2.requireReady();
        TimelockController tl = TimelockController(NewGpus2.TIMELOCK);
        (address[] memory t, uint256[] memory v, bytes[] memory p) = NewGpus2.batch();
        uint256 seriesBefore = NewGpus2.DESK.seriesCount();
        bytes32 pre = NewGpus2.predecessor();

        vm.startBroadcast();
        tl.executeBatch(t, v, p, pre, NewGpus2.SALT);
        vm.stopBroadcast();

        require(NewGpus2.DESK.gpuCount() == NewGpus2.FIRST_ID + NewGpus2.N, "gpus");
        require(NewGpus2.DESK.seriesCount() == seriesBefore + 3 * NewGpus2.N, "series");
        console2.log("ten GPUs listed; first new series id", seriesBefore);
    }
}
