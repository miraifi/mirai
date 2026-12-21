// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The third generation of the vaults: SeatMarket, SeatSeller, SeatVault2, StockVault3, a stock funder for the new
// stock vault, and the empty price source that later retires the first seat vault. Everything is configured while the
// deployer still owns it and handed to MiraiGuard (the 48-hour timelock) in the same run. Nothing about the live
// vaults changes here: that is script/MoveVaultsV3.s.sol, through the timelock.
//
// Dry run:   forge script script/DeployVaultsV3.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SeatMarket} from "../src/v3/SeatMarket.sol";
import {SeatSeller} from "../src/v3/SeatSeller.sol";
import {SeatVault2} from "../src/v3/SeatVault2.sol";
import {StockVault3} from "../src/v3/StockVault3.sol";
import {TokenStatus} from "../src/v3/StockTypes.sol";
import {NoPriceOracle} from "../src/v3/NoPriceOracle.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {MiraiSeatFunder} from "../src/buyback/MiraiSeatFunder.sol";
import {ISeatMarket} from "../src/interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../src/interfaces/ISeatSeller.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";

interface ILiveVault {
    function treasury() external view returns (address);
    function payout() external view returns (address);
}

library V3Mainnet {
    address internal constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address internal constant TOKEN = 0xaFe7689888198383ede618603B4a828eE7283E89;
    address internal constant TOKEN_HOOK = 0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant ROUTER = 0x8876789976dEcBfCbBbe364623C63652db8C0904;
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address payable internal constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    address internal constant SEAT_VAULT = 0xBC27dE7eBff0D912049c98725a7d5169b1d2080e;
    address internal constant STOCK_VAULT = 0x4bce4206A844Ba477cD9d3a4c045b13e9cb43B49;
    address payable internal constant STOCK_FUNDER = payable(0x1B28200F873E8ed910aBb0ce953F77137e270291);
    /// @dev Most principal out against one stock token.
    uint64 internal constant STOCK_MAX_OUT = 500e6;
}

contract DeployVaultsV3 is Script {
    using stdJson for string;

    struct Out {
        SeatMarket market;
        SeatSeller seller;
        SeatVault2 seat;
        StockVault3 stock;
        MiraiSeatFunder stockFunder;
        NoPriceOracle noPrice;
    }

    function run() external returns (Out memory o) {
        require(block.chainid == 4663, "not Robinhood Chain");
        MiraiSeatFunder live = MiraiSeatFunder(V3Mainnet.STOCK_FUNDER);
        address keeper = live.operator();
        address payout = ILiveVault(V3Mainnet.SEAT_VAULT).payout();
        address treasury = ILiveVault(V3Mainnet.STOCK_VAULT).treasury();
        require(payout != address(0) && payout == ILiveVault(V3Mainnet.STOCK_VAULT).payout(), "payout");
        require(treasury != address(0) && keeper != address(0), "live config");

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        _seat(o, me, keeper, payout);
        _stock(o, me, treasury, payout);
        o.stockFunder = new MiraiSeatFunder(_funderConfig(live, address(o.stock)), V3Mainnet.GUARD, keeper);
        o.noPrice = new NoPriceOracle();
        vm.stopBroadcast();

        _check(o, keeper, payout);
        _write(o);
    }

    function _seat(Out memory o, address me, address keeper, address payout) internal {
        bytes32 tokenPool =
            keccak256(abi.encode(address(0), V3Mainnet.TOKEN, uint24(0), int24(200), V3Mainnet.TOKEN_HOOK));
        bytes32 usdgPool = keccak256(abi.encode(address(0), V3Mainnet.USDG, uint24(100), int24(1), address(0)));
        o.market = new SeatMarket(
            V3Mainnet.TOKEN, 18, V3Mainnet.POOL_MANAGER, tokenPool, usdgPool, V3Mainnet.GUARD, keeper
        );
        o.seller = new SeatSeller(
            SeatSeller.Config({
                token: V3Mainnet.TOKEN,
                usdg: V3Mainnet.USDG,
                router: V3Mainnet.ROUTER,
                permit2: V3Mainnet.PERMIT2,
                tokenPoolFee: 0,
                tokenPoolSpacing: 200,
                tokenPoolHooks: V3Mainnet.TOKEN_HOOK,
                usdgPoolFee: 100,
                usdgPoolSpacing: 1
            })
        );
        o.seat = new SeatVault2(
            IMiraiPool(V3Mainnet.POOL),
            IERC20(V3Mainnet.USDG),
            IIdentityRegistry(V3Mainnet.REGISTRY),
            IERC20(V3Mainnet.TOKEN),
            ISeatMarket(address(o.market)),
            keeper,
            me
        );
        o.seat.registerIdentity();
        o.seat.setPayout(payout);
        o.seat.setSeller(ISeatSeller(address(o.seller)));
        // the creator-fee splitter pays the first seat vault for good; this lets that money land behind the new one
        o.seat.setFeeder(V3Mainnet.SEAT_VAULT, true);
        o.seat.transferOwnership(V3Mainnet.GUARD);
        MiraiGuard(V3Mainnet.GUARD).accept(address(o.seat));
    }

    function _stock(Out memory o, address me, address treasury, address payout) internal {
        string memory list = vm.readFile("deployments/stock-list-4663.json");
        address[] memory tokens = list.readAddressArray(".tokens");
        address[] memory feeds = list.readAddressArray(".feeds");
        uint256[] memory ltv = list.readUintArray(".ltvBps");
        require(tokens.length == feeds.length && tokens.length == ltv.length && tokens.length > 0, "bad list");

        o.stock = new StockVault3(
            IMiraiPool(V3Mainnet.POOL), IERC20(V3Mainnet.USDG), IIdentityRegistry(V3Mainnet.REGISTRY), treasury, me
        );
        o.stock.registerIdentity();
        o.stock.setPayout(payout);
        for (uint256 i; i < tokens.length; ++i) {
            o.stock
                .listToken(
                    tokens[i], IAggregatorV3(feeds[i]), uint16(ltv[i]), TokenStatus.Open, V3Mainnet.STOCK_MAX_OUT
                );
        }
        o.stock.transferOwnership(V3Mainnet.GUARD);
        MiraiGuard(V3Mainnet.GUARD).accept(address(o.stock));
    }

    function _funderConfig(MiraiSeatFunder live, address vault) internal view returns (MiraiSeatFunder.Config memory) {
        return MiraiSeatFunder.Config({
            usdg: address(live.usdg()),
            seatVault: vault,
            router: address(live.router()),
            poolFee: live.poolFee(),
            tickSpacing: live.tickSpacing(),
            poolHooks: live.poolHooks(),
            maxChunk: live.maxChunk(),
            minInterval: live.minInterval()
        });
    }

    function _check(Out memory o, address keeper, address payout) internal view {
        IMiraiPool pool = IMiraiPool(V3Mainnet.POOL);
        require(o.market.owner() == V3Mainnet.GUARD && o.market.keeper() == keeper, "market");
        require(o.market.spotPrice() != 0 && o.market.depth() != 0, "market reads");
        require(o.seat.owner() == V3Mainnet.GUARD && o.seat.payout() == payout, "seat handover");
        require(o.seat.operator() == keeper && address(o.seat.seller()) == address(o.seller), "seat config");
        require(pool.isAuthorized(o.seat.sponsorId(), V3Mainnet.SEAT_VAULT), "feeder");
        require(pool.sponsorInfo(o.seat.sponsorId()).maxTerm == 1, "seat lock");
        require(pool.sponsorInfo(o.seat.sponsorId()).hook == address(o.seat), "seat hook");
        require(o.stock.owner() == V3Mainnet.GUARD && o.stock.payout() == payout, "stock handover");
        require(pool.sponsorInfo(o.stock.sponsorId()).maxTerm == 1, "stock lock");
        require(pool.sponsorInfo(o.stock.sponsorId()).hook == address(o.stock), "stock hook");
        require(o.stockFunder.owner() == V3Mainnet.GUARD, "funder owner");
        require(address(o.stockFunder.seatVault()) == address(o.stock), "funder vault");
    }

    function _write(Out memory o) internal {
        console2.log("SeatMarket     ", address(o.market));
        console2.log("SeatSeller     ", address(o.seller));
        console2.log("SeatVault2     ", address(o.seat), o.seat.sponsorId());
        console2.log("StockVault3    ", address(o.stock), o.stock.sponsorId());
        console2.log("stock funder   ", address(o.stockFunder));
        console2.log("NoPriceOracle  ", address(o.noPrice));
        string memory j = "v3";
        j.serialize("seatMarket", address(o.market));
        j.serialize("seatSeller", address(o.seller));
        j.serialize("seatVault2", address(o.seat));
        j.serialize("seatSponsorId", o.seat.sponsorId());
        j.serialize("stockVault3", address(o.stock));
        j.serialize("stockSponsorId", o.stock.sponsorId());
        j.serialize("stockFunder3", address(o.stockFunder));
        j.serialize("noPriceOracle", address(o.noPrice));
        string memory file = vm.envOr("V3_OUT", string("deployments/vaultsv3-4663.json"));
        vm.writeJson(j.serialize("owner", address(V3Mainnet.GUARD)), file);
    }
}
