// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiDeployer} from "./Deploy.s.sol";
import {StockVault} from "../src/StockVault.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockRegistry} from "../test/mocks/MockRegistry.sol";
import {MockFeed} from "../test/mocks/MockFeed.sol";
import {MockPriceOracle} from "../test/mocks/MockPriceOracle.sol";

/// @notice Local (anvil) deployment: mocks + the whole MIRAI system, funded and wired, addresses written
///         to deployments/local.json. Never run against a real chain.
/// @dev forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///      env PRIVATE_KEY defaults to anvil key 0.
contract DeployLocal is MiraiDeployer {
    uint256 internal constant ANVIL_KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    function run() external {
        require(block.chainid == 31337, "DeployLocal: anvil only");
        uint256 pk = vm.envOr("PRIVATE_KEY", ANVIL_KEY_0);
        address deployer = vm.addr(pk);
        uint256 deployBlock = block.number;

        vm.startBroadcast(pk);
        MockRegistry registry = new MockRegistry();
        MockUSDG usdg = new MockUSDG();
        MockERC20 stockToken = new MockERC20("Test Stock Token", "tSTOCK", 18);
        MockFeed stockFeed = new MockFeed(8, 250e8); // $250
        MockERC20 seatToken = new MockERC20("MIRAI Test Token", "tMIRAI", 18);
        MockPriceOracle seatOracle = new MockPriceOracle();
        seatOracle.setPrice(address(seatToken), 0.5e6, block.timestamp, false); // $0.50

        Core memory c = _deployCore(address(usdg), address(registry), deployer, deployer, deployer);
        _registerIdentities(c);
        _lockPayout(c, deployer);
        c.stockVault
            .listToken(address(stockToken), IAggregatorV3(address(stockFeed)), 5000, StockVault.TokenStatus.Open);
        c.seatVault.setPlatformToken(IERC20(address(seatToken)), IPriceOracle(address(seatOracle)));

        // test balances for anvil accounts 0..4
        for (uint256 i; i < 5; i++) {
            address a = vm.addr(_anvilKey(i));
            usdg.mint(a, 100_000e6);
            stockToken.mint(a, 100e18);
            seatToken.mint(a, 100_000e18);
        }
        // backing for the treasury and the two vaults
        usdg.mint(address(c.treasury), 1_000e6);
        c.treasury.sweep();
        usdg.mint(deployer, 4_000e6);
        usdg.approve(address(c.stockVault), 2_000e6);
        c.stockVault.fund(2_000e6);
        usdg.approve(address(c.seatVault), 2_000e6);
        c.seatVault.fund(2_000e6);
        vm.stopBroadcast();

        _log(c);
        string memory k = "local";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeAddress(k, "safe", deployer);
        vm.serializeAddress(k, "inviteSigner", deployer);
        vm.serializeAddress(k, "registry", address(registry));
        vm.serializeAddress(k, "usdg", address(usdg));
        vm.serializeAddress(k, "pool", address(c.pool));
        vm.serializeAddress(k, "lens", address(c.lens));
        vm.serializeAddress(k, "inviteBond", address(c.bond));
        vm.serializeAddress(k, "treasury", address(c.treasury));
        vm.serializeAddress(k, "stockVault", address(c.stockVault));
        vm.serializeAddress(k, "seatVault", address(c.seatVault));
        vm.serializeAddress(k, "stockToken", address(stockToken));
        vm.serializeAddress(k, "stockFeed", address(stockFeed));
        vm.serializeAddress(k, "seatToken", address(seatToken));
        vm.serializeAddress(k, "seatOracle", address(seatOracle));
        vm.serializeUint(k, "treasurySponsorId", c.treasury.sponsorId());
        vm.serializeUint(k, "stockVaultSponsorId", c.stockVault.sponsorId());
        string memory json = vm.serializeUint(k, "seatVaultSponsorId", c.seatVault.sponsorId());
        string memory path = string.concat(vm.projectRoot(), "/deployments/local.json");
        vm.writeJson(json, path);
        console2.log("wrote", path);
    }

    function _anvilKey(uint256 i) internal pure returns (uint256) {
        uint256[5] memory keys = [
            ANVIL_KEY_0,
            0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d,
            0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a,
            0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6,
            0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a
        ];
        return keys[i];
    }
}
