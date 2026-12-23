// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one owner action through the 48-hour timelock: the pool's early-exit fee goes from 0.5% to 0.
//   MiraiPool.setParams(current params, earlyExitBps = 0)
// Why: the 7-day window restarts on any deposit made to an address, by anyone (a deposit names its receiver), and on
// a few public calls that add to a sponsor's stake. With a fee, a stranger could keep a lender or a sponsor inside the
// window and make them pay 0.5% to leave. With no fee the restart costs nobody anything. Nothing else changes: the
// script copies every other parameter as it is when scheduled, and :Execute refuses to run if any of them changed.
//
// Dry run:   forge script script/ExitFeeZero.s.sol:ExitFeeZeroSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key> (writes OUT, default deployments/fork-exitfeezero.json)
// After the wait: :ExitFeeZeroExecute with the same OUT.

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiPool} from "../src/MiraiPool.sol";
import {Params} from "../src/MiraiTypes.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library ExitFeeZero {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    MiraiPool constant POOL = MiraiPool(0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1);
    bytes32 constant SALT = keccak256("MIRAI: pool early-exit fee to 0");

    /// @dev The params to set: `p` with the early-exit fee at 0.
    function target(Params memory p) internal pure returns (Params memory q) {
        q = abi.decode(abi.encode(p), (Params)); // a copy: `p` stays as it was
        q.earlyExitBps = 0;
    }

    function payload(Params memory p) internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (address(POOL), 0, abi.encodeCall(MiraiPool.setParams, (target(p)))));
    }
}

contract ExitFeeZeroSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        require(ExitFeeZero.POOL.owner() == ExitFeeZero.GUARD, "pool owner");
        TimelockController tl = TimelockController(ExitFeeZero.TIMELOCK);
        Params memory p = ExitFeeZero.POOL.getParams();
        require(p.earlyExitBps != 0, "already 0");
        bytes memory data = ExitFeeZero.payload(p);
        uint256 delay = tl.getMinDelay();

        // the same call, made now by the owner, goes through
        uint256 snap = vm.snapshotState();
        vm.prank(ExitFeeZero.GUARD);
        ExitFeeZero.POOL.setParams(ExitFeeZero.target(p));
        require(ExitFeeZero.POOL.getParams().earlyExitBps == 0, "not set");
        vm.revertToState(snap);

        vm.startBroadcast();
        tl.schedule(ExitFeeZero.GUARD, 0, data, bytes32(0), ExitFeeZero.SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperation(ExitFeeZero.GUARD, 0, data, bytes32(0), ExitFeeZero.SALT);
        console2.log("early-exit fee now (bps)", p.earlyExitBps, "-> 0");
        console2.log("op id");
        console2.logBytes32(opId);
        console2.log("ready at (unix)", tl.getTimestamp(opId));
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return opId;
        require(tl.isOperationPending(opId), "not scheduled");
        string memory o = "exitfee";
        o.serialize("payload", data);
        o.serialize("salt", ExitFeeZero.SALT);
        o.serialize("opId", opId);
        vm.writeJson(
            o.serialize("readyAt", tl.getTimestamp(opId)),
            vm.envOr("OUT", string("deployments/fork-exitfeezero.json"))
        );
    }
}

contract ExitFeeZeroExecute is Script {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(ExitFeeZero.TIMELOCK);
        bytes memory data =
            vm.readFile(vm.envOr("OUT", string("deployments/fork-exitfeezero.json"))).readBytes(".payload");
        // every other parameter must still be what it was when this was scheduled
        Params memory p = ExitFeeZero.POOL.getParams();
        require(keccak256(ExitFeeZero.payload(p)) == keccak256(data), "pool params changed since scheduling");

        vm.startBroadcast();
        tl.execute(ExitFeeZero.GUARD, 0, data, bytes32(0), ExitFeeZero.SALT);
        vm.stopBroadcast();

        require(ExitFeeZero.POOL.getParams().earlyExitBps == 0, "fee not 0");
        console2.log("early-exit fee is 0");
    }
}

