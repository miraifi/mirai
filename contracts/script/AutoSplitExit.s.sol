// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Hands the $MIRAI creator fee role from the live splitter (MiraiFeeSplitter, owned by the guard) to MiraiAutoSplit.
// Two owner actions, each through the 48-hour timelock:
//   1. announce   guard -> splitter.announceExit(autoSplit)     the 30-day public notice starts when it executes
//   2. switch     guard -> splitter.executeExit()               only once those 30 days are over
// Nothing moves before step 2. Until then the announced move can be dropped with splitter.cancelExit (again through
// the timelock). Fees already credited to the live splitter stay there and are still split by it after the switch.
//
// The deployer can queue while it is a timelock proposer; after the Safe takes that role, set VIA_SAFE=1: the script
// then sends nothing and prints the Safe transaction (to the timelock, value 0, data as printed). The deployer stays
// an executor, so the :…Execute steps are sent by the deployer.
//
// AUTO_SPLIT=<address>, or deployments/autosplit-4663.json from script/DeployAutoSplit.s.sol. ROUND=n re-queues after a cancel.
//
// Announce:  forge script script/AutoSplitExit.s.sol:AutoSplitExitSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
//            48 hours later the same with :AutoSplitExitExecute
// Switch:    :AutoSplitSwitchSchedule (any time after the announce executed; ready when the 30 days are over),
//            then :AutoSplitSwitchExecute
// Add --broadcast --private-key <deployer key> to send. A broadcast schedule writes deployments/autosplit-announce-4663.json
// or deployments/autosplit-switch-4663.json.

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiAutoSplit} from "../src/buyback/MiraiAutoSplit.sol";
import {MiraiFeeSplitter, IPoolHook} from "../src/buyback/MiraiFeeSplitter.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {AutoSplitMainnet} from "./DeployAutoSplit.s.sol";

/// @notice The two timelock operations, exactly as queued and executed.
library AutoSplitExitOps {
    address payable internal constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable internal constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    address payable internal constant SPLITTER = AutoSplitMainnet.OLD_SPLITTER;

    function announceData(address autoSplit) internal pure returns (bytes memory) {
        return abi.encodeCall(
            MiraiGuard.execute, (SPLITTER, 0, abi.encodeCall(MiraiFeeSplitter.announceExit, (autoSplit)))
        );
    }

    function switchData() internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (SPLITTER, 0, abi.encodeCall(MiraiFeeSplitter.executeExit, ())));
    }

    function announceSalt(address autoSplit, uint256 round) internal pure returns (bytes32) {
        return keccak256(abi.encode("MIRAI: announce the creator fee role move to the auto splitter", autoSplit, round));
    }

    function switchSalt(address autoSplit, uint256 round) internal pure returns (bytes32) {
        return keccak256(abi.encode("MIRAI: move the creator fee role to the auto splitter", autoSplit, round));
    }

    /// @dev The Safe transaction that queues an operation: to the timelock, value 0, this data.
    function safeTx(bytes memory data, bytes32 salt, uint256 delay) internal pure returns (bytes memory) {
        return abi.encodeCall(TimelockController.schedule, (GUARD, 0, data, bytes32(0), salt, delay));
    }

    /// @dev The auto splitter claims from the same fee ledger and pays the same seat funder and team.
    function checkAuto(MiraiAutoSplit a) internal view {
        require(address(a).code.length != 0, "no contract at AUTO_SPLIT");
        MiraiFeeSplitter old = MiraiFeeSplitter(SPLITTER);
        require(address(a.escrow()) == address(old.escrow()) && address(a.factory()) == address(old.factory()), "ledger");
        require(a.hook() == address(old.hook()) && a.poolId() == old.poolId(), "pool");
        require(address(a.token()) == address(old.token()), "token");
        require(a.staking() == old.staking() && a.team() == old.team(), "seat funder or team");
        require(a.stock() == AutoSplitMainnet.STOCK_FUNDER && a.gpu() == AutoSplitMainnet.GPU_WALLET, "stock or GPU");
        require(a.owner() == GUARD && old.owner() == GUARD, "both owned by the guard");
        require(a.exitTo() == address(0), "the auto splitter has an exit announced");
    }
}

abstract contract AutoSplitExitBase is Script {
    using stdJson for string;

    TimelockController internal constant TL = TimelockController(AutoSplitExitOps.TIMELOCK);
    MiraiFeeSplitter internal constant OLD = MiraiFeeSplitter(AutoSplitExitOps.SPLITTER);

    function _auto() internal view returns (MiraiAutoSplit a) {
        address x = vm.envOr("AUTO_SPLIT", address(0));
        if (x == address(0)) {
            x = vm.readFile(vm.envOr("AUTO_OUT", string("deployments/autosplit-4663.json"))).readAddress(".autoSplit");
        }
        a = MiraiAutoSplit(payable(x));
        AutoSplitExitOps.checkAuto(a);
    }

    function _round() internal view returns (uint256) {
        return vm.envOr("ROUND", uint256(1));
    }

    /// @dev Prints the operation; queues it unless VIA_SAFE is set. Returns its id.
    function _queue(string memory what, bytes memory data, bytes32 salt, uint256 delay) internal returns (bytes32 opId) {
        opId = TL.hashOperation(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt);
        require(!TL.isOperation(opId), "already queued: use ROUND=n after a cancel");
        console2.log(what);
        console2.log("target (guard)      ", AutoSplitExitOps.GUARD);
        console2.log("delay (s)           ", delay);
        console2.log("op id");
        console2.logBytes32(opId);
        console2.log("salt");
        console2.logBytes32(salt);
        console2.log("payload (guard.execute)");
        console2.logBytes(data);
        console2.log("Safe transaction: to the timelock", address(TL), "value 0, data:");
        console2.logBytes(AutoSplitExitOps.safeTx(data, salt, delay));
        if (vm.envOr("VIA_SAFE", false)) {
            console2.log("VIA_SAFE: nothing sent; ready at (unix, if queued now)", block.timestamp + delay);
            return opId;
        }
        vm.startBroadcast();
        TL.schedule(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt, delay);
        vm.stopBroadcast();
        require(TL.isOperationPending(opId), "not queued");
        console2.log("ready at (unix)     ", TL.getTimestamp(opId));
    }

    function _save(string memory key, bytes32 opId, bytes memory data, bytes32 salt, address a) internal {
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.envOr("VIA_SAFE", false)) return;
        string memory j = key;
        j.serialize("autoSplit", a);
        j.serialize("opId", opId);
        j.serialize("salt", salt);
        j.serialize("payload", data);
        vm.writeJson(j.serialize("readyAt", TL.getTimestamp(opId)), string.concat("deployments/autosplit-", key, "-4663.json"));
    }
}

/// @notice Step 1a: queue guard -> splitter.announceExit(autoSplit).
contract AutoSplitExitSchedule is AutoSplitExitBase {
    function run() external returns (bytes32 opId, bytes memory data, bytes32 salt, uint256 delay) {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiAutoSplit a = _auto();
        require(OLD.exitTo() == address(0), "the live splitter already has an exit announced");
        data = AutoSplitExitOps.announceData(address(a));
        salt = AutoSplitExitOps.announceSalt(address(a), _round());
        delay = TL.getMinDelay();

        // the same call, made now by the timelock, must go through and start the 30 days
        uint256 snap = vm.snapshotState();
        vm.prank(address(TL));
        MiraiGuard(AutoSplitExitOps.GUARD).execute(
            AutoSplitExitOps.SPLITTER, 0, abi.encodeCall(MiraiFeeSplitter.announceExit, (address(a)))
        );
        require(OLD.exitTo() == address(a) && OLD.exitReadyAt() == block.timestamp + 30 days, "announce");
        vm.revertToState(snap);

        opId = _queue("announce: splitter.announceExit(autoSplit)", data, salt, delay);
        console2.log("auto splitter       ", address(a));
        console2.log("switch possible from (unix, about)", block.timestamp + delay + 30 days);
        if (TL.isOperation(opId)) _save("announce", opId, data, salt, address(a));
    }
}

/// @notice Step 1b, 48 hours later: run the announce. The 30 days start now.
contract AutoSplitExitExecute is AutoSplitExitBase {
    function run() external returns (uint256 exitReadyAt) {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiAutoSplit a = _auto();
        bytes memory data = AutoSplitExitOps.announceData(address(a));
        bytes32 salt = AutoSplitExitOps.announceSalt(address(a), _round());
        require(TL.isOperationReady(TL.hashOperation(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt)), "not ready");

        vm.startBroadcast();
        TL.execute(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt);
        vm.stopBroadcast();

        exitReadyAt = OLD.exitReadyAt();
        require(OLD.exitTo() == address(a) && exitReadyAt == block.timestamp + 30 days, "announced");
        console2.log("announced; the switch is possible from (unix)", exitReadyAt);
    }
}

/// @notice Step 2a: queue guard -> splitter.executeExit(), ready no earlier than the end of the 30 days.
contract AutoSplitSwitchSchedule is AutoSplitExitBase {
    function run() external returns (bytes32 opId, bytes memory data, bytes32 salt, uint256 delay) {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiAutoSplit a = _auto();
        require(OLD.exitTo() == address(a), "announce first");
        uint256 readyAt = OLD.exitReadyAt();
        data = AutoSplitExitOps.switchData();
        salt = AutoSplitExitOps.switchSalt(address(a), _round());
        delay = TL.getMinDelay();
        if (readyAt > block.timestamp + delay) delay = readyAt - block.timestamp;
        opId = _queue("switch: splitter.executeExit()", data, salt, delay);
        console2.log("splitter exit ready (unix)", readyAt);
        if (TL.isOperation(opId)) _save("switch", opId, data, salt, address(a));
    }
}

/// @notice Step 2b: move the role. From here every creator fee goes to the auto splitter.
contract AutoSplitSwitchExecute is AutoSplitExitBase {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiAutoSplit a = _auto();
        bytes memory data = AutoSplitExitOps.switchData();
        bytes32 salt = AutoSplitExitOps.switchSalt(address(a), _round());
        require(TL.isOperationReady(TL.hashOperation(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt)), "not ready");
        require(block.timestamp >= OLD.exitReadyAt(), "the 30 days are not over");

        vm.startBroadcast();
        TL.execute(AutoSplitExitOps.GUARD, 0, data, bytes32(0), salt);
        vm.stopBroadcast();

        require(IPoolHook(a.hook()).launches(a.poolId()).creator == address(a) && a.isRecipient(), "role");
        console2.log("creator fee recipient is now the auto splitter", address(a));
    }
}
