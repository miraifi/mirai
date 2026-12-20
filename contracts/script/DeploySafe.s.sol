// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// A Safe 2-of-3 becomes the timelock's proposer and canceller, so no single key can queue an owner action.
//   1. Deploys a Safe 1.4.1 (L2) proxy from the canonical factory on Robinhood Chain: owners = the team deployer
//      key and two team wallets, threshold 2.
//   2. Schedules, through the timelock itself (48 hours), one batch that grants the Safe PROPOSER, CANCELLER and
//      EXECUTOR and revokes PROPOSER and CANCELLER from the deployer. The deployer stays an executor (it can only
//      run what the Safe queued, once ready) and stays MiraiGuard's guardian (pause only).
//   Until the batch runs, the deployer can still cancel it. After 48 hours anyone with EXECUTOR runs it.
//
// Dry run:   forge script script/DeploySafe.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
}

interface ISafeSetup {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

library SafeSwitch {
    address constant FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address constant SINGLETON_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant FALLBACK = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    address payable constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address constant DEPLOYER = 0xD266182ECa7BEB3F057620597f7CA629811C6CeB;
    address constant TEAM_WALLET_A = 0x801Efc5a9D6e2D7841855c8fe72631af5B78818f;
    address constant TEAM_WALLET_B = 0xCa79D86D6a616fdfF1F1308CBa482A0fAe08A5f7;
    uint256 constant SALT_NONCE = uint256(keccak256("MIRAI timelock proposer 2-of-3"));
    bytes32 constant BATCH_SALT = keccak256("MIRAI: Safe 2-of-3 becomes the timelock proposer");

    function owners() internal pure returns (address[] memory o) {
        o = new address[](3);
        o[0] = DEPLOYER;
        o[1] = TEAM_WALLET_A;
        o[2] = TEAM_WALLET_B;
    }

    function initializer() internal pure returns (bytes memory) {
        return abi.encodeCall(
            ISafeSetup.setup, (owners(), 2, address(0), "", FALLBACK, address(0), 0, payable(address(0)))
        );
    }

    function batch(address safe)
        internal
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory payloads)
    {
        TimelockController tl = TimelockController(TIMELOCK);
        targets = new address[](5);
        values = new uint256[](5);
        payloads = new bytes[](5);
        for (uint256 i; i < 5; ++i) targets[i] = TIMELOCK;
        payloads[0] = abi.encodeCall(tl.grantRole, (tl.PROPOSER_ROLE(), safe));
        payloads[1] = abi.encodeCall(tl.grantRole, (tl.CANCELLER_ROLE(), safe));
        payloads[2] = abi.encodeCall(tl.grantRole, (tl.EXECUTOR_ROLE(), safe));
        payloads[3] = abi.encodeCall(tl.revokeRole, (tl.PROPOSER_ROLE(), DEPLOYER));
        payloads[4] = abi.encodeCall(tl.revokeRole, (tl.CANCELLER_ROLE(), DEPLOYER));
    }
}

contract DeploySafe is Script {
    using stdJson for string;

    function run() external returns (address safe, bytes32 opId) {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(SafeSwitch.TIMELOCK);
        uint256 delay = tl.getMinDelay();

        vm.startBroadcast();
        safe = ISafeProxyFactory(SafeSwitch.FACTORY)
            .createProxyWithNonce(SafeSwitch.SINGLETON_L2, SafeSwitch.initializer(), SafeSwitch.SALT_NONCE);
        (address[] memory t, uint256[] memory v, bytes[] memory p) = SafeSwitch.batch(safe);
        tl.scheduleBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT, delay);
        vm.stopBroadcast();

        opId = tl.hashOperationBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT);
        require(ISafeSetup(safe).getThreshold() == 2 && ISafeSetup(safe).getOwners().length == 3, "safe");
        require(tl.isOperationPending(opId), "not scheduled");
        uint256 readyAt = tl.getTimestamp(opId);
        console2.log("Safe            ", safe);
        console2.log("batch id        ");
        console2.logBytes32(opId);
        console2.log("ready at (unix) ", readyAt);

        string memory o = "safe";
        o.serialize("threshold", uint256(2));
        o.serialize("owners", SafeSwitch.owners());
        o.serialize("batchId", opId);
        o.serialize("batchSalt", SafeSwitch.BATCH_SALT);
        o.serialize("readyAt", readyAt);
        string memory out = o.serialize("safe", safe);
        vm.writeJson(out, "deployments/safe-4663.json");
    }
}
