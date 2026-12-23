// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {MiraiDailySplit} from "../../src/buyback/MiraiDailySplit.sol";
import {V4PoolKey} from "../../src/buyback/MiraiSeatFunder.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract DsSplitter {
    uint256 public totalSplit;

    function add(uint256 a) external {
        totalSplit += a;
    }
}

contract DsPrice {
    uint256 public s = 2 ** 96 * 1000; // a million tokens per ETH
    uint8 public source = 1;

    function set(uint256 s_, uint8 source_) external {
        s = s_;
        source = source_;
    }

    function referencePrice() external view returns (uint256, uint8) {
        return (s, source);
    }
}

/// @dev Reads the swap exactly as the live router does, and pays `rateBps` of a million tokens per ETH.
contract DsRouter {
    MockERC20 token;
    uint256 public rateBps = 9_700;
    bool public ignoreMin;
    V4PoolKey public key;

    constructor(MockERC20 t) {
        token = t;
    }

    function set(uint256 r, bool i) external {
        rateBps = r;
        ignoreMin = i;
    }

    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable {
        require(keccak256(commands) == keccak256(hex"10") && deadline == block.timestamp, "cmd");
        (bytes memory actions, bytes[] memory p) = abi.decode(inputs[0], (bytes, bytes[]));
        require(keccak256(actions) == keccak256(hex"060c0f"), "actions");
        (V4PoolKey memory k, bool zeroForOne, uint128 amountIn, uint128 minOut,,) =
            abi.decode(p[0], (V4PoolKey, bool, uint128, uint128, uint256, bytes));
        require(zeroForOne && amountIn == msg.value && k.currency0 == address(0), "swap");
        key = k;
        uint256 out = msg.value * 1e6 * rateBps / 10_000;
        require(ignoreMin || out >= minOut, "V4TooLittleReceived");
        token.mint(msg.sender, out);
    }
}

contract DsRefuses {
    receive() external payable {
        revert("no");
    }
}

contract DsReenter {
    MiraiDailySplit public d;

    function go(MiraiDailySplit d_) external payable {
        d = d_;
        d_.share{value: msg.value}(0);
    }

    receive() external payable {
        d.share{value: msg.value}(0);
    }
}

contract MiraiDailySplitTest is Test {
    MockERC20 token;
    DsSplitter splitter;
    DsPrice price;
    DsRouter router;
    MiraiDailySplit d;
    address payable stock = payable(makeAddr("stock funder"));
    address payable gpu = payable(makeAddr("gpu wallet"));
    address team = makeAddr("team");
    address constant BURN = 0x000000000000000000000000000000000000dEaD;

    function setUp() public {
        vm.warp(1_798_000_000);
        token = new MockERC20("MIRAI", "MIRAI", 18);
        splitter = new DsSplitter();
        price = new DsPrice();
        router = new DsRouter(token);
        splitter.add(5 ether); // split before the start: never counted
        d = new MiraiDailySplit(_cfg());
        vm.deal(team, 100 ether);
    }

    function _cfg() internal view returns (MiraiDailySplit.Config memory) {
        return MiraiDailySplit.Config({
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
        });
    }

    function test_nothingIsDueBeforeTheFirstSplit() public {
        assertEq(d.owed(), 0);
        vm.prank(team);
        vm.expectRevert(MiraiDailySplit.NothingOwed.selector);
        d.share{value: 1 ether}(0);
    }

    function test_aDayIsSharedInThreeEqualParts() public {
        splitter.add(1 ether);
        assertEq(d.owed(), 0.3 ether, "30% of the fee");
        vm.prank(team);
        vm.expectEmit(address(d));
        emit MiraiDailySplit.Shared(team, 0.3 ether, 0.1 ether, 0.1 ether, 0.1 ether, 97_000e18, 0);
        uint256 burned = d.share{value: 0.3 ether}(0);
        assertEq(stock.balance, 0.1 ether);
        assertEq(gpu.balance, 0.1 ether);
        assertEq(burned, 97_000e18);
        assertEq(token.balanceOf(BURN), burned, "all of it is burned");
        assertEq(token.balanceOf(address(d)), 0);
        assertEq(address(d).balance, 0);
        assertEq(d.owed(), 0);
        assertEq(d.runs(), 1);
        assertEq(d.lastRunAt(), block.timestamp);
        (address c0, address c1, uint24 fee, int24 spacing, address hooks) = router.key();
        assertEq(c0, address(0));
        assertEq(c1, address(token));
        assertEq(fee, 0);
        assertEq(spacing, 200);
        assertEq(hooks, address(0xBEEF));
    }

    function test_aMissedDayStaysOwed() public {
        splitter.add(1 ether);
        vm.warp(block.timestamp + 3 days);
        splitter.add(2 ether);
        assertEq(d.owed(), 0.9 ether);
        vm.prank(team);
        d.share{value: 0.4 ether}(0);
        assertEq(d.owed(), 0.5 ether);
        assertEq(d.totalPaid(), 0.4 ether);
    }

    function test_whatIsSentAboveTheDebtComesBack() public {
        splitter.add(1 ether);
        vm.prank(team);
        d.share{value: 1 ether}(0);
        assertEq(team.balance, 99.7 ether);
        assertEq(d.totalPaid(), 0.3 ether);
        assertEq(address(d).balance, 0);
    }

    function test_aStrangersSmallPaymentCannotBlockTheTeam() public {
        splitter.add(1 ether);
        address s = makeAddr("stranger");
        vm.deal(s, 1 ether);
        vm.prank(s);
        d.share{value: 3000}(0);
        vm.prank(team);
        d.share{value: 0.3 ether}(0);
        assertEq(d.owed(), 0);
        assertEq(team.balance, 99.7 ether + 3000);
    }

    function test_aBadPriceStopsEverything() public {
        splitter.add(1 ether);
        router.set(8_999, false);
        vm.prank(team);
        vm.expectRevert("V4TooLittleReceived");
        d.share{value: 0.3 ether}(0);
        router.set(8_999, true); // even a router that ignores the floor
        vm.prank(team);
        vm.expectRevert(abi.encodeWithSelector(MiraiDailySplit.Slippage.selector, 89_990e18, 90_000e18));
        d.share{value: 0.3 ether}(0);
        assertEq(stock.balance + gpu.balance, 0);
        assertEq(d.owed(), 0.3 ether);
        assertEq(d.totalPaid(), 0);
    }

    function test_theCallersOwnFloorHoldsToo() public {
        splitter.add(1 ether);
        vm.prank(team);
        vm.expectRevert("V4TooLittleReceived");
        d.share{value: 0.3 ether}(97_001e18);
        vm.prank(team);
        d.share{value: 0.3 ether}(97_000e18);
    }

    function test_noReferencePriceNoBuy() public {
        splitter.add(1 ether);
        price.set(2 ** 96, 0);
        vm.prank(team);
        vm.expectRevert(MiraiDailySplit.NoReference.selector);
        d.share{value: 0.3 ether}(1);
        price.set(0, 1);
        vm.prank(team);
        vm.expectRevert(MiraiDailySplit.NoReference.selector);
        d.share{value: 0.3 ether}(1);
    }

    function test_aReceiverThatRefusesUndoesTheDay() public {
        MiraiDailySplit.Config memory c = _cfg();
        c.gpuWallet = payable(address(new DsRefuses()));
        MiraiDailySplit bad = new MiraiDailySplit(c);
        splitter.add(1 ether);
        vm.prank(team);
        vm.expectRevert(abi.encodeWithSelector(MiraiDailySplit.SendFailed.selector, c.gpuWallet));
        bad.share{value: 0.3 ether}(0);
        assertEq(token.balanceOf(BURN), 0);
        assertEq(stock.balance, 0);
    }

    function test_cannotReenter() public {
        splitter.add(1 ether);
        DsReenter r = new DsReenter();
        vm.deal(address(r), 1 ether);
        vm.expectRevert(abi.encodeWithSelector(MiraiDailySplit.SendFailed.selector, address(r)));
        r.go{value: 0.5 ether}(d);
    }

    function test_dustIsRefused() public {
        splitter.add(1 ether);
        vm.expectRevert(MiraiDailySplit.TooSmall.selector);
        d.share{value: 2}(0);
        vm.expectRevert(MiraiDailySplit.TooSmall.selector);
        d.share(0);
    }

    function test_itTakesNoLooseEth() public {
        vm.prank(team);
        (bool ok,) = address(d).call{value: 1 ether}("");
        assertFalse(ok);
    }

    function test_badSettingsAreRefused() public {
        MiraiDailySplit.Config memory c = _cfg();
        c.startTotal = 5 ether + 1;
        vm.expectRevert(MiraiDailySplit.BadStart.selector);
        new MiraiDailySplit(c);
        c = _cfg();
        c.gpuWallet = payable(address(0));
        vm.expectRevert(MiraiDailySplit.ZeroAddress.selector);
        new MiraiDailySplit(c);
    }

    function testFuzz_theBooksAlwaysAddUp(uint96[6] calldata fees, uint96[6] calldata pays) public {
        uint256 due;
        for (uint256 i; i < 6; i++) {
            splitter.add(fees[i]);
            due += fees[i];
            uint256 o = d.owed();
            uint256 v = uint256(pays[i]) + 1e6;
            vm.deal(team, v);
            vm.prank(team);
            if (o < 3) {
                vm.expectRevert();
                d.share{value: v}(0);
                continue;
            }
            d.share{value: v}(0);
            uint256 paid = v < o ? v : o;
            assertEq(team.balance, v - paid);
            assertEq(d.owed(), o - paid);
        }
        assertEq(d.totalPaid() + d.owed(), due * 3_000 / 10_000);
        assertEq(d.totalToStock() + d.totalToGpu() + d.totalEthBurned(), d.totalPaid());
        assertEq(d.totalToStock(), stock.balance);
        assertEq(d.totalToGpu(), gpu.balance);
        assertEq(address(router).balance, d.totalEthBurned());
        assertLe(d.totalEthBurned() - d.totalToStock(), 2 * d.runs());
        assertEq(d.totalTokensBurned(), token.balanceOf(BURN));
        assertEq(address(d).balance, 0);
    }
}
