// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";

/// @notice Deploys the ComputeDesk (prepaid GPU hours) on a real chain: mainnet or a testnet.
/// @dev env (all required):
///        USDG             the USDG token (6 decimals)
///        OWNER            the desk owner (lists GPUs, opens series, sets prices and parameters)
///        PAYOUT           the only wallet fees and released reserves can ever go to; locked at deploy
///        POSTER           posts GPU prices
///        OPERATOR         settles GPU sessions
///        PROVIDER_PAYOUT  receives the USDG that pays the GPU provider
///      The broadcaster deploys as the first owner so it can lock PAYOUT, then, if OWNER is another
///      address, offers ownership to OWNER (Ownable2Step: OWNER must call acceptOwnership). Until
///      OWNER accepts, the broadcaster is still the owner.
///      On Robinhood Chain (4663) PAYOUT must not be the broadcaster: money never goes to the hot key.
///      The desk starts with no GPUs and no series; the owner adds them afterwards (addGpu, setPrice,
///      openSeries). Addresses are written to deployments/compute-<chainid>.json on broadcast only.
///      Example: forge script script/DeployCompute.s.sol --rpc-url $RPC --sender $ADDR --ledger --broadcast
contract DeployCompute is Script {
    function run() external returns (ComputeDesk desk) {
        address usdg = vm.envAddress("USDG");
        address owner = vm.envAddress("OWNER");
        address payout = vm.envAddress("PAYOUT");
        address poster = vm.envAddress("POSTER");
        address operator = vm.envAddress("OPERATOR");
        address providerPayout = vm.envAddress("PROVIDER_PAYOUT");
        require(usdg.code.length != 0, "DeployCompute: no USDG code");
        require(IERC20Metadata(usdg).decimals() == 6, "DeployCompute: USDG must have 6 decimals");
        require(owner != address(0) && payout != address(0), "DeployCompute: zero OWNER or PAYOUT");
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        if (block.chainid == 4663) require(payout != deployer, "DeployCompute: PAYOUT must not be the deployer");

        desk = new ComputeDesk(IERC20(usdg), deployer, poster, operator, providerPayout);
        desk.setPayout(payout);
        if (owner != deployer) desk.transferOwnership(owner);
        vm.stopBroadcast();

        console2.log("chainId        ", block.chainid);
        console2.log("ComputeDesk    ", address(desk));
        console2.log("HourToken impl ", desk.hourTokenImpl());
        console2.log("usdg           ", usdg);
        console2.log("owner          ", desk.owner());
        console2.log("pendingOwner   ", desk.pendingOwner());
        console2.log("payout (locked)", payout);
        console2.log("poster         ", poster);
        console2.log("operator       ", operator);
        console2.log("providerPayout ", providerPayout);
        if (owner != deployer) console2.log("next: OWNER calls desk.acceptOwnership()");

        // a dry run must not leave a deployments file behind
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return desk;

        string memory k = "compute";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeAddress(k, "usdg", usdg);
        vm.serializeAddress(k, "computeDesk", address(desk));
        vm.serializeAddress(k, "hourTokenImpl", desk.hourTokenImpl());
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "payout", payout);
        vm.serializeAddress(k, "poster", poster);
        vm.serializeAddress(k, "operator", operator);
        string memory json = vm.serializeAddress(k, "providerPayout", providerPayout);
        string memory path =
            string.concat(vm.projectRoot(), "/deployments/compute-", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);
        console2.log("wrote", path);
    }
}
