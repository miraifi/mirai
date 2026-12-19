// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

import {HourToken} from "../../src/compute/HourToken.sol";

contract HourTokenTest is Test {
    HourToken internal impl;
    HourToken internal token;
    address internal desk = makeAddr("desk");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function setUp() public {
        impl = new HourToken();
        token = HourToken(Clones.clone(address(impl)));
        vm.prank(desk);
        token.initialize("MIRAI H100 hours 2027-03-18", "cH100-270318");
    }

    function test_metadata() public view {
        assertEq(token.name(), "MIRAI H100 hours 2027-03-18");
        assertEq(token.symbol(), "cH100-270318");
        assertEq(token.decimals(), 18);
        assertEq(token.desk(), desk);
        assertEq(token.totalSupply(), 0);
    }

    function test_initialize_once() public {
        vm.expectRevert(HourToken.AlreadyInitialized.selector);
        token.initialize("x", "y");
    }

    function test_implementation_isLocked() public {
        assertEq(impl.desk(), address(impl));
        vm.expectRevert(HourToken.AlreadyInitialized.selector);
        impl.initialize("x", "y");
        vm.expectRevert(HourToken.NotDesk.selector);
        impl.mint(alice, 1);
    }

    function test_mintAndBurn_deskOnly() public {
        vm.expectRevert(HourToken.NotDesk.selector);
        token.mint(alice, 1e18);
        vm.expectRevert(HourToken.NotDesk.selector);
        token.burn(alice, 1e18);

        vm.startPrank(desk);
        vm.expectRevert(HourToken.ZeroAddress.selector);
        token.mint(address(0), 1);
        vm.expectEmit(true, true, true, true, address(token));
        emit Transfer(address(0), alice, 5e18);
        token.mint(alice, 5e18);
        assertEq(token.totalSupply(), 5e18);
        assertEq(token.balanceOf(alice), 5e18);

        vm.expectEmit(true, true, true, true, address(token));
        emit Transfer(alice, address(0), 2e18);
        token.burn(alice, 2e18); // no allowance needed
        assertEq(token.totalSupply(), 3e18);
        assertEq(token.balanceOf(alice), 3e18);

        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientBalance.selector, alice, 3e18, 3e18 + 1));
        token.burn(alice, 3e18 + 1);
        vm.stopPrank();
    }

    function test_transfer() public {
        vm.prank(desk);
        token.mint(alice, 5e18);
        vm.startPrank(alice);
        vm.expectEmit(true, true, true, true, address(token));
        emit Transfer(alice, bob, 2e18);
        assertTrue(token.transfer(bob, 2e18));
        assertEq(token.balanceOf(alice), 3e18);
        assertEq(token.balanceOf(bob), 2e18);
        vm.expectRevert(HourToken.ZeroAddress.selector);
        token.transfer(address(0), 1);
        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientBalance.selector, alice, 3e18, 4e18));
        token.transfer(bob, 4e18);
        vm.stopPrank();
    }

    function test_approveAndTransferFrom() public {
        vm.prank(desk);
        token.mint(alice, 5e18);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientAllowance.selector, bob, 0, 1e18));
        token.transferFrom(alice, bob, 1e18);

        vm.startPrank(alice);
        vm.expectRevert(HourToken.ZeroAddress.selector);
        token.approve(address(0), 1);
        vm.expectEmit(true, true, true, true, address(token));
        emit Approval(alice, bob, 2e18);
        assertTrue(token.approve(bob, 2e18));
        vm.stopPrank();

        vm.startPrank(bob);
        assertTrue(token.transferFrom(alice, bob, 1.5e18));
        assertEq(token.allowance(alice, bob), 0.5e18);
        vm.expectRevert(abi.encodeWithSelector(HourToken.InsufficientAllowance.selector, bob, 0.5e18, 1e18));
        token.transferFrom(alice, bob, 1e18);
        vm.stopPrank();
    }

    function test_infiniteAllowanceIsNotSpent() public {
        vm.prank(desk);
        token.mint(alice, 5e18);
        vm.prank(alice);
        token.approve(bob, type(uint256).max);
        vm.prank(bob);
        token.transferFrom(alice, bob, 1e18);
        assertEq(token.allowance(alice, bob), type(uint256).max);
    }

    function test_deskMovesWithoutAllowance() public {
        vm.prank(desk);
        token.mint(alice, 5e18);
        vm.prank(desk);
        assertTrue(token.transferFrom(alice, desk, 2e18));
        assertEq(token.balanceOf(desk), 2e18);
        assertEq(token.allowance(alice, desk), 0);
    }

    function testFuzz_supplyIsSumOfBalances(uint96 a, uint96 b, uint96 moved, uint96 burned) public {
        vm.startPrank(desk);
        token.mint(alice, a);
        token.mint(bob, b);
        vm.stopPrank();
        moved = uint96(bound(moved, 0, a));
        vm.prank(alice);
        token.transfer(bob, moved);
        burned = uint96(bound(burned, 0, uint256(b) + moved));
        vm.prank(desk);
        token.burn(bob, burned);
        assertEq(token.balanceOf(alice) + token.balanceOf(bob), token.totalSupply());
        assertEq(token.totalSupply(), uint256(a) + b - burned);
    }
}
