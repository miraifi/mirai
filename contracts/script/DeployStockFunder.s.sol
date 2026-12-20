// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The stock funder: the same MiraiSeatFunder contract that already runs for the seat vault, pointed at
// StockVault v2. ETH sent to it can only be swapped to USDG and added to the stock vault's stake, which
// backs stock lines. Every setting is copied from the live seat funder; the owner is MiraiGuard (the
// 48-hour timelock) from the first block, the operator is the same keeper key.
//
// Dry run:   forge script script/DeployStockFunder.s.sol --evm-version cancun --rpc-url <rpc>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";

import {MiraiSeatFunder} from "../src/buyback/MiraiSeatFunder.sol";

contract DeployStockFunder is Script {
    using stdJson for string;

    address payable constant SEAT_FUNDER = payable(0xE6DFaDaDDfD0f1fE94A412573D975B986C2CCbAD);
    address constant STOCK_VAULT = 0x4bce4206A844Ba477cD9d3a4c045b13e9cb43B49;
    address constant GUARD = 0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA;

    function run() external returns (MiraiSeatFunder sf) {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiSeatFunder live = MiraiSeatFunder(SEAT_FUNDER);
        MiraiSeatFunder.Config memory c = MiraiSeatFunder.Config({
            usdg: address(live.usdg()),
            seatVault: STOCK_VAULT,
            router: address(live.router()),
            poolFee: live.poolFee(),
            tickSpacing: live.tickSpacing(),
            poolHooks: live.poolHooks(),
            maxChunk: live.maxChunk(),
            minInterval: live.minInterval()
        });
        address operator = live.operator();

        vm.startBroadcast();
        sf = new MiraiSeatFunder(c, GUARD, operator);
        vm.stopBroadcast();

        require(sf.owner() == GUARD && address(sf.seatVault()) == STOCK_VAULT, "config");
        console2.log("Stock funder   ", address(sf));
        console2.log("operator       ", operator);

        string memory o = "sf2";
        o.serialize("owner", GUARD);
        o.serialize("operator", operator);
        o.serialize("stockVault", STOCK_VAULT);
        string memory out = o.serialize("stockFunder", address(sf));
        vm.writeJson(out, "deployments/stockfunder-4663.json");
    }
}
