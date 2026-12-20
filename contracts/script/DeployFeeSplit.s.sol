// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {MiraiPoolPrice} from "../src/buyback/MiraiPoolPrice.sol";
import {MiraiSeatFunder} from "../src/buyback/MiraiSeatFunder.sol";
import {MiraiFeeSplitter} from "../src/buyback/MiraiFeeSplitter.sol";

/// @notice Deploys the $MIRAI creator-fee splitter on Robinhood Chain (4663): MiraiPoolPrice (read-only
///         reference price of the $MIRAI pool), MiraiSeatFunder (turns ETH into USDG for the seat vault) and
///         MiraiFeeSplitter (receives the creator fee).
/// @dev The rules are fixed at deploy:
///        - 10% of every creator-fee claim goes to the seat funder, 20% for good once the market cap reaches
///          20.58 ETH (the launchpad's graduation market cap) at the pool's reference price; the rest to TEAM;
///        - fees earned before `activate` are paid to TEAM in full first;
///        - the seat funder swaps at most 0.02 ETH per swap, at least 10 minutes apart, and can only add the
///          USDG to the seat vault.
///      env: TEAM (required) team share and earlier fees; OPERATOR (required) starts seat-funder swaps;
///           OWNER (optional, default the broadcaster).
///      Nothing changes on the launchpad until the current creator fee recipient calls
///      transferCreatorFeeRecipient(token, splitter) on the factory; then anyone calls activate().
contract DeployFeeSplit is Script {
    address constant TOKEN = 0xaFe7689888198383ede618603B4a828eE7283E89;
    address constant FACTORY = 0x134216dE473810945cD63d6c874e7a5c42E64ced;
    address constant ESCROW = 0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C;
    address constant HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address constant ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904;
    address constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant SEAT_VAULT = 0xBC27dE7eBff0D912049c98725a7d5169b1d2080e;
    bytes32 constant POOL_ID = 0x6f68996786d55b218b2816dddffcaec4af82cf7be4867637ce17f2f501d0f630;

    function run() external returns (MiraiPoolPrice px, MiraiSeatFunder sf, MiraiFeeSplitter sp) {
        require(block.chainid == 4663, "Robinhood Chain only");
        address team = vm.envAddress("TEAM");
        address operator = vm.envAddress("OPERATOR");
        address owner = vm.envOr("OWNER", msg.sender);

        vm.startBroadcast();
        px = new MiraiPoolPrice(HOOK, POOL_MANAGER, POOL_ID, 1800);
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
            owner,
            operator
        );
        sp = new MiraiFeeSplitter(
            MiraiFeeSplitter.Config({
                token: TOKEN,
                factory: FACTORY,
                escrow: ESCROW,
                hook: HOOK,
                poolId: POOL_ID,
                staking: address(sf),
                team: team,
                priceRef: address(px),
                milestoneEth: 20.58 ether,
                baseBps: 1000,
                boostedBps: 2000
            }),
            owner
        );
        vm.stopBroadcast();

        require(px.poolId() == POOL_ID, "pool id");
        console2.log("MiraiPoolPrice   ", address(px));
        console2.log("MiraiSeatFunder  ", address(sf));
        console2.log("MiraiFeeSplitter ", address(sp));
        console2.log("team             ", team);
        console2.log("operator         ", operator);
        console2.log("owner            ", owner);

        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            string memory k = "feesplit";
            vm.serializeAddress(k, "poolPrice", address(px));
            vm.serializeAddress(k, "seatFunder", address(sf));
            vm.serializeAddress(k, "feeSplitter", address(sp));
            vm.serializeAddress(k, "team", team);
            vm.serializeAddress(k, "operator", operator);
            string memory out = vm.serializeAddress(k, "owner", owner);
            vm.writeJson(out, "./deployments/feesplit-4663.json");
        }
    }
}
