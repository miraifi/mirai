// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SeatMarket} from "../src/v3/SeatMarket.sol";
import {SeatVault2} from "../src/v3/SeatVault2.sol";
import {StockVault3} from "../src/v3/StockVault3.sol";
import {EthosLane} from "../src/v2/gov/EthosLane.sol";
import {TokenStatus} from "../src/v3/StockTypes.sol";
import {ISeatMarket} from "../src/interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../src/interfaces/ISeatSeller.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";
import {MockV4Manager} from "../test/mocks/MockV4Manager.sol";
import {MockSeatSeller} from "../test/mocks/MockSeatSeller.sol";

/// @notice Local (anvil) only: adds the third-generation vaults to a chain set up by DeployLocal.s.sol. The token
///         trades at $0.50 on a mock pool. Reads deployments/local.json, writes deployments/local-v3.json.
/// @dev ATTESTER=<address> adds the Ethos lane (10 USDG lines, two a day) with 50 USDG in it.
///      KEEPER=<address> forge script script/DeployLocalV3.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
contract DeployLocalV3 is Script {
    using stdJson for string;

    uint256 internal constant ANVIL_KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    bytes32 internal constant TOKEN_POOL = keccak256("token pool");
    bytes32 internal constant USDG_POOL = keccak256("usdg pool");

    MockUSDG internal usdg;
    IERC20 internal token;
    IMiraiPool internal pool;
    IIdentityRegistry internal registry;
    MockV4Manager internal manager;
    SeatMarket internal market;
    MockSeatSeller internal seller;
    SeatVault2 internal seat;
    StockVault3 internal stock;
    EthosLane internal lane;

    function run() external {
        require(block.chainid == 31337, "anvil only");
        string memory d = vm.readFile("deployments/local.json");
        address keeper = vm.envAddress("KEEPER");
        address me = vm.addr(ANVIL_KEY_0);
        usdg = MockUSDG(d.readAddress(".usdg"));
        token = IERC20(d.readAddress(".seatToken"));
        pool = IMiraiPool(d.readAddress(".pool"));
        registry = IIdentityRegistry(d.readAddress(".registry"));
        address stockToken = d.readAddress(".stockToken");
        address stockFeed = d.readAddress(".stockFeed");

        vm.startBroadcast(ANVIL_KEY_0);
        _seat(keeper, me);
        _stock(stockToken, stockFeed, me);
        if (vm.envOr("ATTESTER", address(0)) != address(0)) _lane(vm.envAddress("ATTESTER"), me);
        vm.stopBroadcast();
        _write(d);
    }

    function _seat(address keeper, address me) internal {
        IERC20 u = IERC20(address(usdg));
        manager = new MockV4Manager();
        manager.setPrice(USDG_POOL, 2_000e6, 1e18);
        manager.setPrice(TOKEN_POOL, 3_999_999e15, 1e18); // $2,000 / $0.50, a hair under 4,000 tokens per ETH
        manager.setLiquidity(TOKEN_POOL, 1e24);
        market = new SeatMarket(address(token), 18, address(manager), TOKEN_POOL, USDG_POOL, me, keeper);
        seller = new MockSeatSeller(token, usdg, 0.5e6 * 1e12);
        seat = new SeatVault2(pool, u, registry, token, ISeatMarket(address(market)), keeper, me);
        seat.registerIdentity();
        seat.setPayout(me);
        seat.setSeller(ISeatSeller(address(seller)));
        usdg.mint(me, 4_000e6);
        usdg.approve(address(seat), 2_000e6);
        seat.fund(2_000e6);
    }

    function _stock(address stockToken, address stockFeed, address me) internal {
        stock = new StockVault3(pool, IERC20(address(usdg)), registry, me, me);
        stock.registerIdentity();
        stock.setPayout(me);
        stock.listToken(stockToken, IAggregatorV3(stockFeed), 5000, TokenStatus.Open, 500e6);
        usdg.approve(address(stock), 2_000e6);
        stock.fund(2_000e6);
    }

    function _lane(address attester, address me) internal {
        lane = new EthosLane(pool, IERC20(address(usdg)), registry, attester, me, me);
        lane.registerIdentity();
        EthosLane.LaneParams memory lp = lane.laneParams();
        lp.lineAmount = 10e6;
        lp.breakerLoss = 20e6;
        lp.maxLinesPerEpoch = 2;
        lane.setLaneParams(lp);
        lane.setPayout(me);
        usdg.mint(me, 50e6);
        usdg.approve(address(lane), 50e6);
        lane.fund(50e6);
    }

    function _write(string memory d) internal {
        string memory k = "localv3";
        vm.serializeJson(k, d);
        vm.serializeAddress(k, "v4Manager", address(manager));
        vm.serializeBytes32(k, "tokenPoolId", TOKEN_POOL);
        vm.serializeAddress(k, "seatMarket", address(market));
        vm.serializeAddress(k, "seatSeller", address(seller));
        vm.serializeAddress(k, "seatVault2", address(seat));
        if (address(lane) != address(0)) {
            vm.serializeString(k, "v2", vm.serializeAddress("v2", "ethosLane", address(lane)));
        }
        vm.writeJson(vm.serializeAddress(k, "stockVault3", address(stock)), "deployments/local-v3.json");
        console2.log("SeatVault2", address(seat), "StockVault3", address(stock));
    }
}
