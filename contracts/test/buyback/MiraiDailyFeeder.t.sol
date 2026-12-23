// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {MiraiDailySplit} from "../../src/buyback/MiraiDailySplit.sol";
import {MiraiDailyFeeder} from "../../src/buyback/MiraiDailyFeeder.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {DsSplitter, DsPrice, DsRouter} from "./MiraiDailySplit.t.sol";

contract FdRefuses {
    receive() external payable {
        revert("no");
    }
}

contract MiraiDailyFeederTest is Test {
    MockERC20 token;
    DsSplitter splitter;
    DsPrice price;
    DsRouter router;
    MiraiDailySplit d;
    MiraiDailyFeeder f;
    address payable stock = payable(makeAddr("stock funder"));
    address payable gpu = payable(makeAddr("gpu wallet"));
    address payable team = payable(makeAddr("team"));
    address op = makeAddr("server key");
    address stranger = makeAddr("stranger");
    address constant BURN = 0x000000000000000000000000000000000000dEaD;
    uint256 constant DAY0 = 1_797_984_000; // a 00:00 UTC

    function setUp() public {
        vm.warp(DAY0 + 4 hours);
        token = new MockERC20("MIRAI", "MIRAI", 18);
        splitter = new DsSplitter();
        price = new DsPrice();
        router = new DsRouter(token);
        splitter.add(5 ether);
        d = new MiraiDailySplit(
            MiraiDailySplit.Config({
                token: address(token),
                router: address(router),
                splitter: address(splitter),
                priceRef: address(price),
                stockFunder: stock,
                gpuWallet: gpu,
                startTotal: 5 ether,
                poolFee: 0,
                tickSpacing: 200,
                poolHooks: address(0xBEEF)
            })
        );
        f = new MiraiDailyFeeder(address(d), team, op);
        vm.deal(team, 100 ether);
        vm.deal(stranger, 10 ether);
    }

    function _fund(uint256 a) internal {
        vm.prank(team);
        (bool ok,) = address(f).call{value: a}("");
        assertTrue(ok);
    }

    function _at(uint256 day, uint256 secs) internal {
        vm.warp(DAY0 + day * 1 days + secs);
    }

    function test_constructorRefusesZeroAddresses() public {
        vm.expectRevert(MiraiDailyFeeder.ZeroAddress.selector);
        new MiraiDailyFeeder(address(0), team, op);
        vm.expectRevert(MiraiDailyFeeder.ZeroAddress.selector);
        new MiraiDailyFeeder(address(d), payable(address(0)), op);
        vm.expectRevert(MiraiDailyFeeder.ZeroAddress.selector);
        new MiraiDailyFeeder(address(d), team, address(0));
    }

    function test_theDailySendSplitsWhatIsOwedAndBurns() public {
        _fund(1 ether);
        splitter.add(1 ether); // 0.3 ETH owed
        _at(0, 17 hours + 5 minutes);
        assertTrue(f.ready());
        vm.prank(op);
        uint256 burned = f.run(0);
        assertEq(burned, 97_000e18);
        assertEq(token.balanceOf(BURN), burned, "bought and burned");
        assertEq(stock.balance, 0.1 ether);
        assertEq(gpu.balance, 0.1 ether);
        assertEq(d.owed(), 0);
        assertEq(address(f).balance, 0.7 ether, "only what was owed left");
        assertEq(f.totalSent(), 0.3 ether);
        assertEq(f.totalBurned(), burned);
        assertEq(f.runs(), 1);
        assertEq(f.lastRunAt(), block.timestamp);
        assertFalse(f.ready(), "not twice a day");
    }

    function test_sendsOnlyWhatTheEthHereCovers() public {
        _fund(0.15 ether);
        splitter.add(1 ether); // 0.3 owed, 0.15 here
        _at(0, 17 hours);
        vm.prank(op);
        f.run(0);
        assertEq(address(f).balance, 0);
        assertEq(d.owed(), 0.15 ether, "the rest stays owed and public");
        assertEq(stock.balance, 0.05 ether);
    }

    function test_onlyInTheWindow() public {
        _fund(1 ether);
        splitter.add(1 ether);
        _at(0, 17 hours - 1);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.OutsideWindow.selector);
        f.run(0);
        _at(0, 18 hours);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.OutsideWindow.selector);
        f.run(0);
        _at(0, 18 hours - 1);
        vm.prank(op);
        f.run(0);
    }

    function test_atMostOnceIn20Hours() public {
        _fund(1 ether);
        splitter.add(1 ether);
        _at(0, 17 hours + 50 minutes);
        vm.prank(op);
        f.run(0);
        splitter.add(1 ether);
        _at(0, 17 hours + 55 minutes);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.TooSoon.selector);
        f.run(0);
        _at(1, 17 hours); // 23h10 later
        vm.prank(op);
        f.run(0);
        assertEq(f.runs(), 2);
        assertEq(d.owed(), 0);
    }

    function test_nothingToSend() public {
        _at(0, 17 hours);
        splitter.add(1 ether);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.NothingToSend.selector);
        f.run(0); // nothing put in
        _fund(1 ether);
        splitter.add(0); // still owed: run works
        vm.prank(op);
        f.run(0);
        _at(1, 17 hours);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.NothingToSend.selector);
        f.run(0); // nothing owed
    }

    function test_onlyOperatorOrTeamStartIt() public {
        _fund(1 ether);
        splitter.add(1 ether);
        _at(0, 17 hours);
        vm.prank(stranger);
        vm.expectRevert(MiraiDailyFeeder.NotAllowed.selector);
        f.run(0);
        vm.prank(team);
        f.run(0);
    }

    function test_theBuyFloorStillHolds() public {
        _fund(1 ether);
        splitter.add(1 ether);
        _at(0, 17 hours);
        router.set(8_000, true); // the pool pays 80% of the reference price, below the 90% floor
        vm.prank(op);
        vm.expectRevert();
        f.run(0);
        assertEq(address(f).balance, 1 ether, "nothing left");
        assertEq(f.runs(), 0);
    }

    function test_onlyTheTeamTakesItBack() public {
        _fund(1 ether);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.NotAllowed.selector);
        f.withdraw();
        vm.prank(stranger);
        vm.expectRevert(MiraiDailyFeeder.NotAllowed.selector);
        f.withdraw();
        uint256 b = team.balance;
        vm.prank(team);
        f.withdraw();
        assertEq(team.balance, b + 1 ether);
        assertEq(address(f).balance, 0);
        vm.prank(team);
        vm.expectRevert(MiraiDailyFeeder.NothingToSend.selector);
        f.withdraw();
    }

    function test_onlyTheTeamChangesTheOperator() public {
        address op2 = makeAddr("new key");
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.NotAllowed.selector);
        f.setOperator(op2);
        vm.prank(team);
        vm.expectRevert(MiraiDailyFeeder.ZeroAddress.selector);
        f.setOperator(address(0));
        vm.prank(team);
        f.setOperator(op2);
        assertEq(f.operator(), op2);
        _fund(1 ether);
        splitter.add(1 ether);
        _at(0, 17 hours);
        vm.prank(op);
        vm.expectRevert(MiraiDailyFeeder.NotAllowed.selector);
        f.run(0);
        vm.prank(op2);
        f.run(0);
    }

    function test_anyoneMayPutEthIn() public {
        vm.prank(stranger);
        (bool ok,) = address(f).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(f).balance, 1 ether);
    }

    /// The operator can never move ETH anywhere but the daily split, whatever it calls.
    function testFuzz_operatorCannotDrain(uint256 when, uint256 fee, uint256 put) public {
        put = bound(put, 0, 50 ether);
        fee = bound(fee, 0, 20 ether);
        when = bound(when, 0, 3 days);
        _fund(put);
        splitter.add(fee);
        _at(0, when);
        uint256 opBefore = op.balance;
        uint256 owedBefore = d.owed();
        vm.prank(op);
        try f.run(0) {} catch {}
        vm.prank(op);
        try f.withdraw() {} catch {}
        assertEq(op.balance, opBefore, "nothing to the operator");
        assertEq(put - address(f).balance, owedBefore - d.owed(), "every wei that left went to the daily split");
    }
}
