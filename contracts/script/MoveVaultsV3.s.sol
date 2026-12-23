// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The move from the live vaults to the third generation, queued through the 48-hour timelock as two batches.
//   seat:  1. unstake the idle USDG to the payout wallet   2. use the new vault's identity, so the creator-fee money
//          that keeps arriving lands behind the new vault   3. a price source that never answers: no new lines
//   stock: unstake the idle USDG to the payout wallet (a vault with nothing free opens no line)
// Open lines, loans, stakes and deposits in the live vaults stay valid and can be closed as before.
// The share amounts are what is free when this is scheduled. If somebody opens a line in between, that batch reverts,
// nothing happens, and it is scheduled again with the new amount.
//
// Schedule:  forge script script/MoveVaultsV3.s.sol:MoveSchedule --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Execute:   the same with :MoveExecute, 48 hours later. Add --broadcast --private-key <deployer key> to send.

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {V3Mainnet} from "./DeployVaultsV3.s.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {SeatVault} from "../src/SeatVault.sol";
import {SeatVault2} from "../src/v3/SeatVault2.sol";
import {SponsorBase} from "../src/base/SponsorBase.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {SponsorView} from "../src/MiraiTypes.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";

struct Batch {
    address[] targets;
    uint256[] values;
    bytes[] payloads;
}

abstract contract MoveBase is Script {
    using stdJson for string;

    address payable internal constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);

    /// @dev The team's test agent, whose stake waits in the first seat vault.
    uint256 internal constant TEAM_AGENT = 25754;

    function _file() internal view returns (string memory) {
        return vm.envOr("V3_OUT", string("deployments/vaultsv3-4663.json"));
    }

    function _moveFile() internal view returns (string memory) {
        return vm.envOr("V3_MOVE", string("deployments/movev3-4663.json"));
    }

    function _salt(string memory name) internal view returns (bytes32) {
        return keccak256(bytes(string.concat("MIRAI: move the ", name, " vault ", vm.envOr("ROUND", string("1")))));
    }

    function _viaGuard(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (target, 0, data));
    }

    function _empty(uint256 n) internal pure returns (Batch memory b) {
        b.targets = new address[](n);
        b.values = new uint256[](n);
        b.payloads = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            b.targets[i] = V3Mainnet.GUARD;
        }
    }

    function _seatBatch(uint256 shares, uint256 newId, address noPrice) internal view returns (Batch memory b) {
        SeatVault old = SeatVault(V3Mainnet.SEAT_VAULT);
        b = _empty(3);
        b.payloads[0] = _viaGuard(address(old), abi.encodeCall(SponsorBase.unstake, (shares, old.payout())));
        b.payloads[1] = _viaGuard(address(old), abi.encodeCall(SponsorBase.setSponsorId, (newId)));
        b.payloads[2] = _viaGuard(address(old), abi.encodeCall(SeatVault.setOracle, (IPriceOracle(noPrice))));
    }

    function _stockBatch(uint256 shares) internal view returns (Batch memory b) {
        SponsorBase old = SponsorBase(V3Mainnet.STOCK_VAULT);
        b = _empty(1);
        b.payloads[0] = _viaGuard(address(old), abi.encodeCall(SponsorBase.unstake, (shares, old.payout())));
    }

    /// @dev Two things the first seat vault cannot do any more once it uses the new identity: close a line that is
    ///      open under the old one, and collect the fees the old one earned. A book with an unpaid fee could then not
    ///      take its stake back, so both must be settled before the move.
    function _requireSettled() internal view {
        SponsorView memory v = IMiraiPool(V3Mainnet.POOL).sponsorInfo(SponsorBase(V3Mainnet.SEAT_VAULT).sponsorId());
        require(v.delegatedOut == 0, "seat lines still open: their agents leave first");
        require(v.unclaimedFees == 0, "seat fees not collected: a book owner claims first");
        // under the shared identity a book left open here could record the new vault's loans and take its fees. The team's
        // own test book is the only one allowed; no new one can open after the batch, which takes the price away.
        SeatVault old = SeatVault(V3Mainnet.SEAT_VAULT);
        require(old.totalStaked() == old.books(TEAM_AGENT).staked, "somebody else has an open book: move in two steps");
    }

    function _freeShares(address vault) internal view returns (uint256) {
        MiraiPool pool = MiraiPool(V3Mainnet.POOL);
        return pool.convertToShares(pool.free(SponsorBase(vault).sponsorId()));
    }
}

contract MoveSchedule is MoveBase {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(TIMELOCK);
        string memory v3 = vm.readFile(_file());
        uint256 newId = v3.readUint(".seatSponsorId");
        address noPrice = v3.readAddress(".noPriceOracle");
        uint256 seatShares = _freeShares(V3Mainnet.SEAT_VAULT);
        uint256 stockShares = _freeShares(V3Mainnet.STOCK_VAULT);
        // even a dry run writes this file, and MoveExecute reads the queued amounts from it
        require(!vm.exists(_moveFile()) || vm.envOr("OVERWRITE", false), "a move is already queued in this file");
        _requireSettled();
        Batch memory seat = _seatBatch(seatShares, newId, noPrice);
        Batch memory stock = _stockBatch(stockShares);
        uint256 delay = tl.getMinDelay();

        vm.startBroadcast();
        tl.scheduleBatch(seat.targets, seat.values, seat.payloads, bytes32(0), _salt("seat"), delay);
        tl.scheduleBatch(stock.targets, stock.values, stock.payloads, bytes32(0), _salt("stock"), delay);
        vm.stopBroadcast();

        bytes32 seatOp = tl.hashOperationBatch(seat.targets, seat.values, seat.payloads, bytes32(0), _salt("seat"));
        console2.log("ready at (unix) ", tl.getTimestamp(seatOp));
        string memory j = "move";
        j.serialize("seatShares", seatShares);
        j.serialize("stockShares", stockShares);
        j.serialize("seatOp", seatOp);
        j.serialize(
            "stockOp", tl.hashOperationBatch(stock.targets, stock.values, stock.payloads, bytes32(0), _salt("stock"))
        );
        vm.writeJson(j.serialize("readyAt", tl.getTimestamp(seatOp)), _moveFile());
    }
}

contract MoveExecute is MoveBase {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(TIMELOCK);
        string memory v3 = vm.readFile(_file());
        string memory mv = vm.readFile(_moveFile());
        SeatVault2 seat2 = SeatVault2(v3.readAddress(".seatVault2"));
        Batch memory seat =
            _seatBatch(mv.readUint(".seatShares"), v3.readUint(".seatSponsorId"), v3.readAddress(".noPriceOracle"));
        Batch memory stock = _stockBatch(mv.readUint(".stockShares"));
        _requireSettled();

        vm.startBroadcast();
        tl.executeBatch(seat.targets, seat.values, seat.payloads, bytes32(0), _salt("seat"));
        // the first vault pointed the default hook at itself when it took the identity: put the new vault back
        seat2.rearm();
        tl.executeBatch(stock.targets, stock.values, stock.payloads, bytes32(0), _salt("stock"));
        vm.stopBroadcast();

        IMiraiPool pool = IMiraiPool(V3Mainnet.POOL);
        uint256 id = seat2.sponsorId();
        require(SeatVault(V3Mainnet.SEAT_VAULT).sponsorId() == id, "identity");
        require(pool.sponsorInfo(id).maxTerm == 1 && pool.sponsorInfo(id).hook == address(seat2), "lock");
    }
}
