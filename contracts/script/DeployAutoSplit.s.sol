// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// MiraiAutoSplit on Robinhood Chain: every creator-fee claim split at once, with nobody pressing Send:
//   20% seat funder (staking)   10% stock funder   10% buy and burn $MIRAI   10% GPU wallet   50% team
// It has nothing to set afterwards; its owner (the guard, so the 48-hour timelock) can only announce, cancel and,
// 30 days after announcing, carry out a move of the creator fee role. It does not hold the role when deployed: the
// live splitter hands it over through announceExit, 30 days, executeExit (script/AutoSplitExit.s.sol).
//
// Dry run:   forge script script/DeployAutoSplit.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --slow --private-key <deployer key>; writes deployments/autosplit-4663.json

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {MiraiAutoSplit} from "../src/buyback/MiraiAutoSplit.sol";
import {MiraiFeeSplitter} from "../src/buyback/MiraiFeeSplitter.sol";
import {MiraiDailySplit} from "../src/buyback/MiraiDailySplit.sol";
import {MiraiPoolPrice} from "../src/buyback/MiraiPoolPrice.sol";
import {FeeMainnet} from "./DeployFeeEngine.s.sol";

interface IStockFunderView {
    function seatVault() external view returns (address);
}

library AutoSplitMainnet {
    address payable internal constant OLD_SPLITTER = payable(0xf2a670a722406775E8d1017DDA76077BBbc55C78);
    address payable internal constant DAILY_SPLIT = payable(0x0cE057be7A2510Cff29B19de780bEcA594B04931);
    address internal constant FACTORY = 0x134216dE473810945cD63d6c874e7a5c42E64ced;
    address internal constant ESCROW = 0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    bytes32 internal constant POOL_ID = 0x6f68996786d55b218b2816dddffcaec4af82cf7be4867637ce17f2f501d0f630;
    address payable internal constant SEAT_FUNDER = payable(0xE6DFaDaDDfD0f1fE94A412573D975B986C2CCbAD);
    address payable internal constant STOCK_FUNDER = payable(0x16aDDF14CD6548ae2612034E19ea54DeCd00aBfB);
    address internal constant STOCK_VAULT = 0x336Bf895688A796ec0FDabD3C5E9dd495f8EbF15;
    address payable internal constant GPU_WALLET = payable(0x3E91C5dEf00e7AfE0e41A81569a24f996bFf2E02);
    address payable internal constant TEAM = payable(0xCa79D86D6a616fdfF1F1308CBa482A0fAe08A5f7);

    // the buy: at most 0.05 ETH and 1% of the pool's price per buy, one buy an hour, held when the price is more
    // than 3% above the 30-minute mean or 10% above the 24-hour mean; the pool takes 3% of every buy
    uint256 internal constant MAX_BUY_ETH = 0.05 ether;
    uint256 internal constant BUY_GAP = 1 hours;
    uint32 internal constant LONG_WINDOW = 1 days;
    uint16 internal constant BUY_FEE_BPS = 300;
    uint16 internal constant MAX_SLIPPAGE_BPS = 200;
    uint16 internal constant MAX_IMPACT_BPS = 100;
    uint16 internal constant MAX_ABOVE_SHORT_BPS = 300;
    uint16 internal constant MAX_ABOVE_LONG_BPS = 1_000;

    function config() internal pure returns (MiraiAutoSplit.Config memory) {
        return MiraiAutoSplit.Config({
            token: FeeMainnet.TOKEN,
            factory: FACTORY,
            escrow: ESCROW,
            hook: FeeMainnet.TOKEN_HOOK,
            poolId: POOL_ID,
            poolManager: POOL_MANAGER,
            router: FeeMainnet.ROUTER,
            poolFee: 0,
            tickSpacing: 200,
            priceRef: FeeMainnet.POOL_PRICE,
            staking: SEAT_FUNDER,
            stock: STOCK_FUNDER,
            gpu: GPU_WALLET,
            team: TEAM,
            maxBuyEth: MAX_BUY_ETH,
            buyGap: BUY_GAP,
            longWindow: LONG_WINDOW,
            buyFeeBps: BUY_FEE_BPS,
            maxSlippageBps: MAX_SLIPPAGE_BPS,
            maxImpactBps: MAX_IMPACT_BPS,
            maxAboveShortBps: MAX_ABOVE_SHORT_BPS,
            maxAboveLongBps: MAX_ABOVE_LONG_BPS
        });
    }

    /// @dev The live contracts agree with the addresses above: the same fee ledger, pool and recipients.
    function check() internal view {
        MiraiFeeSplitter old = MiraiFeeSplitter(OLD_SPLITTER);
        require(address(old.escrow()) == ESCROW && address(old.factory()) == FACTORY, "fee ledger");
        require(address(old.hook()) == FeeMainnet.TOKEN_HOOK && old.poolId() == POOL_ID, "pool");
        require(address(old.token()) == FeeMainnet.TOKEN, "token");
        require(old.staking() == SEAT_FUNDER && old.team() == TEAM, "seat funder or team");
        require(old.shareBps() == 2_000, "the staking share is 20%");
        require(old.owner() == FeeMainnet.GUARD, "old splitter owner");
        MiraiDailySplit d = MiraiDailySplit(DAILY_SPLIT);
        require(d.gpuWallet() == GPU_WALLET && d.stockFunder() == STOCK_FUNDER, "daily split recipients");
        require(IStockFunderView(STOCK_FUNDER).seatVault() == STOCK_VAULT, "stock funder");
        require(GPU_WALLET.code.length == 0, "the GPU wallet must be a plain wallet");
        MiraiPoolPrice px = MiraiPoolPrice(FeeMainnet.POOL_PRICE);
        require(px.twapWindow() == 30 minutes && px.poolId() == POOL_ID, "30-minute reference");
        require(address(px.poolManager()) == POOL_MANAGER && px.hook() == FeeMainnet.TOKEN_HOOK, "reference pool");
    }
}

contract DeployAutoSplit is Script {
    using stdJson for string;

    function run() external returns (MiraiAutoSplit a) {
        require(block.chainid == 4663, "not Robinhood Chain");
        AutoSplitMainnet.check();

        vm.startBroadcast();
        a = new MiraiAutoSplit(AutoSplitMainnet.config(), FeeMainnet.GUARD);
        vm.stopBroadcast();

        require(a.owner() == FeeMainnet.GUARD && a.pendingOwner() == address(0), "owner");
        require(a.staking() == AutoSplitMainnet.SEAT_FUNDER && a.stock() == AutoSplitMainnet.STOCK_FUNDER, "wiring");
        require(a.gpu() == AutoSplitMainnet.GPU_WALLET && a.team() == AutoSplitMainnet.TEAM, "wiring");
        require(address(a.escrow()) == AutoSplitMainnet.ESCROW && address(a.factory()) == AutoSplitMainnet.FACTORY, "ledger");
        require(a.exitTo() == address(0) && a.heldForBurn() == 0 && !a.isRecipient(), "fresh");
        (uint160 spot, uint128 liq) = a.poolState();
        require(spot != 0 && liq != 0, "pool unreadable");
        (uint256 day, uint32 window) = a.dayPrice();
        console2.log("MiraiAutoSplit      ", address(a));
        console2.log("owner (guard)       ", a.owner());
        console2.log("max buy now (wei)   ", a.depthCap() < a.maxBuyEth() ? a.depthCap() : a.maxBuyEth());
        console2.log("day mean window (s) ", window, day != 0);
        // a dry run must not leave an address behind that does not exist
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return a;
        string memory j = "autosplit";
        j.serialize("autoSplit", address(a));
        j.serialize("owner", a.owner());
        j.serialize("gpu", a.gpu());
        j.serialize("stock", a.stock());
        vm.writeJson(
            j.serialize("block", block.number), vm.envOr("AUTO_OUT", string("deployments/autosplit-4663.json"))
        );
    }
}
