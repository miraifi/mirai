// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent), with the real $MIRAI pool, price feed and treasury:
//   FORK=1 forge test --evm-version cancun --match-path test/fork/FeeEngineFork.t.sol --fork-url https://robinhood.drpc.org -vv

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {DeployFeeEngine, FeeMainnet} from "../../script/DeployFeeEngine.s.sol";
import {BuyAndBack} from "../../src/v2/gov/BuyAndBack.sol";
import {RevenueRouter} from "../../src/v2/gov/RevenueRouter.sol";
import {MiraiBuyPrice, IPoolReference} from "../../src/revenue/MiraiBuyPrice.sol";
import {MiraiBuyRouter} from "../../src/revenue/MiraiBuyRouter.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";
import {MiraiGuard} from "../../src/gov/MiraiGuard.sol";
import {MiraiPool} from "../../src/MiraiPool.sol";
import {SeatMarket} from "../../src/v3/SeatMarket.sol";

interface ITreasuryView {
    function sponsorId() external view returns (uint256);
}

contract FeeEngineForkTest is Test {
    MiraiPool constant POOL = MiraiPool(FeeMainnet.POOL);
    IERC20 constant USDG = IERC20(FeeMainnet.USDG);
    IERC20 constant TOKEN = IERC20(FeeMainnet.TOKEN);
    TimelockController constant TIMELOCK = TimelockController(payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD));
    /// @dev live, and a second opinion on the price: it reads the ETH/USDG pool instead of Chainlink
    SeatMarket constant MARKET = SeatMarket(0x7b13115Fb4591cbFA10F56f871D3746d14375cf4);

    DeployFeeEngine script;
    DeployFeeEngine.Out o;
    address guardian;
    address stranger = makeAddr("a stranger with nothing");

    modifier onlyFork() {
        if (!vm.envOr("FORK", false)) return;
        script = new DeployFeeEngine();
        guardian = MiraiGuard(FeeMainnet.GUARD).guardian();
        o = script.deploy(address(script), guardian);
        script.check(o, guardian);
        _;
    }

    /// @dev Ask for what the pool can give now: a quiet mean equal to the pool's current price.
    function _calm() internal {
        (uint256 s,) = _spot();
        vm.mockCall(FeeMainnet.POOL_PRICE, abi.encodeCall(IPoolReference.referencePrice, ()), abi.encode(s, uint8(2)));
    }

    function _spot() internal view returns (uint256 s, bool ok) {
        (bool done, bytes memory r) = FeeMainnet.POOL_PRICE.staticcall(abi.encodeWithSignature("spotSqrtPriceX96()"));
        return (abi.decode(r, (uint256)), done);
    }

    function test_fork_priceAgreesWithTheLiveMarket() public onlyFork {
        _calm();
        (uint256 p, uint256 at, bool wait) = o.price.getPrice(FeeMainnet.TOKEN);
        assertEq(at, block.timestamp);
        assertFalse(wait);
        // same scale as SeatMarket; the two ETH prices behind them are a little apart
        assertApproxEqRel(p, MARKET.spotPrice(), 0.02e18);
        console2.log("price x1e12", p, MARKET.spotPrice());
    }

    function test_fork_revenueIsSplitAndBuysAndBurns() public onlyFork {
        _calm();
        uint256 burned = TOKEN.balanceOf(FeeMainnet.BURN);
        uint256 reserve = POOL.reserve();
        uint256 root = ITreasuryView(FeeMainnet.TREASURY).sponsorId();
        uint256 staked = POOL.sponsorInfo(root).backing;

        deal(FeeMainnet.USDG, address(this), 10e6);
        USDG.transfer(address(o.router), 10e6);
        vm.prank(stranger); // anyone may do both steps
        (uint256 t, uint256 b, uint256 r) = o.router.distribute();
        assertEq(t, 5e6);
        assertEq(b, 3e6);
        assertEq(r, 2e6);
        assertEq(POOL.reserve(), reserve + 2e6);
        assertApproxEqAbs(POOL.sponsorInfo(root).backing, staked + 5e6, 2, "the treasury leg is staked at once");
        assertEq(USDG.balanceOf(address(o.buyer)), 3e6);
        assertEq(USDG.balanceOf(address(o.router)), 0);

        assertEq(o.buyer.maxBuyNow(), 1e6);
        vm.prank(stranger);
        uint256 got = o.buyer.buy(1e6, 0);
        assertGt(got, 0);
        assertEq(TOKEN.balanceOf(FeeMainnet.BURN), burned + got, "every token bought is burned");
        assertEq(TOKEN.balanceOf(address(o.buyer)) + TOKEN.balanceOf(address(o.swap)), 0);
        assertEq(USDG.balanceOf(address(o.buyer)), 2e6);
        assertEq(USDG.balanceOf(address(o.swap)), 0);
        (uint256 p,) = o.buyer.quoteFloor(1e6);
        uint256 atPrice = uint256(1e6) * 1e30 / p;
        console2.log("got, bps of the oracle amount:", got * 10_000 / atPrice);

        // one buy an hour, and the day's budget is spent
        vm.expectRevert(abi.encodeWithSelector(BuyAndBack.TooSoon.selector, block.timestamp + 1 hours));
        o.buyer.buy(1e6, 0);
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        assertEq(o.buyer.maxBuyNow(), 1e6);
        o.buyer.buy(1e6, 0);
        assertEq(o.buyer.totalSpent(), 2e6);
    }

    function test_fork_theLargestBuyStillFits() public onlyFork {
        _calm();
        deal(FeeMainnet.USDG, address(o.buyer), 175e6);
        assertEq(o.buyer.maxBuyNow(), 25e6);
        uint256 got = o.buyer.buy(25e6, 0);
        (uint256 p,) = o.buyer.quoteFloor(25e6);
        console2.log("25 USDG, bps of the oracle amount:", got * 10_000 / (uint256(25e6) * 1e30 / p));
    }

    function test_fork_noBuyIntoAPumpedPool() public onlyFork {
        _calm();
        deal(FeeMainnet.USDG, address(o.buyer), 7e6);
        // somebody buys 200 USDG of the token first, to sell it to the engine at a higher price
        deal(FeeMainnet.USDG, stranger, 200e6);
        vm.startPrank(stranger);
        USDG.approve(address(o.swap), 200e6);
        o.swap.swapExactIn(FeeMainnet.USDG, FeeMainnet.TOKEN, 200e6, 1, stranger);
        vm.stopPrank();
        vm.expectRevert();
        o.buyer.buy(1e6, 0);
        assertEq(USDG.balanceOf(address(o.buyer)), 7e6, "nothing spent");
    }

    function test_fork_noPriceNoBuy() public onlyFork {
        deal(FeeMainnet.USDG, address(o.buyer), 7e6);
        // the ETH feed has gone quiet
        vm.mockCall(
            FeeMainnet.ETH_USD,
            abi.encodeCall(IAggregatorV3.latestRoundData, ()),
            abi.encode(uint80(1), int256(1500e8), block.timestamp, block.timestamp - 27 hours, uint80(1))
        );
        vm.expectRevert(BuyAndBack.PriceUnusable.selector);
        o.buyer.buy(1e6, 0);
        vm.clearMockedCalls();
        // the token's pool gives no reference
        vm.mockCall(FeeMainnet.POOL_PRICE, abi.encodeCall(IPoolReference.referencePrice, ()), abi.encode(uint256(0), uint8(0)));
        vm.expectRevert(BuyAndBack.PriceUnusable.selector);
        o.buyer.buy(1e6, 0);
        vm.expectRevert(abi.encodeWithSelector(MiraiBuyPrice.UnknownToken.selector, FeeMainnet.USDG));
        o.price.getPrice(FeeMainnet.USDG);
    }

    function test_fork_onlyTheTimelockChangesAnything() public onlyFork {
        BuyAndBack.BuyParams memory bp = FeeMainnet.buyParams();
        vm.expectRevert();
        o.buyer.setBuyParams(bp);
        vm.expectRevert();
        o.router.setSplit(2_000, 8_000, 0);
        bp.chunkMax = 10e6;
        vm.startPrank(address(TIMELOCK));
        MiraiGuard(FeeMainnet.GUARD).execute(address(o.buyer), 0, abi.encodeCall(BuyAndBack.setBuyParams, (bp)));
        // the USDG in both contracts can never be taken out, not even by the owner
        vm.expectRevert(BuyAndBack.CannotRescue.selector);
        MiraiGuard(FeeMainnet.GUARD)
            .execute(address(o.buyer), 0, abi.encodeCall(BuyAndBack.rescue, (USDG, stranger, 1)));
        vm.expectRevert(RevenueRouter.CannotRescueUsdg.selector);
        MiraiGuard(FeeMainnet.GUARD)
            .execute(address(o.router), 0, abi.encodeCall(RevenueRouter.rescue, (USDG, stranger, 1)));
        vm.stopPrank();
        assertEq(o.buyer.buyParams().chunkMax, 10e6);
    }

    /// @dev The way real revenue gets in: pool reserve above its 25 USDG floor, withdrawn by the timelock.
    function test_fork_poolReserveReachesTheRouter() public onlyFork {
        deal(FeeMainnet.USDG, address(this), 40e6);
        USDG.approve(address(POOL), 40e6);
        POOL.fundReserve(40e6);
        uint256 reserve = POOL.reserve();
        vm.startPrank(address(TIMELOCK));
        vm.expectRevert(); // not below the floor
        MiraiGuard(FeeMainnet.GUARD)
            .execute(address(POOL), 0, abi.encodeCall(MiraiPool.withdrawReserve, (address(o.router), reserve - 24e6)));
        MiraiGuard(FeeMainnet.GUARD)
            .execute(address(POOL), 0, abi.encodeCall(MiraiPool.withdrawReserve, (address(o.router), 15e6)));
        vm.stopPrank();
        assertEq(o.router.unsplit(), 15e6);
        (, uint256 b,) = o.router.distribute();
        assertEq(b, 4.5e6);
    }

    function test_fork_swapPathRefusesBadCalls() public onlyFork {
        vm.expectRevert(MiraiBuyRouter.WrongPair.selector);
        o.swap.swapExactIn(FeeMainnet.TOKEN, FeeMainnet.USDG, 1e18, 1, stranger);
        vm.expectRevert(MiraiBuyRouter.BadAmount.selector);
        o.swap.swapExactIn(FeeMainnet.USDG, FeeMainnet.TOKEN, 1e6, 0, stranger);
        vm.expectRevert(MiraiBuyRouter.ZeroAddress.selector);
        o.swap.swapExactIn(FeeMainnet.USDG, FeeMainnet.TOKEN, 1e6, 1, address(0));
    }
}
