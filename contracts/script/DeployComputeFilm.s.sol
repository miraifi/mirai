// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {ComputeDesk} from "../src/compute/ComputeDesk.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";

/// @notice FILM variant of DeployComputeLocal (content kit, tools/kit/tut-shots.mjs film 14): the same local desk with the
///         terms the live site quotes (premiums 2% / 6% / 12%, cap 1,000 h, "A100 80GB") and the board prices of 20 Dec 2026,
///         so the example screens read like mainnet. Writes deployments/compute-film.json.
/// @notice Local (anvil) deployment of the compute desk: a mock USDG, the desk, three GPUs with posted
///         prices (rtx4090 $0.66, a100 $1.54, h100 $4.45 per hour) and a 30, 90 and 180 day series
///         for each (ids 0..8, in that order), test USDG for anvil accounts 0..4, addresses written
///         to deployments/compute-local.json. Never run against a real chain.
/// @dev forge script script/DeployComputeLocal.s.sol --rpc-url http://127.0.0.1:8561 --broadcast
///      Uses anvil's public development keys only. Account 0 is deployer, owner, poster and operator;
///      account 5 is the provider payout; account 6 is the locked payout wallet.
///      maxPriceAge is raised to 7 days so a dev chain does not go stale overnight (the default is 36 hours).
contract DeployComputeFilm is Script {
    string internal constant ANVIL_MNEMONIC = "test test test test test test test test test test test junk";
    uint256 internal constant WAD = 1e18;

    MockUSDG internal usdg;
    ComputeDesk internal desk;
    uint256[] internal gpuIds;
    address[] internal tokens;
    uint256[] internal expiries;
    uint256[] internal seriesGpu;

    function run() external {
        require(block.chainid == 31337, "DeployComputeFilm: anvil only");
        uint256 pk = vm.deriveKey(ANVIL_MNEMONIC, 0);
        address deployer = vm.addr(pk);
        address providerPayout = vm.addr(vm.deriveKey(ANVIL_MNEMONIC, 5));
        address payout = vm.addr(vm.deriveKey(ANVIL_MNEMONIC, 6));
        uint256 deployBlock = block.number;

        vm.startBroadcast(pk);
        usdg = new MockUSDG();
        desk = new ComputeDesk(IERC20(address(usdg)), deployer, deployer, deployer, providerPayout);
        desk.setPayout(payout);
        desk.setMaxPriceAge(7 days);
        _listGpus();
        _openSeries();
        // test balances for anvil accounts 0..4
        for (uint32 i; i < 5; i++) {
            usdg.mint(vm.addr(vm.deriveKey(ANVIL_MNEMONIC, i)), 250e6);
        }
        vm.stopBroadcast();

        console2.log("usdg        ", address(usdg));
        console2.log("ComputeDesk ", address(desk));
        console2.log("gpus        ", desk.gpuCount());
        console2.log("series      ", desk.seriesCount());

        // a dry run must not leave a deployments file behind
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;

        string memory k = "compute-local";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeAddress(k, "owner", deployer);
        vm.serializeAddress(k, "poster", deployer);
        vm.serializeAddress(k, "operator", deployer);
        vm.serializeAddress(k, "payout", payout);
        vm.serializeAddress(k, "providerPayout", providerPayout);
        _write(k);
    }

    function _listGpus() internal {
        gpuIds.push(desk.addGpu("rtx4090", "RTX 4090", "RTX4090"));
        gpuIds.push(desk.addGpu("a100", "A100 80GB", "A100"));
        gpuIds.push(desk.addGpu("h100", "H100", "H100"));
        desk.setPrice(gpuIds[0], 0.5564e6);
        desk.setPrice(gpuIds[1], 1.7573e6);
        desk.setPrice(gpuIds[2], 4.0703e6);
    }

    /// @dev Expiries at 00:00 UTC, 30 / 90 / 180 days out; a longer lock pays a higher premium.
    function _openSeries() internal {
        uint256 today = block.timestamp / 1 days;
        uint16[3] memory terms = [uint16(30), 90, 180];
        uint16[3] memory premiums = [uint16(200), 600, 1200];
        for (uint256 g; g < 3; g++) {
            for (uint256 t; t < 3; t++) {
                uint64 expiry = uint64((today + terms[t]) * 1 days);
                uint256 id = desk.openSeries(gpuIds[g], expiry, premiums[t], 1_000 * WAD);
                tokens.push(desk.seriesInfo(id).token);
                expiries.push(expiry);
                seriesGpu.push(gpuIds[g]);
            }
        }
    }

    function _write(string memory k) internal {
        vm.serializeAddress(k, "usdg", address(usdg));
        vm.serializeAddress(k, "computeDesk", address(desk));
        vm.serializeAddress(k, "hourTokenImpl", desk.hourTokenImpl());
        vm.serializeUint(k, "gpuRtx4090", gpuIds[0]);
        vm.serializeUint(k, "gpuA100", gpuIds[1]);
        vm.serializeUint(k, "gpuH100", gpuIds[2]);
        vm.serializeUint(k, "seriesGpuIds", seriesGpu);
        vm.serializeUint(k, "seriesExpiries", expiries);
        string memory json = vm.serializeAddress(k, "seriesTokens", tokens);
        string memory path = string.concat(vm.projectRoot(), "/deployments/compute-film.json");
        vm.writeJson(json, path);
        console2.log("wrote", path);
    }
}
