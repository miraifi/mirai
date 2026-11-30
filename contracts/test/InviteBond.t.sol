// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {InviteBond} from "../src/InviteBond.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";

contract InviteBondTest is MiraiTestBase {
    uint256 internal sponsorId;
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        sponsorId = _enroll(sponsorEoa, 500 * USD);
        agentId = _register(alice);
    }

    function test_postBond() public {
        _mint(alice, 5 * USD);
        vm.startPrank(alice);
        usdg.approve(address(bond), 5 * USD);
        vm.expectEmit(true, true, false, true, address(bond));
        emit InviteBond.BondPosted(agentId, alice, 5 * USD);
        bond.postBond(agentId);
        vm.stopPrank();
        assertTrue(bond.hasBond(agentId));
        InviteBond.Bond memory b = bond.bondOf(agentId);
        assertEq(b.poster, alice);
        assertEq(b.amount, 5 * USD);
        assertEq(b.postedAt, block.timestamp);
        assertEq(usdg.balanceOf(address(bond)), 5 * USD);
    }

    function test_postBond_reverts() public {
        vm.prank(bob);
        vm.expectRevert(InviteBond.NotAgentOwner.selector);
        bond.postBond(agentId);
        _postBond(alice, agentId);
        _mint(alice, 5 * USD);
        vm.startPrank(alice);
        usdg.approve(address(bond), 5 * USD);
        vm.expectRevert(InviteBond.BondExists.selector);
        bond.postBond(agentId);
        vm.stopPrank();

        // a defaulted agent cannot post
        uint256 a2 = _register(alice);
        _vouch(sponsorEoa, sponsorId, alicePk, a2, 50 * USD, 0);
        uint256 id = _borrow(alice, a2, 10 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);
        vm.prank(alice);
        vm.expectRevert(InviteBond.AgentDefaulted.selector);
        bond.postBond(a2);
    }

    function test_withdrawBond_rules() public {
        _postBond(alice, agentId);
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 50 * USD, 0);

        vm.prank(alice);
        vm.expectRevert(InviteBond.TooEarly.selector);
        bond.withdrawBond(agentId);

        vm.warp(block.timestamp + 4 days);
        vm.prank(alice);
        vm.expectRevert(InviteBond.LineActive.selector);
        bond.withdrawBond(agentId);

        uint256 id = _borrow(alice, agentId, 10 * USD, 7 days);
        vm.prank(alice);
        vm.expectRevert(InviteBond.LineActive.selector);
        bond.withdrawBond(agentId);
        _repay(alice, id);

        vm.prank(alice);
        pool.leave(agentId);
        vm.prank(bob);
        vm.expectRevert(InviteBond.NotPoster.selector);
        bond.withdrawBond(agentId);

        uint256 before = usdg.balanceOf(alice);
        vm.prank(alice);
        vm.expectEmit(true, true, false, true, address(bond));
        emit InviteBond.BondWithdrawn(agentId, alice, 5 * USD);
        bond.withdrawBond(agentId);
        assertEq(usdg.balanceOf(alice) - before, 5 * USD);
        assertFalse(bond.hasBond(agentId));

        vm.prank(alice);
        vm.expectRevert(InviteBond.NoBond.selector);
        bond.withdrawBond(agentId);
    }

    function test_withdrawBond_neverOpenedLine_after4Days() public {
        _postBond(alice, agentId);
        vm.warp(block.timestamp + 4 days);
        vm.prank(alice);
        bond.withdrawBond(agentId);
        assertEq(usdg.balanceOf(alice), 5 * USD);
    }

    function test_slash_afterDefault() public {
        _postBond(alice, agentId);
        vm.expectRevert(InviteBond.NotDefaulted.selector);
        bond.slash(agentId);

        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 50 * USD, 0);
        uint256 id = _borrow(alice, agentId, 10 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);

        // the owner can no longer take it back
        vm.prank(alice);
        vm.expectRevert(InviteBond.AgentDefaulted.selector);
        bond.withdrawBond(agentId);

        vm.prank(keeper);
        vm.expectEmit(true, true, false, true, address(bond));
        emit InviteBond.BondSlashed(agentId, safe, 5 * USD);
        bond.slash(agentId);
        assertEq(usdg.balanceOf(safe), 5 * USD);
        assertFalse(bond.hasBond(agentId));
        vm.expectRevert(InviteBond.NoBond.selector);
        bond.slash(agentId);
    }

    function test_admin() public {
        vm.startPrank(admin);
        vm.expectEmit(false, false, false, true, address(bond));
        emit InviteBond.BondParamsUpdated(10 * USD, 2 days);
        bond.setParams(10 * USD, 2 days);
        assertEq(bond.bondAmount(), 10 * USD);
        assertEq(bond.minHold(), 2 days);
        vm.expectRevert(InviteBond.InvalidParams.selector);
        bond.setParams(0, 1 days);
        vm.expectRevert(InviteBond.InvalidParams.selector);
        bond.setParams(1_001 * USD, 1 days);
        vm.expectRevert(InviteBond.InvalidParams.selector);
        bond.setParams(5 * USD, 91 days);
        bond.setSafe(carol);
        assertEq(bond.safe(), carol);
        vm.expectRevert(InviteBond.ZeroAddress.selector);
        bond.setSafe(address(0));
        vm.stopPrank();

        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        bond.setParams(1, 1);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        bond.setSafe(bob);
        vm.stopPrank();
    }

    function test_constructor_rejectsZero() public {
        IMiraiPool p = IMiraiPool(address(pool));
        IERC20 u = IERC20(address(usdg));
        IIdentityRegistry r = IIdentityRegistry(address(registry));
        vm.expectRevert(InviteBond.ZeroAddress.selector);
        new InviteBond(IMiraiPool(address(0)), u, r, safe, admin);
        vm.expectRevert(InviteBond.ZeroAddress.selector);
        new InviteBond(p, IERC20(address(0)), r, safe, admin);
        vm.expectRevert(InviteBond.ZeroAddress.selector);
        new InviteBond(p, u, IIdentityRegistry(address(0)), safe, admin);
        vm.expectRevert(InviteBond.ZeroAddress.selector);
        new InviteBond(p, u, r, address(0), admin);
    }
}
