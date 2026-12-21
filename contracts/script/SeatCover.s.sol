// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Queues one owner action through the 48-hour timelock: the SeatVault asks for more $MIRAI behind each dollar of line.
//   baseCoverBps   20000 -> 40000 (4x the line in calm hours)
//   stressCoverBps 30000 -> 50000 (5x while the price moves fast or is old)
// Every other seat setting is read from the vault and written back unchanged.
//
// Dry run:   forge script script/SeatCover.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {SeatVault} from "../src/SeatVault.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library SeatCover {
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    SeatVault constant VAULT = SeatVault(0xBC27dE7eBff0D912049c98725a7d5169b1d2080e);
    bytes32 constant SALT = keccak256("MIRAI: seat cover 4x and 5x");

    function params() internal view returns (SeatVault.SeatParams memory sp) {
        sp = VAULT.seatParams();
        sp.baseCoverBps = 40_000;
        sp.stressCoverBps = 50_000;
    }

    function payload(SeatVault.SeatParams memory sp) internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (address(VAULT), 0, abi.encodeCall(SeatVault.setSeatParams, (sp))));
    }
}

contract SeatCoverSchedule is Script {
    using stdJson for string;

    function run() external returns (bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(SeatCover.TIMELOCK);
        bytes memory data = SeatCover.payload(SeatCover.params());
        uint256 delay = tl.getMinDelay();

        vm.startBroadcast();
        tl.schedule(SeatCover.GUARD, 0, data, bytes32(0), SeatCover.SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperation(SeatCover.GUARD, 0, data, bytes32(0), SeatCover.SALT);
        require(tl.isOperationPending(opId), "not scheduled");
        console2.logBytes32(opId);
        console2.log("ready at (unix) ", tl.getTimestamp(opId));
        string memory o = "seatcover";
        o.serialize("payload", data);
        o.serialize("salt", SeatCover.SALT);
        o.serialize("opId", opId);
        o.serialize("baseCoverBps", uint256(40_000));
        o.serialize("stressCoverBps", uint256(50_000));
        vm.writeJson(o.serialize("readyAt", tl.getTimestamp(opId)), "deployments/seatcover-4663.json");
    }
}
