// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// StockVault v2: a fresh stock vault, configured while the team key still owns it, then handed to
// MiraiGuard (the 48-hour timelock). The first vault was never configured (no stock listed, no USDG,
// no positions), so it is simply left alone.
//
// Dry run:   forge script script/DeployStockVault2.s.sol --evm-version cancun --rpc-url <rpc>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {StockVault} from "../src/StockVault.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";

interface IOldVault {
    function treasury() external view returns (address);
    function payout() external view returns (address);
}

contract DeployStockVault2 is Script {
    using stdJson for string;

    address constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address constant OLD_VAULT = 0xdF2492e22898643cf4Fc6299033Ede904F2D3378;
    address payable constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);

    function run() external returns (StockVault vault) {
        require(block.chainid == 4663, "not Robinhood Chain");
        string memory list = vm.readFile("deployments/stock-list-4663.json");
        address[] memory tokens = list.readAddressArray(".tokens");
        address[] memory feeds = list.readAddressArray(".feeds");
        uint256[] memory ltv = list.readUintArray(".ltvBps");
        require(tokens.length == feeds.length && tokens.length == ltv.length && tokens.length > 0, "bad list");

        // same treasury and payout wallet as the first vault
        address treasury = IOldVault(OLD_VAULT).treasury();
        address payout = IOldVault(OLD_VAULT).payout();
        require(treasury != address(0) && payout != address(0), "old vault config");

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        vault = new StockVault(IMiraiPool(POOL), IERC20(USDG), IIdentityRegistry(REGISTRY), treasury, me);
        vault.registerIdentity();
        vault.setPayout(payout);
        for (uint256 i; i < tokens.length; ++i) {
            vault.listToken(tokens[i], IAggregatorV3(feeds[i]), uint16(ltv[i]), StockVault.TokenStatus.Open);
        }
        vault.transferOwnership(GUARD);
        MiraiGuard(GUARD).accept(address(vault));
        vm.stopBroadcast();

        require(vault.owner() == GUARD, "handover");
        console2.log("StockVault v2  ", address(vault));
        console2.log("sponsorId      ", vault.sponsorId());
        console2.log("listed         ", tokens.length);

        string memory o = "sv2";
        o.serialize("oldVault", OLD_VAULT);
        o.serialize("owner", address(GUARD));
        o.serialize("sponsorId", vault.sponsorId());
        o.serialize("listed", tokens.length);
        string memory out = o.serialize("stockVault", address(vault));
        vm.writeJson(out, "deployments/stockvault2-4663.json");
    }
}
