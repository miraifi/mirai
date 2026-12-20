// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MiraiPushOracle} from "../src/oracles/MiraiPushOracle.sol";

contract MiraiPushOracleTest is Test {
    address internal constant TOKEN = address(0xA11CE);
    address internal owner = makeAddr("owner");
    address internal keeper = makeAddr("keeper");
    address internal stranger = makeAddr("stranger");
    MiraiPushOracle internal oracle;

    function setUp() public {
        vm.warp(1_800_000_000);
        oracle = new MiraiPushOracle(TOKEN, owner, keeper);
    }

    function _post(uint256 p, bool v) internal {
        vm.prank(keeper);
        oracle.post(p, v);
    }

    // ---- constructor -----------------------------------------------------------------------------

    function test_constructor() public view {
        assertEq(oracle.token(), TOKEN);
        assertEq(oracle.owner(), owner);
        assertEq(oracle.keeper(), keeper);
        assertEq(oracle.price(), 0);
        assertFalse(oracle.resetUsed());
    }

    function test_constructor_zeroAddress() public {
        vm.expectRevert(MiraiPushOracle.ZeroAddress.selector);
        new MiraiPushOracle(address(0), owner, keeper);
        vm.expectRevert(MiraiPushOracle.ZeroAddress.selector);
        new MiraiPushOracle(TOKEN, owner, address(0));
    }

    // ---- getPrice --------------------------------------------------------------------------------

    function test_getPrice_beforeFirstPost_reverts() public {
        vm.expectRevert(MiraiPushOracle.NoPrice.selector);
        oracle.getPrice(TOKEN);
    }

    function test_getPrice_otherToken_reverts() public {
        _post(30, false);
        vm.expectRevert(MiraiPushOracle.WrongToken.selector);
        oracle.getPrice(address(0xB0B));
        vm.expectRevert(MiraiPushOracle.WrongToken.selector);
        oracle.getPrice(address(0));
    }

    function test_getPrice_fields() public {
        vm.expectEmit(false, false, false, true, address(oracle));
        emit MiraiPushOracle.PricePosted(30, false, block.timestamp);
        _post(30, false);
        (uint256 p, uint256 at, bool v) = oracle.getPrice(TOKEN);
        assertEq(p, 30);
        assertEq(at, block.timestamp);
        assertFalse(v);

        // updatedAt does not move by itself: a consumer sees the age grow
        uint256 postedAt = block.timestamp;
        vm.warp(block.timestamp + 46 minutes);
        (, at,) = oracle.getPrice(TOKEN);
        assertEq(at, postedAt);
        assertEq(block.timestamp - at, 46 minutes);

        _post(28, true);
        (p, at, v) = oracle.getPrice(TOKEN);
        assertEq(p, 28);
        assertEq(at, block.timestamp);
        assertTrue(v);
    }

    // ---- post: access ----------------------------------------------------------------------------

    function test_post_onlyKeeper() public {
        vm.prank(stranger);
        vm.expectRevert(MiraiPushOracle.NotKeeper.selector);
        oracle.post(30, false);
        vm.prank(owner);
        vm.expectRevert(MiraiPushOracle.NotKeeper.selector);
        oracle.post(30, false);
    }

    function test_post_zero_reverts() public {
        vm.expectRevert(MiraiPushOracle.ZeroPrice.selector);
        _post(0, false);
        _post(30, false);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(MiraiPushOracle.ZeroPrice.selector);
        _post(0, false);
    }

    // ---- post: bounds ----------------------------------------------------------------------------

    function test_post_first_isUnbounded() public {
        _post(1_000_000e6, false);
        assertEq(oracle.price(), 1_000_000e6);
    }

    function test_post_upBound() public {
        _post(100, false);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(MiraiPushOracle.JumpTooLarge.selector);
        _post(151, false);
        _post(150, false); // exactly +50%
        assertEq(oracle.price(), 150);
    }

    function test_post_upBound_roundsAgainstKeeper() public {
        _post(31, false); // +50% = 46.5
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(MiraiPushOracle.JumpTooLarge.selector);
        _post(47, false);
        _post(46, false);
    }

    function test_post_tinyPrice_cannotStepUp() public {
        _post(1, false); // +50% of 1 is 1.5: 2 is refused
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(MiraiPushOracle.JumpTooLarge.selector);
        _post(2, false);
        _post(1, false);
    }

    function test_post_downAlwaysAllowed() public {
        _post(1_000_000, false);
        vm.warp(block.timestamp + 5 minutes);
        _post(1, true);
        assertEq(oracle.price(), 1);
    }

    function testFuzz_post_bound(uint256 last, uint256 next) public {
        last = bound(last, 1, 1e30);
        next = bound(next, 1, 1e31);
        _post(last, false);
        vm.warp(block.timestamp + 5 minutes);
        if (next * 10_000 > last * 15_000) {
            vm.expectRevert(MiraiPushOracle.JumpTooLarge.selector);
            _post(next, false);
            assertEq(oracle.price(), last);
        } else {
            _post(next, false);
            assertEq(oracle.price(), next);
        }
    }

    // ---- post: interval --------------------------------------------------------------------------

    function test_post_minInterval() public {
        _post(30, false);
        vm.expectRevert(MiraiPushOracle.TooSoon.selector);
        _post(30, false);
        vm.warp(block.timestamp + 5 minutes - 1);
        vm.expectRevert(MiraiPushOracle.TooSoon.selector);
        _post(29, false); // down moves wait too
        vm.warp(block.timestamp + 1);
        _post(29, false);
    }

    // ---- keeper ----------------------------------------------------------------------------------

    function test_setKeeper() public {
        address k2 = makeAddr("k2");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        oracle.setKeeper(k2);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        oracle.setKeeper(k2);
        vm.prank(owner);
        vm.expectRevert(MiraiPushOracle.ZeroAddress.selector);
        oracle.setKeeper(address(0));

        vm.expectEmit(true, false, false, false, address(oracle));
        emit MiraiPushOracle.KeeperSet(k2);
        vm.prank(owner);
        oracle.setKeeper(k2);

        vm.expectRevert(MiraiPushOracle.NotKeeper.selector);
        _post(30, false); // the old keeper is out
        vm.prank(k2);
        oracle.post(30, false);
    }

    // ---- reset -----------------------------------------------------------------------------------

    function test_reset_onceOnly_bypassesLimits() public {
        _post(10, false);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        oracle.reset(100);
        vm.prank(owner);
        vm.expectRevert(MiraiPushOracle.ZeroPrice.selector);
        oracle.reset(0);
        assertFalse(oracle.resetUsed()); // a refused reset does not spend it

        // same block as the post, 10x up: both limits are skipped
        vm.expectEmit(false, false, false, true, address(oracle));
        emit MiraiPushOracle.PriceReset(100, block.timestamp);
        vm.prank(owner);
        oracle.reset(100);
        (uint256 p, uint256 at, bool v) = oracle.getPrice(TOKEN);
        assertEq(p, 100);
        assertEq(at, block.timestamp);
        assertTrue(v); // flagged volatile until the next post
        assertTrue(oracle.resetUsed());

        vm.prank(owner);
        vm.expectRevert(MiraiPushOracle.ResetUsed.selector);
        oracle.reset(100);

        // the keeper's limits are measured from the reset
        vm.expectRevert(MiraiPushOracle.TooSoon.selector);
        _post(100, false);
        vm.warp(block.timestamp + 5 minutes);
        vm.expectRevert(MiraiPushOracle.JumpTooLarge.selector);
        _post(151, false);
        _post(150, false);
        (,, v) = oracle.getPrice(TOKEN);
        assertFalse(v);
    }

    function test_reset_beforeFirstPost() public {
        vm.prank(owner);
        oracle.reset(30);
        (uint256 p,,) = oracle.getPrice(TOKEN);
        assertEq(p, 30);
    }

    // ---- ownership -------------------------------------------------------------------------------

    function test_ownership_twoStep() public {
        address next = makeAddr("next");
        vm.prank(owner);
        oracle.transferOwnership(next);
        assertEq(oracle.owner(), owner);
        vm.prank(next);
        oracle.acceptOwnership();
        assertEq(oracle.owner(), next);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
        oracle.setKeeper(stranger);
    }
}
