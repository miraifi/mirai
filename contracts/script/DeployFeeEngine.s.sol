// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The fee engine on Robinhood Chain: RevenueRouter (splits protocol revenue in USDG three ways) and BuyAndBack (buys
// $MIRAI with its share in small steps and sends it to the burn address), with the price it is held to and the swap
// path it uses. Everything is set while the deployer still owns it, then handed to MiraiGuard (the 48-hour timelock)
// in the same run. It deploys empty and takes nothing from anywhere: USDG gets in only when somebody sends it, or when
// the timelock withdraws pool reserve above its 25 USDG floor to it.
//
// Dry run:   forge script script/DeployFeeEngine.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --slow --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {RevenueRouter} from "../src/v2/gov/RevenueRouter.sol";
import {BuyAndBack} from "../src/v2/gov/BuyAndBack.sol";
import {MiraiBuyPrice, IPoolReference} from "../src/revenue/MiraiBuyPrice.sol";
import {MiraiBuyRouter} from "../src/revenue/MiraiBuyRouter.sol";
import {IReserveFunder} from "../src/v2/gov/interfaces/IGovDeps.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";

library FeeMainnet {
    address internal constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant TREASURY = 0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0;
    address internal constant TOKEN = 0xaFe7689888198383ede618603B4a828eE7283E89;
    address internal constant TOKEN_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    /// @dev MiraiPoolPrice, live: the token pool's 30-minute mean, read from the pool's own hook.
    address internal constant POOL_PRICE = 0x256Db0A8E2D6bdC5fb3d511c271BbaB74C8140b7;
    /// @dev Chainlink ETH / USD on Robinhood Chain: 8 decimals, written on a 0.5% move or once a day.
    address internal constant ETH_USD = 0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9;
    address payable internal constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;

    function buyParams() internal pure returns (BuyAndBack.BuyParams memory) {
        return BuyAndBack.BuyParams({
            chunkMax: 25e6, // at most 25 USDG a buy: the pool is small
            gap: 1 hours,
            maxPriceAge: 1 hours,
            // the token's own pool takes 3% of every buy, so this leaves 2% above the 30-minute mean
            maxSlippageBps: 500,
            budgetDivisor: 7 // a day spends at most a seventh of what is on hand, and never less than 1 USDG
        });
    }
}

contract DeployFeeEngine is Script {
    using stdJson for string;

    struct Out {
        MiraiBuyPrice price;
        MiraiBuyRouter swap;
        BuyAndBack buyer;
        RevenueRouter router;
    }

    function run() external returns (Out memory o) {
        require(block.chainid == 4663, "not Robinhood Chain");
        address guardian = MiraiGuard(FeeMainnet.GUARD).guardian();
        require(guardian != address(0), "guardian");

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        o = deploy(me, guardian);
        vm.stopBroadcast();

        check(o, guardian);
        console2.log("RevenueRouter  ", address(o.router));
        console2.log("BuyAndBack     ", address(o.buyer));
        console2.log("MiraiBuyPrice  ", address(o.price));
        console2.log("MiraiBuyRouter ", address(o.swap));
        // a dry run must not leave addresses behind that do not exist
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return o;
        string memory j = "fee";
        j.serialize("revenueRouter", address(o.router));
        j.serialize("buyAndBack", address(o.buyer));
        j.serialize("buyPrice", address(o.price));
        j.serialize("buyRouter", address(o.swap));
        j.serialize("block", block.number);
        vm.writeJson(
            j.serialize("owner", address(FeeMainnet.GUARD)),
            vm.envOr("FEE_OUT", string("deployments/feeengine-4663.json"))
        );
    }

    function deploy(address me, address guardian) public returns (Out memory o) {
        o.price = new MiraiBuyPrice(
            FeeMainnet.TOKEN, IPoolReference(FeeMainnet.POOL_PRICE), IAggregatorV3(FeeMainnet.ETH_USD), 26 hours
        );
        o.swap = new MiraiBuyRouter(
            MiraiBuyRouter.Config({
                token: FeeMainnet.TOKEN,
                usdg: FeeMainnet.USDG,
                router: FeeMainnet.ROUTER,
                permit2: FeeMainnet.PERMIT2,
                tokenPoolFee: 0,
                tokenPoolSpacing: 200,
                tokenPoolHooks: FeeMainnet.TOKEN_HOOK,
                usdgPoolFee: 100,
                usdgPoolSpacing: 1
            })
        );
        // no recipient named: every bought token goes to the burn address, and no owner can change that
        o.buyer = new BuyAndBack(
            IERC20(FeeMainnet.USDG), IERC20(FeeMainnet.TOKEN), o.swap, o.price, address(0), me, guardian
        );
        o.buyer.setBuyParams(FeeMainnet.buyParams());
        o.buyer.transferOwnership(FeeMainnet.GUARD);
        MiraiGuard(FeeMainnet.GUARD).accept(address(o.buyer));
        o.router = new RevenueRouter(
            IERC20(FeeMainnet.USDG),
            IReserveFunder(FeeMainnet.POOL),
            FeeMainnet.TREASURY,
            address(o.buyer),
            FeeMainnet.GUARD,
            guardian
        );
    }

    function check(Out memory o, address guardian) public view {
        require(o.buyer.owner() == FeeMainnet.GUARD && o.router.owner() == FeeMainnet.GUARD, "owner");
        require(o.buyer.guardian() == guardian && o.router.guardian() == guardian, "guardian");
        require(o.buyer.recipient() == FeeMainnet.BURN, "recipient");
        require(address(o.buyer.token()) == FeeMainnet.TOKEN && o.buyer.tokenDecimals() == 18, "token");
        require(address(o.buyer.swapRouter()) == address(o.swap) && address(o.buyer.oracle()) == address(o.price), "wiring");
        require(keccak256(abi.encode(o.buyer.buyParams())) == keccak256(abi.encode(FeeMainnet.buyParams())), "limits");
        require(o.router.treasury() == FeeMainnet.TREASURY && o.router.buyAndBack() == address(o.buyer), "legs");
        require(address(o.router.pool()) == FeeMainnet.POOL && address(o.router.usdg()) == FeeMainnet.USDG, "pool");
        (uint256 p,,) = o.price.getPrice(FeeMainnet.TOKEN);
        require(p != 0, "price");
    }
}
