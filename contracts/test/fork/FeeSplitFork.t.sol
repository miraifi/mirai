// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent):
//   FORK=1 forge test --evm-version cancun --match-path test/fork/FeeSplitFork.t.sol --fork-url https://robinhood.drpc.org --fork-block-number 142857220 -vv

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPoolPrice} from "../../src/buyback/MiraiPoolPrice.sol";
import {MiraiSeatFunder, V4PoolKey, IUniversalRouter} from "../../src/buyback/MiraiSeatFunder.sol";
import {MiraiFeeSplitter, IPoolHook, IFeeEscrow, ILaunchFactory} from "../../src/buyback/MiraiFeeSplitter.sol";

interface IHookOps {
    function feeSweepOperator() external view returns (address);
    function sweepPoolFees(bytes32 poolId, uint256 minBuybackTokensOut) external;
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

contract FeeSplitForkTest is Test {
    address constant TOKEN = 0xaFe7689888198383ede618603B4a828eE7283E89;
    address constant FACTORY = 0x134216dE473810945cD63d6c874e7a5c42E64ced;
    address constant ESCROW = 0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C;
    address constant HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address constant ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant SEAT_VAULT = 0xBC27dE7eBff0D912049c98725a7d5169b1d2080e;
    address constant MIRAI_POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address constant DEV = 0xCa79D86D6a616fdfF1F1308CBa482A0fAe08A5f7;
    address constant OWNER = 0xD266182ECa7BEB3F057620597f7CA629811C6CeB;
    address constant KEEPER = 0x4A564F1C18cF7127cc182A08303D62E82FB5510E;
    bytes32 constant POOL_ID = 0x6f68996786d55b218b2816dddffcaec4af82cf7be4867637ce17f2f501d0f630;

    MiraiPoolPrice px;
    MiraiSeatFunder sf;
    MiraiFeeSplitter sp;
    bool on;

    receive() external payable {}

    function setUp() public {
        on = vm.envOr("FORK", false);
        if (!on) return;
        px = new MiraiPoolPrice(HOOK, PM, POOL_ID, 1800);
        sf = new MiraiSeatFunder(
            MiraiSeatFunder.Config({
                usdg: USDG,
                seatVault: SEAT_VAULT,
                router: ROUTER,
                poolFee: 100,
                tickSpacing: 1,
                poolHooks: address(0),
                maxChunk: 0.02 ether,
                minInterval: 10 minutes
            }),
            OWNER,
            KEEPER
        );
        sp = new MiraiFeeSplitter(
            MiraiFeeSplitter.Config({
                token: TOKEN,
                factory: FACTORY,
                escrow: ESCROW,
                hook: HOOK,
                poolId: POOL_ID,
                staking: address(sf),
                team: DEV,
                priceRef: address(px),
                milestoneEth: 20.58 ether,
                baseBps: 1000,
                boostedBps: 2000
            }),
            OWNER
        );
    }

    function _swap(bool buy, uint256 amountIn) internal {
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(V4PoolKey(address(0), TOKEN, 0, 200, HOOK), buy, uint128(amountIn), uint128(0), uint256(0), bytes(""));
        if (buy) {
            params[1] = abi.encode(address(0), amountIn);
            params[2] = abi.encode(TOKEN, uint256(0));
        } else {
            params[1] = abi.encode(TOKEN, amountIn);
            params[2] = abi.encode(address(0), uint256(0));
        }
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(hex"060c0f", params);
        IUniversalRouter(ROUTER).execute{value: buy ? amountIn : 0}(hex"10", inputs, block.timestamp);
    }

    function _roundTrip(uint256 eth) internal {
        uint256 t0 = IERC20(TOKEN).balanceOf(address(this));
        _swap(true, eth);
        uint256 got = IERC20(TOKEN).balanceOf(address(this)) - t0;
        IERC20(TOKEN).approve(PERMIT2, type(uint256).max);
        IPermit2(PERMIT2).approve(TOKEN, ROUTER, type(uint160).max, uint48(block.timestamp + 1 days));
        _swap(false, got);
    }

    function test_fork_feeToStakingVault() public {
        if (!on) return;
        vm.deal(address(this), 20 ether);
        uint256 earlier = sp.hookCreatorPending();
        uint256 devEscrow = IFeeEscrow(ESCROW).balanceOf(DEV);
        console2.log("earlier fees still in hook (wei)", earlier);

        vm.expectRevert(MiraiFeeSplitter.NotRecipient.selector);
        sp.activate();

        // the dev wallet moves the role; anyone activates
        vm.prank(DEV);
        ILaunchFactory(FACTORY).transferCreatorFeeRecipient(TOKEN, address(sp));
        assertEq(IPoolHook(HOOK).launches(POOL_ID).creator, address(sp));
        assertEq(IFeeEscrow(ESCROW).balanceOf(DEV), devEscrow, "dev escrow untouched");
        sp.activate();
        assertEq(sp.owedToTeam(), earlier);

        // trades, pons sweeps, anyone claims and splits
        _roundTrip(1 ether);
        uint256 pending = sp.hookCreatorPending();
        uint256 newFees = pending - earlier;
        vm.prank(IHookOps(HOOK).feeSweepOperator());
        IHookOps(HOOK).sweepPoolFees(POOL_ID, 0);
        uint256 devBefore = DEV.balance;
        sp.claimAndSplit();
        uint256 toSf = address(sf).balance;
        assertEq(toSf, (newFees * 1000) / 10_000, "10% of new fees to the staking side");
        assertEq(DEV.balance - devBefore, pending - toSf, "earlier fees + 90% to the team");
        console2.log("to seat funder (wei)", toSf);

        // only the operator or the owner swaps; the USDG lands in the seat vault's stake in the pool
        vm.deal(address(sf), 0.03 ether);
        vm.expectRevert(MiraiSeatFunder.NotOperator.selector);
        sf.fund(0.02 ether, 1);
        vm.prank(KEEPER);
        vm.expectRevert(MiraiSeatFunder.TooMuch.selector);
        sf.fund(0.021 ether, 1);
        vm.prank(KEEPER);
        vm.expectRevert(); // floor above what the pool pays
        sf.fund(0.02 ether, 40e6);
        uint256 poolUsdg = IERC20(USDG).balanceOf(MIRAI_POOL);
        vm.prank(KEEPER);
        uint256 got = sf.fund(0.02 ether, 29e6);
        assertGe(got, 29e6);
        assertEq(IERC20(USDG).balanceOf(MIRAI_POOL) - poolUsdg, got, "all USDG staked into the pool by the vault");
        assertEq(IERC20(USDG).balanceOf(address(sf)), 0);
        assertEq(sf.totalUsdgFunded(), got);
        console2.log("0.02 ETH -> USDG into the seat vault", got);

        vm.prank(KEEPER);
        vm.expectRevert(MiraiSeatFunder.TooSoon.selector);
        sf.fund(0.005 ether, 1);
        vm.warp(block.timestamp + 10 minutes);
        vm.prank(OWNER);
        sf.fund(0.005 ether, 7e6);

        // USDG sent straight to the funder can be pushed into the vault by anyone
        deal(USDG, address(sf), 3e6);
        poolUsdg = IERC20(USDG).balanceOf(MIRAI_POOL);
        vm.prank(address(0xBEEF));
        sf.pushUsdg();
        assertEq(IERC20(USDG).balanceOf(MIRAI_POOL) - poolUsdg, 3e6);

        // graduation: 20.58 ETH market cap at the reference price raises the share to 20% for good
        (uint256 cap, bool okCap) = sp.marketCapEth();
        console2.log("market cap now (wei of ETH)", cap, okCap);
        assertTrue(okCap);
        assertLt(cap, 20.58 ether);
        (uint256 spNow,) = px.referencePrice();
        vm.mockCall(address(px), abi.encodeWithSignature("referencePrice()"), abi.encode(spNow * 10 / 18, uint8(1)));
        assertTrue(sp.checkMilestone(), "boosted");
        vm.clearMockedCalls();
        vm.deal(address(sp), 1 ether);
        uint256 sf0 = address(sf).balance;
        sp.split();
        assertEq(address(sf).balance - sf0, 0.2 ether, "20% after graduation");

        // the way out: announced, then 30 days
        vm.prank(OWNER);
        sp.announceExit(DEV);
        vm.warp(block.timestamp + 30 days);
        vm.prank(OWNER);
        sp.executeExit();
        assertEq(IPoolHook(HOOK).launches(POOL_ID).creator, DEV);
    }

    function test_fork_poolPriceSources() public {
        if (!on) return;
        vm.deal(address(this), 5 ether);
        vm.warp(block.timestamp + 31 minutes);
        (, uint8 s1) = px.referencePrice();
        assertEq(s1, 2, "quiet window: standing price");
        _swap(true, 2 ether);
        (uint256 ref, uint8 s2) = px.referencePrice();
        assertEq(s2, 1, "a pump writes an observation: the mean is used");
        assertGt(ref, px.spotSqrtPriceX96(), "the mean is not the pumped spot");
    }
}
