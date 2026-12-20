// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiGuard} from "../../src/gov/MiraiGuard.sol";

contract GuardTarget is Ownable2Step {
    bool public paused;
    uint256 public value;

    error Boom(uint256 code);

    constructor(address o) Ownable(o) {}

    function pause() external onlyOwner {
        paused = true;
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
    }

    function setValue(uint256 v) external onlyOwner {
        value = v;
    }

    function fail() external view onlyOwner {
        revert Boom(7);
    }
}

contract MiraiGuardTest is Test {
    uint256 constant DELAY = 48 hours;
    address admin = makeAddr("admin");
    address guardianKey = makeAddr("guardian");
    TimelockController tl;
    MiraiGuard guard;
    GuardTarget pool;
    GuardTarget desk;

    function setUp() public {
        address[] memory roles = new address[](1);
        roles[0] = admin;
        tl = new TimelockController(DELAY, roles, roles, address(0));
        pool = new GuardTarget(admin);
        desk = new GuardTarget(admin);
        guard = new MiraiGuard(address(tl), address(pool), address(desk), guardianKey);
        vm.startPrank(admin);
        pool.transferOwnership(address(guard));
        desk.transferOwnership(address(guard));
        vm.stopPrank();
        guard.accept(address(pool));
        guard.accept(address(desk));
    }

    function _run(address target, bytes memory data, bytes32 salt) internal {
        bytes memory call = abi.encodeCall(MiraiGuard.execute, (target, 0, data));
        vm.prank(admin);
        tl.schedule(address(guard), 0, call, bytes32(0), salt, DELAY);
        vm.warp(block.timestamp + DELAY);
        vm.prank(admin);
        tl.execute(address(guard), 0, call, bytes32(0), salt);
    }

    function test_constructorRejectsZero() public {
        vm.expectRevert(MiraiGuard.ZeroAddress.selector);
        new MiraiGuard(address(0), address(pool), address(desk), guardianKey);
        vm.expectRevert(MiraiGuard.ZeroAddress.selector);
        new MiraiGuard(address(tl), address(0), address(desk), guardianKey);
        vm.expectRevert(MiraiGuard.ZeroAddress.selector);
        new MiraiGuard(address(tl), address(pool), address(0), guardianKey);
    }

    function test_acceptOnlyFinishesAStartedHandover() public {
        assertEq(pool.owner(), address(guard));
        GuardTarget other = new GuardTarget(admin);
        vm.expectRevert(); // no pending transfer to the guard
        guard.accept(address(other));
        assertEq(other.owner(), admin);
    }

    function test_executeOnlyTimelock() public {
        vm.prank(admin);
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.execute(address(pool), 0, abi.encodeCall(GuardTarget.setValue, (1)));
        vm.prank(guardianKey);
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.execute(address(pool), 0, abi.encodeCall(GuardTarget.setValue, (1)));
        _run(address(pool), abi.encodeCall(GuardTarget.setValue, (42)), "v");
        assertEq(pool.value(), 42);
    }

    function test_executeBubblesTheRevert() public {
        bytes memory call = abi.encodeCall(MiraiGuard.execute, (address(pool), 0, abi.encodeCall(GuardTarget.fail, ())));
        vm.prank(admin);
        tl.schedule(address(guard), 0, call, bytes32(0), "f", DELAY);
        vm.warp(block.timestamp + DELAY);
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(GuardTarget.Boom.selector, 7));
        tl.execute(address(guard), 0, call, bytes32(0), "f");
    }

    function test_timelockWaitsTheDelay() public {
        bytes memory call = abi.encodeCall(MiraiGuard.execute, (address(pool), 0, abi.encodeCall(GuardTarget.setValue, (5))));
        vm.prank(admin);
        tl.schedule(address(guard), 0, call, bytes32(0), "d", DELAY);
        vm.warp(block.timestamp + DELAY - 1);
        vm.prank(admin);
        vm.expectRevert();
        tl.execute(address(guard), 0, call, bytes32(0), "d");
        vm.prank(admin);
        vm.expectRevert(); // shorter delay than the minimum is refused
        tl.schedule(address(guard), 0, call, bytes32(0), "e", DELAY - 1);
    }

    function test_guardianPausesOnly() public {
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MiraiGuard.NotGuardian.selector);
        guard.pausePool();
        vm.startPrank(guardianKey);
        guard.pausePool();
        guard.pauseCompute();
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.setGuardian(guardianKey);
        vm.stopPrank();
        assertTrue(pool.paused());
        assertTrue(desk.paused());
    }

    function test_timelockReplacesOrRemovesGuardian() public {
        bytes memory call = abi.encodeCall(MiraiGuard.setGuardian, (address(0)));
        vm.prank(admin);
        tl.schedule(address(guard), 0, call, bytes32(0), "g", DELAY);
        vm.warp(block.timestamp + DELAY);
        vm.prank(admin);
        tl.execute(address(guard), 0, call, bytes32(0), "g");
        assertEq(guard.guardian(), address(0));
        vm.prank(guardianKey);
        vm.expectRevert(MiraiGuard.NotGuardian.selector);
        guard.pausePool();
    }

    function test_timelockHasNoAdmin() public view {
        assertFalse(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), address(tl)));
        assertEq(tl.getMinDelay(), DELAY);
    }
}
