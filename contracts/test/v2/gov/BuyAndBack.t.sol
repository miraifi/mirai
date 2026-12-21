// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {BuyAndBack} from "../../../src/v2/gov/BuyAndBack.sol";
import {GuardianPause} from "../../../src/v2/gov/GuardianPause.sol";
import {IMiraiSwapRouter, IBuyPrice} from "../../../src/v2/gov/interfaces/IGovDeps.sol";

import {GovTestBase} from "./GovTestBase.sol";
import {MockSwapRouter} from "./mocks/GovMocks.sol";

contract BuyAndBackTest is GovTestBase {
    function _fundBuyBack(uint256 amount) internal {
        _mint(address(buyBack), amount);
    }

    function test_buy_sendsTheTokensToTheSink() public {
        _fundBuyBack(700e6); // day budget = 100
        vm.expectEmit(true, false, false, true, address(buyBack));
        emit BuyAndBack.Bought(stranger, 100e6, 100_000e18, MIRAI_PRICE * 1e12);
        vm.prank(stranger);
        uint256 got = buyBack.buy(100e6, 0);
        assertEq(got, 100_000e18);
        assertEq(mirai.balanceOf(DEAD), 100_000e18);
        assertEq(mirai.balanceOf(address(buyBack)), 0);
        assertEq(usdg.balanceOf(address(buyBack)), 600e6);
        assertEq(usdg.allowance(address(buyBack), address(swapRouter)), 0);
        assertEq(buyBack.lastBuyAt(), block.timestamp);
        assertEq(buyBack.recipient(), DEAD);
    }

    function test_buy_gapBetweenBuys() public {
        _fundBuyBack(700e6);
        buyBack.buy(10e6, 0);
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.TooSoon.selector, block.timestamp + 1 hours));
        buyBack.buy(10e6, 0);
        vm.warp(block.timestamp + 1 hours);
        _freshPrice();
        buyBack.buy(10e6, 0);
    }

    function test_buy_chunkBounds() public {
        _fundBuyBack(7_000e6); // budget 1,000, chunkMax 100
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.ChunkOutOfRange.selector, 0.5e6, 100e6));
        buyBack.buy(0.5e6, 0);
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.ChunkOutOfRange.selector, 101e6, 100e6));
        buyBack.buy(101e6, 0);
    }

    function test_buy_dayBudgetAndArrivalsDuringTheDay() public {
        vm.warp((block.timestamp / 1 days + 1) * 1 days); // start of a UTC day
        _freshPrice();
        _fundBuyBack(140e6); // budget 20
        buyBack.buy(20e6, 0);
        vm.warp(block.timestamp + 1 hours);
        _freshPrice();
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.ChunkOutOfRange.selector, 1e6, 0));
        buyBack.buy(1e6, 0);
        // revenue arriving during the day raises today's budget
        _fundBuyBack(700e6); // (820 + 20) / 7 = 120, 100 left
        assertEq(buyBack.maxBuyNow(), 100e6);
        buyBack.buy(100e6, 0);
        // the next UTC day starts a fresh budget
        vm.warp(block.timestamp + 1 days);
        _freshPrice();
        assertEq(buyBack.maxBuyNow(), 100e6); // 720 / 7 = 102, capped by chunkMax
    }

    function test_buy_priceFloorFromTheOracle() public {
        _fundBuyBack(700e6);
        (uint256 price, uint256 floorOut) = buyBack.quoteFloor(100e6);
        assertEq(price, MIRAI_PRICE * 1e12);
        assertEq(floorOut, 98_500e18); // 100,000 less 1.5%
        // a venue paying 2% under the oracle is refused
        swapRouter.setRate(980e18);
        vm.expectRevert("router: minOut");
        buyBack.buy(100e6, 0);
        // and an adapter that ignores the floor is caught by BuyAndBack's own count
        swapRouter.setRate(1000e18);
        swapRouter.setMode(MockSwapRouter.Mode.ShortPay);
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.Slippage.selector, 50_000e18, 98_500e18));
        buyBack.buy(100e6, 0);
        swapRouter.setMode(MockSwapRouter.Mode.Normal);
        // the caller can ask for more than the floor
        vm.expectRevert("router: minOut");
        buyBack.buy(100e6, 100_001e18);
        buyBack.buy(100e6, 99_000e18);
    }

    /// @dev $0.0000133 a token, about where it trades: whole USDG base units would call that 13 and miss by 2%.
    function test_buy_floorIsExactFarUnderACent() public {
        BuyAndBack bb = new BuyAndBack(
            IERC20(address(usdg)),
            IERC20(address(mirai)),
            IMiraiSwapRouter(address(swapRouter)),
            IBuyPrice(address(new FixedBuyPrice(13.3e12))),
            address(0),
            address(this),
            guardian
        );
        (uint256 price, uint256 floorOut) = bb.quoteFloor(1e6);
        assertEq(price, 13.3e12);
        assertApproxEqRel(floorOut, uint256(1e24) * 10 / 133 * 9_850 / 10_000, 1e6);
    }

    function test_buy_unusablePrices() public {
        _fundBuyBack(700e6);
        oracle.setPrice(address(mirai), MIRAI_PRICE, block.timestamp, true);
        vm.expectRevert(BuyAndBack.PriceVolatile.selector);
        buyBack.buy(10e6, 0);
        oracle.setPrice(address(mirai), MIRAI_PRICE, block.timestamp - 1 hours - 1, false);
        vm.expectRevert(BuyAndBack.PriceUnusable.selector);
        buyBack.buy(10e6, 0);
        oracle.setPrice(address(mirai), 0, block.timestamp, false);
        vm.expectRevert(BuyAndBack.PriceUnusable.selector);
        buyBack.buy(10e6, 0);
        oracle.setBroken(true);
        vm.expectRevert(BuyAndBack.PriceUnusable.selector);
        buyBack.buy(10e6, 0);
    }

    function test_buy_adapterCannotTakeMoreThanApproved() public {
        _fundBuyBack(700e6);
        swapRouter.setMode(MockSwapRouter.Mode.PullExtra);
        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(swapRouter), 10e6, 10e6 + 1
            )
        );
        buyBack.buy(10e6, 0);
    }

    function test_buy_adapterCannotReenter() public {
        _fundBuyBack(700e6);
        swapRouter.setMode(MockSwapRouter.Mode.Reenter);
        swapRouter.setReenter(address(buyBack), abi.encodeCall(BuyAndBack.buy, (10e6, 0)));
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        buyBack.buy(10e6, 0);
    }

    function test_buy_stopsWhilePausedOrUnconfigured() public {
        _fundBuyBack(700e6);
        vm.prank(guardian);
        buyBack.pause(1 days);
        vm.expectRevert(GuardianPause.ContractPaused.selector);
        buyBack.buy(10e6, 0);

        BuyAndBack bb = new BuyAndBack(
            IERC20(address(usdg)),
            IERC20(address(0)),
            IMiraiSwapRouter(address(0)),
            IBuyPrice(address(0)),
            safe,
            address(this),
            guardian
        );
        vm.expectRevert(BuyAndBack.TokenNotSet.selector);
        bb.buy(10e6, 0);
        bb.setToken(IERC20(address(mirai)));
        vm.expectRevert(BuyAndBack.TokenAlreadySet.selector);
        bb.setToken(IERC20(address(usdg)));
        vm.expectRevert(BuyAndBack.NotConfigured.selector);
        bb.buy(10e6, 0);
        assertEq(bb.recipient(), safe);
    }

    function test_settings_boundsAndOwner() public {
        BuyAndBack.BuyParams memory bp = buyBack.buyParams();
        vm.prank(govSafe);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, govSafe));
        buyBack.setBuyParams(bp);
        bp.maxSlippageBps = 501;
        vm.prank(address(timelock));
        vm.expectRevert(BuyAndBack.InvalidParams.selector);
        buyBack.setBuyParams(bp);
        bp = buyBack.buyParams();
        bp.chunkMax = 5_001e6;
        vm.prank(address(timelock));
        vm.expectRevert(BuyAndBack.InvalidParams.selector);
        buyBack.setBuyParams(bp);
        bp = buyBack.buyParams();
        bp.gap = 9 minutes;
        vm.prank(address(timelock));
        vm.expectRevert(BuyAndBack.InvalidParams.selector);
        buyBack.setBuyParams(bp);
        bp = buyBack.buyParams();
        bp.chunkMax = 250e6;
        bp.maxSlippageBps = 100;
        _viaTimelock(address(buyBack), abi.encodeCall(BuyAndBack.setBuyParams, (bp)));
        assertEq(buyBack.buyParams().chunkMax, 250e6);
    }

    function test_rescue_neverUsdgOrMirai() public {
        vm.startPrank(address(timelock));
        vm.expectRevert(BuyAndBack.CannotRescue.selector);
        buyBack.rescue(IERC20(address(usdg)), safe, 1);
        vm.expectRevert(BuyAndBack.CannotRescue.selector);
        buyBack.rescue(IERC20(address(mirai)), safe, 1);
        vm.stopPrank();
        platform.mint(address(buyBack), 3e18);
        vm.prank(address(timelock));
        buyBack.rescue(IERC20(address(platform)), safe, 3e18);
        assertEq(platform.balanceOf(safe), 3e18);
    }

    /// @dev Every buy that goes through spends at most what was asked, inside the day's budget, and receives at least
    ///      the oracle floor.
    function testFuzz_buy_bounds(uint256 balance, uint256 amountIn, uint256 rate) public {
        balance = bound(balance, 0, 20_000e6);
        amountIn = bound(amountIn, 0, 6_000e6);
        rate = bound(rate, 900e18, 1_100e18);
        _fundBuyBack(balance);
        swapRouter.setRate(rate);
        (, uint256 floorOut) = buyBack.quoteFloor(amountIn);
        try buyBack.buy(amountIn, 0) returns (uint256 got) {
            assertGe(got, floorOut);
            assertLe(buyBack.daySpent(), buyBack.dayBudget());
            assertLe(amountIn, 100e6);
            assertEq(usdg.balanceOf(address(buyBack)), balance - amountIn);
        } catch {
            assertEq(usdg.balanceOf(address(buyBack)), balance);
        }
    }
}

contract FixedBuyPrice {
    uint256 internal immutable _p;

    constructor(uint256 p) {
        _p = p;
    }

    function getPrice(address) external view returns (uint256, uint256, bool) {
        return (_p, block.timestamp, false);
    }
}
