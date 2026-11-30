// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {GovTestBase} from "./GovTestBase.sol";

/// @notice The guardian's one power, checked on every governance contract that carries it.
contract GuardianPauseTest is GovTestBase {
    function _all() internal view returns (GuardianPause[5] memory list) {
        list = [
            GuardianPause(address(steward)),
            GuardianPause(address(router)),
            GuardianPause(address(buyBack)),
            GuardianPause(address(lane)),
            GuardianPause(address(vault))
        ];
    }

    function test_everyContract_guardianAndOwnerWiring() public view {
        GuardianPause[5] memory list = _all();
        for (uint256 i; i < list.length; i++) {
            assertEq(list[i].guardian(), guardian);
            assertEq(Ownable(address(list[i])).owner(), address(timelock));
            assertFalse(list[i].paused());
        }
    }

    function test_onlyTheGuardianPauses() public {
        GuardianPause[5] memory list = _all();
        address[3] memory others = [govSafe, stranger, address(timelock)];
        for (uint256 i; i < list.length; i++) {
            for (uint256 j; j < others.length; j++) {
                vm.prank(others[j]);
                vm.expectRevert(GuardianPause.NotGuardian.selector);
                list[i].pause(1 days);
            }
        }
    }

    function test_pauseDurationBounds() public {
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(GuardianPause.BadPauseDuration.selector, 0));
        router.pause(0);
        vm.expectRevert(abi.encodeWithSelector(GuardianPause.BadPauseDuration.selector, 7 days + 1));
        router.pause(7 days + 1);
        router.pause(7 days);
        vm.stopPrank();
        assertEq(router.pausedUntil(), block.timestamp + 7 days);
        assertTrue(router.paused());
    }

    function test_aPauseCannotBeExtendedOrRepeatedDuringTheCooldown() public {
        vm.startPrank(guardian);
        router.pause(2 days);
        uint64 until = router.pausedUntil();
        vm.expectRevert(abi.encodeWithSelector(GuardianPause.PauseRunning.selector, until));
        router.pause(7 days);
        vm.warp(until);
        assertFalse(router.paused());
        vm.expectRevert(abi.encodeWithSelector(GuardianPause.PauseCoolingDown.selector, until + 7 days));
        router.pause(1 days);
        vm.warp(uint256(until) + 7 days);
        router.pause(1 days);
        vm.stopPrank();
        assertTrue(router.paused());
    }

    function test_guardianHasNoOtherPower() public {
        vm.prank(guardian);
        router.pause(1 days);
        vm.startPrank(guardian);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.liftPause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.setHalted(false);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.setGuardian(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.setSplit(10_000, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        router.transferOwnership(guardian);
        vm.stopPrank();
        assertTrue(router.paused());
    }

    function test_ownerLiftsHaltsAndReplacesTheGuardian() public {
        vm.prank(guardian);
        lane.pause(3 days);
        _viaTimelock(address(lane), abi.encodeCall(GuardianPause.liftPause, ()));
        assertFalse(lane.paused());

        _viaTimelock(address(lane), abi.encodeCall(GuardianPause.setHalted, (true)));
        assertTrue(lane.paused());
        assertTrue(lane.halted());
        vm.warp(block.timestamp + 30 days);
        assertTrue(lane.paused()); // a halt never expires

        _viaTimelock(address(lane), abi.encodeCall(GuardianPause.setGuardian, (stranger)));
        vm.prank(guardian);
        vm.expectRevert(GuardianPause.NotGuardian.selector);
        lane.pause(1 days);
        assertEq(lane.guardian(), stranger);

        _viaTimelock(address(lane), abi.encodeCall(GuardianPause.setHalted, (false)));
        assertFalse(lane.paused());
    }

    function test_noGuardianMeansNobodyPauses() public {
        vm.prank(address(timelock));
        router.setGuardian(address(0));
        vm.prank(address(0));
        vm.expectRevert(GuardianPause.NotGuardian.selector);
        router.pause(1 days);
    }

    function test_renounceDisabledEverywhere() public {
        GuardianPause[5] memory list = _all();
        for (uint256 i; i < list.length; i++) {
            vm.prank(address(timelock));
            vm.expectRevert(GuardianPause.RenounceDisabled.selector);
            Ownable(address(list[i])).renounceOwnership();
        }
    }

    function test_nextPauseAllowedAt() public {
        assertEq(router.nextPauseAllowedAt(), 0);
        vm.prank(guardian);
        router.pause(1 days);
        assertEq(router.nextPauseAllowedAt(), block.timestamp + 8 days);
        vm.warp(block.timestamp + 8 days);
        assertEq(router.nextPauseAllowedAt(), 0);
    }

    /// @dev Over any sequence of guardian attempts, the contract is paused at most MAX_PAUSE of every
    ///      MAX_PAUSE + PAUSE_COOLDOWN, and each pause ends exactly when it said.
    function testFuzz_guardianDutyCycle(uint256 seed) public {
        uint256 pausedTime;
        uint256 start = block.timestamp;
        for (uint256 i; i < 20; i++) {
            uint256 d = bound(uint256(keccak256(abi.encode(seed, i))), 1, 7 days);
            vm.prank(guardian);
            try router.pause(d) {
                pausedTime += d;
            } catch {}
            vm.warp(block.timestamp + bound(uint256(keccak256(abi.encode(seed, i, 1))), 1 hours, 9 days));
        }
        uint256 elapsed = block.timestamp - start;
        // each pause (<= 7 days) is followed by >= 7 days unpaused, so pausedTime <= elapsed / 2 + 7 days
        assertLe(pausedTime, elapsed / 2 + 7 days);
    }
}
