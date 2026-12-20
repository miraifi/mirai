// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent):
//   FORK=1 forge test --evm-version cancun --match-path test/fork/SafeSwitchFork.t.sol --fork-url https://robinhood.drpc.org --fork-block-number 142918203 -vv

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiGuard} from "../../src/gov/MiraiGuard.sol";
import {SafeSwitch, ISafeProxyFactory, ISafeSetup} from "../../script/DeploySafe.s.sol";

interface ISafeExec {
    function nonce() external view returns (uint256);
    function approveHash(bytes32 hashToApprove) external;
    function getTransactionHash(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address refundReceiver,
        uint256 _nonce
    ) external view returns (bytes32);
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes memory signatures
    ) external payable returns (bool success);
}

contract SafeSwitchForkTest is Test {
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);

    TimelockController tl;
    address safe;
    bytes32 opId;

    function setUp() public {
        if (!vm.envOr("FORK", false)) return;
        tl = TimelockController(SafeSwitch.TIMELOCK);
        vm.startPrank(SafeSwitch.DEPLOYER);
        safe = ISafeProxyFactory(SafeSwitch.FACTORY)
            .createProxyWithNonce(SafeSwitch.SINGLETON_L2, SafeSwitch.initializer(), SafeSwitch.SALT_NONCE);
        (address[] memory t, uint256[] memory v, bytes[] memory p) = SafeSwitch.batch(safe);
        tl.scheduleBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT, tl.getMinDelay());
        opId = tl.hashOperationBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT);
        vm.stopPrank();
    }

    function _runSwitch() internal {
        (address[] memory t, uint256[] memory v, bytes[] memory p) = SafeSwitch.batch(safe);
        uint256 delay = tl.getMinDelay();
        vm.warp(block.timestamp + delay);
        vm.prank(SafeSwitch.DEPLOYER);
        tl.executeBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT);
    }

    function test_fork_safe_is_2_of_3() public {
        if (!vm.envOr("FORK", false)) return;
        address[] memory o = ISafeSetup(safe).getOwners();
        assertEq(ISafeSetup(safe).getThreshold(), 2);
        assertEq(o.length, 3);
        assertEq(o[0], SafeSwitch.DEPLOYER);
        assertEq(o[1], SafeSwitch.TEAM_WALLET_A);
        assertEq(o[2], SafeSwitch.TEAM_WALLET_B);
    }

    function test_fork_switch_waits_48h_and_can_be_cancelled_before() public {
        if (!vm.envOr("FORK", false)) return;
        (address[] memory t, uint256[] memory v, bytes[] memory p) = SafeSwitch.batch(safe);
        uint256 delay = tl.getMinDelay();
        vm.warp(block.timestamp + delay - 1);
        vm.prank(SafeSwitch.DEPLOYER);
        vm.expectRevert();
        tl.executeBatch(t, v, p, bytes32(0), SafeSwitch.BATCH_SALT);
        vm.prank(SafeSwitch.DEPLOYER);
        tl.cancel(opId);
        assertFalse(tl.isOperation(opId));
    }

    function test_fork_after_switch_only_safe_queues_and_deployer_still_executes_and_pauses() public {
        if (!vm.envOr("FORK", false)) return;
        _runSwitch();
        assertTrue(tl.hasRole(tl.PROPOSER_ROLE(), safe));
        assertTrue(tl.hasRole(tl.CANCELLER_ROLE(), safe));
        assertTrue(tl.hasRole(tl.EXECUTOR_ROLE(), safe));
        assertFalse(tl.hasRole(tl.PROPOSER_ROLE(), SafeSwitch.DEPLOYER));
        assertFalse(tl.hasRole(tl.CANCELLER_ROLE(), SafeSwitch.DEPLOYER));
        assertTrue(tl.hasRole(tl.EXECUTOR_ROLE(), SafeSwitch.DEPLOYER));

        // one key alone can no longer queue an owner action
        bytes memory call = abi.encodeCall(MiraiGuard.setGuardian, (SafeSwitch.DEPLOYER));
        uint256 delay = tl.getMinDelay();
        vm.prank(SafeSwitch.DEPLOYER);
        vm.expectRevert();
        tl.schedule(GUARD, 0, call, bytes32(0), bytes32("x"), delay);

        // two of three Safe owners queue it: the deployer approves the hash, the owner wallet executes
        bytes memory data = abi.encodeCall(tl.schedule, (GUARD, 0, call, bytes32(0), bytes32("x"), delay));
        ISafeExec s = ISafeExec(safe);
        bytes32 h = s.getTransactionHash(address(tl), 0, data, 0, 0, 0, 0, address(0), address(0), s.nonce());
        vm.prank(SafeSwitch.DEPLOYER);
        s.approveHash(h);
        // pre-validated signatures (v = 1), sorted by owner address: 0x801E… then 0xD266…
        bytes memory sigs = abi.encodePacked(
            bytes32(uint256(uint160(SafeSwitch.TEAM_WALLET_A))), bytes32(0), uint8(1),
            bytes32(uint256(uint160(SafeSwitch.DEPLOYER))), bytes32(0), uint8(1)
        );
        vm.prank(SafeSwitch.TEAM_WALLET_A);
        assertTrue(s.execTransaction(address(tl), 0, data, 0, 0, 0, 0, address(0), payable(address(0)), sigs));
        bytes32 id = tl.hashOperation(GUARD, 0, call, bytes32(0), bytes32("x"));
        assertTrue(tl.isOperationPending(id));

        // 48 hours later the deployer (still an executor) runs it
        vm.warp(block.timestamp + delay);
        vm.prank(SafeSwitch.DEPLOYER);
        tl.execute(GUARD, 0, call, bytes32(0), bytes32("x"));
        assertTrue(tl.isOperationDone(id));

        // the guardian can still pause at once
        vm.prank(SafeSwitch.DEPLOYER);
        MiraiGuard(GUARD).pausePool();
    }
}
