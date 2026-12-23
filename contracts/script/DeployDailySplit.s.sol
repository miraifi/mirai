// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// MiraiDailySplit on Robinhood Chain: the team's daily share-out of the $MIRAI creator fee (10% stock vault, 10% buy and
// burn, 10% GPUs). It has no owner and nothing to set afterwards, so the two values given here are for good:
//   GPU_WALLET    the wallet that pays for GPUs, chosen by the team
//   START_TOTAL   the splitter's totalSplit() at 22 Dec 2026 00:00 UTC; fees split before that are not counted
//
// Dry run:   GPU_WALLET=0x… START_TOTAL=… forge script script/DeployDailySplit.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --slow --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {MiraiDailySplit} from "../src/buyback/MiraiDailySplit.sol";
import {FeeMainnet} from "./DeployFeeEngine.s.sol";

interface IStockFunderView {
    function seatVault() external view returns (address);
}

contract DeployDailySplit is Script {
    using stdJson for string;

    address internal constant SPLITTER = 0xf2a670a722406775E8d1017DDA76077BBbc55C78;
    address payable internal constant STOCK_FUNDER = payable(0x16aDDF14CD6548ae2612034E19ea54DeCd00aBfB);
    address internal constant STOCK_VAULT = 0x336Bf895688A796ec0FDabD3C5E9dd495f8EbF15;

    function run() external returns (MiraiDailySplit d) {
        require(block.chainid == 4663, "not Robinhood Chain");
        address payable gpu = payable(vm.envAddress("GPU_WALLET"));
        uint256 start = vm.envUint("START_TOTAL");
        require(gpu.code.length == 0, "the GPU wallet must be a plain wallet");
        require(gpu != STOCK_FUNDER && gpu != SPLITTER && gpu != FeeMainnet.BURN, "GPU wallet");
        require(IStockFunderView(STOCK_FUNDER).seatVault() == STOCK_VAULT, "stock funder");

        vm.startBroadcast();
        d = new MiraiDailySplit(
            MiraiDailySplit.Config({
                token: FeeMainnet.TOKEN,
                router: FeeMainnet.ROUTER,
                splitter: SPLITTER,
                priceRef: FeeMainnet.POOL_PRICE,
                stockFunder: STOCK_FUNDER,
                gpuWallet: gpu,
                startTotal: start,
                poolFee: 0,
                tickSpacing: 200,
                poolHooks: FeeMainnet.TOKEN_HOOK
            })
        );
        vm.stopBroadcast();

        require(d.gpuWallet() == gpu && d.stockFunder() == STOCK_FUNDER && d.startTotal() == start, "wiring");
        require(address(d.token()) == FeeMainnet.TOKEN && address(d.splitter()) == SPLITTER, "wiring");
        require(d.DUE_BPS() == 3_000 && d.totalPaid() == 0, "shares");
        console2.log("MiraiDailySplit", address(d));
        console2.log("GPU wallet     ", gpu);
        console2.log("owed now (wei) ", d.owed());
        // a dry run must not leave an address behind that does not exist
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return d;
        string memory j = "daily";
        j.serialize("dailySplit", address(d));
        j.serialize("gpuWallet", gpu);
        j.serialize("startTotal", vm.toString(start));
        vm.writeJson(j.serialize("block", block.number), vm.envOr("DAILY_OUT", string("deployments/dailysplit-4663.json")));
    }
}
