// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The corrected seat and stock vaults, and how they take over from SeatVault2 and StockVault3.
//
// 1. VaultsFixDeploy: deploy SeatVault2Fix and StockVault3Fix with everything read from the live vaults (market, seller,
//    keeper, payout, treasury, rules, the stock list), the smallest seat line at $5. No identity yet. Both are handed
//    to MiraiGuard (the 48-hour timelock) in the same run. Nothing about the live vaults changes.
// 2. VaultsFixSchedule: queue two batches in the timelock. Each new vault takes the identity of the vault it replaces
//    (the live vault makes it an operator of that identity in the pool, then the new vault uses it), and the live
//    vault stops opening anything new under it: SeatVault2 gets a zero weekly room, StockVault3 closes every token.
//    The USDG already staked under the identities stays where it is and is lent by the new vaults; the contracts that
//    fund the live vaults keep funding the same identities, so their money lands behind the new vaults.
// 3. VaultsFixExecute: 48 hours later, run both batches. It first checks that the live vaults have nothing open.
//
// Dry run:   forge script script/VaultsFix.s.sol:<contract> --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {SeatVault2} from "../src/v3/SeatVault2.sol";
import {SeatVault2Fix} from "../src/v3/SeatVault2Fix.sol";
import {StockVault3} from "../src/v3/StockVault3.sol";
import {StockVault3Fix} from "../src/v3/StockVault3Fix.sol";
import {Rules, Totals} from "../src/v3/SeatTypes.sol";
import {TokenStatus, VaultRules} from "../src/v3/StockTypes.sol";
import {SponsorBase} from "../src/base/SponsorBase.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {SponsorView} from "../src/MiraiTypes.sol";

interface IStockTokens {
    function tokens(address token)
        external
        view
        returns (
            IAggregatorV3 feed,
            uint16 ltvBps,
            TokenStatus status,
            uint8 tokenDecimals,
            uint8 feedDecimals,
            bool listed,
            uint64 maxOut,
            uint128 multiplier
        );
}

struct FixBatch {
    address[] targets;
    uint256[] values;
    bytes[] payloads;
}

library VaultsFix {
    address internal constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address internal constant TOKEN = 0xaFe7689888198383ede618603B4a828eE7283E89;
    address payable internal constant TIMELOCK = payable(0x9D4823e2Eaf105a3E361f2E1Ae5EB91DA14379cD);
    address payable internal constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    SeatVault2 internal constant SEAT2 = SeatVault2(0xec73B5A132f5A17d9cB393777a52ab910299ae5c);
    StockVault3 internal constant STOCK3 = StockVault3(0x336Bf895688A796ec0FDabD3C5E9dd495f8EbF15);
    uint64 internal constant MIN_LINE = 5e6;
    bytes32 internal constant SEAT_SALT = keccak256("MIRAI: corrected seat vault takes over");
    bytes32 internal constant STOCK_SALT = keccak256("MIRAI: corrected stock vault takes over");

    struct Out {
        SeatVault2Fix seat;
        StockVault3Fix stock;
    }

    // ---------------------------------------------------------------------------------------------
    // Deploy
    // ---------------------------------------------------------------------------------------------

    function seatRules() internal view returns (Rules memory r) {
        r = SEAT2.rules();
        r.minOpenLine = MIN_LINE;
    }

    /// @dev `me` owns both while they are configured, then MiraiGuard does.
    function deploy(address me, address[] memory tokens) internal returns (Out memory o) {
        o.seat = new SeatVault2Fix(
            IMiraiPool(POOL),
            IERC20(USDG),
            IIdentityRegistry(REGISTRY),
            IERC20(TOKEN),
            SEAT2.market(),
            SEAT2.operator(),
            me
        );
        o.seat.setPayout(SEAT2.payout());
        o.seat.setSeller(SEAT2.seller());
        o.seat.setRules(seatRules());
        o.seat.transferOwnership(GUARD);
        MiraiGuard(GUARD).accept(address(o.seat));

        o.stock = new StockVault3Fix(
            IMiraiPool(POOL), IERC20(USDG), IIdentityRegistry(REGISTRY), STOCK3.treasury(), me
        );
        o.stock.setPayout(STOCK3.payout());
        o.stock.setVaultRules(STOCK3.vaultRules());
        for (uint256 i; i < tokens.length; ++i) {
            (IAggregatorV3 feed, uint16 ltv, TokenStatus st,,, bool listed, uint64 maxOut,) =
                IStockTokens(address(STOCK3)).tokens(tokens[i]);
            require(listed, "token not listed on StockVault3");
            o.stock.listToken(tokens[i], feed, ltv, st, maxOut);
        }
        o.stock.transferOwnership(GUARD);
        MiraiGuard(GUARD).accept(address(o.stock));
    }

    /// @dev The new vaults are the live ones in every setting but the $5 line, owned by the guard, without identity.
    function checkDeployed(Out memory o, address[] memory tokens) internal view {
        require(o.seat.owner() == GUARD && o.stock.owner() == GUARD, "owner");
        require(!o.seat.hasSponsorId() && !o.stock.hasSponsorId(), "no identity yet");
        require(o.seat.payout() == SEAT2.payout() && o.stock.payout() == STOCK3.payout(), "payout");
        require(address(o.seat.market()) == address(SEAT2.market()), "market");
        require(address(o.seat.seller()) == address(SEAT2.seller()), "seller");
        require(o.seat.operator() == SEAT2.operator(), "keeper");
        require(keccak256(abi.encode(o.seat.rules())) == keccak256(abi.encode(seatRules())), "seat rules");
        require(o.seat.rules().minOpenLine == MIN_LINE, "$5 line");
        require(o.stock.treasury() == STOCK3.treasury(), "treasury");
        require(keccak256(abi.encode(o.stock.vaultRules())) == keccak256(abi.encode(STOCK3.vaultRules())), "stock rules");
        for (uint256 i; i < tokens.length; ++i) {
            (IAggregatorV3 f, uint16 l, TokenStatus s,,,, uint64 m,) = IStockTokens(address(STOCK3)).tokens(tokens[i]);
            (IAggregatorV3 f2, uint16 l2, TokenStatus s2,,, bool listed2, uint64 m2,) =
                IStockTokens(address(o.stock)).tokens(tokens[i]);
            require(listed2 && f == f2 && l == l2 && s == s2 && m == m2, "stock token");
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Take over
    // ---------------------------------------------------------------------------------------------

    function _viaGuard(address target, bytes memory data) private pure returns (bytes memory) {
        return abi.encodeCall(MiraiGuard.execute, (target, 0, data));
    }

    function _empty(uint256 n) private pure returns (FixBatch memory b) {
        b.targets = new address[](n);
        b.values = new uint256[](n);
        b.payloads = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            b.targets[i] = GUARD;
        }
    }

    /// @dev The seat rules SeatVault2 keeps after the take-over: as now, with no room for a new line or a raise.
    function closedSeatRules() internal view returns (Rules memory r) {
        r = seatRules();
        r.weekOpen = 0;
        r.weekRaise = 0;
    }

    function seatBatch(Out memory o) internal view returns (FixBatch memory b) {
        uint256 id = SEAT2.sponsorId();
        b = _empty(3);
        b.payloads[0] = _viaGuard(address(SEAT2), abi.encodeCall(SeatVault2.setFeeder, (address(o.seat), true)));
        b.payloads[1] = _viaGuard(address(o.seat), abi.encodeCall(SponsorBase.setSponsorId, (id)));
        b.payloads[2] = _viaGuard(address(SEAT2), abi.encodeCall(SeatVault2.setRules, (closedSeatRules())));
    }

    function stockBatch(Out memory o, address[] memory tokens) internal view returns (FixBatch memory b) {
        uint256 id = STOCK3.sponsorId();
        b = _empty(2 + tokens.length);
        b.payloads[0] = _viaGuard(address(STOCK3), abi.encodeCall(StockVault3.setFeeder, (address(o.stock), true)));
        b.payloads[1] = _viaGuard(address(o.stock), abi.encodeCall(SponsorBase.setSponsorId, (id)));
        for (uint256 i; i < tokens.length; ++i) {
            b.payloads[2 + i] = _viaGuard(
                address(STOCK3), abi.encodeCall(StockVault3.setTokenStatus, (tokens[i], TokenStatus.Closed))
            );
        }
    }

    /// @dev Under a shared identity a book or position left open in the live vault would mix with the new vault's
    ///      (its defaults would reach the new vault's hook). Run the take-over only while both have nothing open.
    function requireNothingOpen() internal view {
        Totals memory t = SEAT2.totals();
        require(t.staked == 0 && t.principalOut == 0, "SeatVault2 has an open book: wait until it closes");
        SponsorView memory s = IMiraiPool(POOL).sponsorInfo(SEAT2.sponsorId());
        require(s.delegatedOut == 0, "a seat line is open under the identity");
        // Stock: only an open loan blocks (every open loan locks a fee of at least 1 wei). An unused line left on StockVault3
        // is harmless once its tokens are closed, and anyone can open a $5 one, so it must not be able to hold the move up.
        SponsorView memory k = IMiraiPool(POOL).sponsorInfo(STOCK3.sponsorId());
        require(k.feeLocked == 0, "a stock loan is open under the identity");
    }

    /// @dev After the take-over: each identity is locked and answers to the new vault; the live vaults open nothing.
    function checkTakenOver(Out memory o, address[] memory tokens) internal view {
        IMiraiPool pool = IMiraiPool(POOL);
        uint256 seatId = SEAT2.sponsorId();
        uint256 stockId = STOCK3.sponsorId();
        require(o.seat.sponsorId() == seatId && o.stock.sponsorId() == stockId, "identity");
        require(pool.sponsorInfo(seatId).hook == address(o.seat) && pool.sponsorInfo(seatId).maxTerm == 1, "seat lock");
        require(pool.sponsorInfo(stockId).hook == address(o.stock) && pool.sponsorInfo(stockId).maxTerm == 1, "stock lock");
        require(SEAT2.rules().weekOpen == 0 && SEAT2.rules().weekRaise == 0, "SeatVault2 still opens");
        for (uint256 i; i < tokens.length; ++i) {
            (,, TokenStatus s,,,,,) = IStockTokens(address(STOCK3)).tokens(tokens[i]);
            require(s == TokenStatus.Closed, "StockVault3 still opens");
        }
    }
}

abstract contract VaultsFixScript is Script {
    using stdJson for string;

    function _out() internal view returns (string memory) {
        return vm.envOr("FIX_OUT", string("deployments/vaultsfix-4663.json"));
    }

    function _tokens() internal view returns (address[] memory) {
        return vm.readFile("deployments/stock-list-4663.json").readAddressArray(".tokens");
    }

    function _deployed() internal view returns (VaultsFix.Out memory o) {
        string memory j = vm.readFile(_out());
        o.seat = SeatVault2Fix(j.readAddress(".seatVault2Fix"));
        o.stock = StockVault3Fix(j.readAddress(".stockVault3Fix"));
    }
}

contract VaultsFixDeploy is VaultsFixScript {
    using stdJson for string;

    function run() external returns (VaultsFix.Out memory o) {
        require(block.chainid == 4663, "not Robinhood Chain");
        require(!vm.exists(_out()) || vm.envOr("OVERWRITE", false), "already deployed: see the out file");
        address[] memory tokens = _tokens();
        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        o = VaultsFix.deploy(me, tokens);
        vm.stopBroadcast();
        VaultsFix.checkDeployed(o, tokens);

        console2.log("SeatVault2Fix  ", address(o.seat));
        console2.log("StockVault3Fix ", address(o.stock));
        string memory j = "fix";
        j.serialize("seatVault2Fix", address(o.seat));
        j.serialize("stockVault3Fix", address(o.stock));
        j.serialize("seatSponsorId", VaultsFix.SEAT2.sponsorId());
        j.serialize("stockSponsorId", VaultsFix.STOCK3.sponsorId());
        j.serialize("block", block.number);
        vm.writeJson(j.serialize("owner", address(VaultsFix.GUARD)), _out());
    }
}

/// @dev Finish a deploy run that stopped part way while the deployer still owns the stock vault: list what is missing,
///      then hand it to the guard.
contract VaultsFixFinish is VaultsFixScript {
    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        VaultsFix.Out memory o = _deployed();
        address[] memory tokens = _tokens();
        (, address me,) = vm.readCallers();
        require(o.seat.owner() == VaultsFix.GUARD, "seat vault not handed over");
        require(o.stock.owner() == me, "stock vault is not the deployer's");
        vm.startBroadcast();
        for (uint256 i; i < tokens.length; ++i) {
            (,,,,, bool done,,) = IStockTokens(address(o.stock)).tokens(tokens[i]);
            if (done) continue;
            (IAggregatorV3 feed, uint16 ltv, TokenStatus st,,,,uint64 maxOut,) =
                IStockTokens(address(VaultsFix.STOCK3)).tokens(tokens[i]);
            o.stock.listToken(tokens[i], feed, ltv, st, maxOut);
        }
        o.stock.transferOwnership(VaultsFix.GUARD);
        MiraiGuard(VaultsFix.GUARD).accept(address(o.stock));
        vm.stopBroadcast();
        VaultsFix.checkDeployed(o, tokens);
        console2.log("deployed and handed over");
    }
}

contract VaultsFixSchedule is VaultsFixScript {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(VaultsFix.TIMELOCK);
        VaultsFix.Out memory o = _deployed();
        address[] memory tokens = _tokens();
        VaultsFix.checkDeployed(o, tokens);
        FixBatch memory s = VaultsFix.seatBatch(o);
        FixBatch memory k = VaultsFix.stockBatch(o, tokens);
        uint256 delay = tl.getMinDelay();

        vm.startBroadcast();
        tl.scheduleBatch(s.targets, s.values, s.payloads, bytes32(0), VaultsFix.SEAT_SALT, delay);
        tl.scheduleBatch(k.targets, k.values, k.payloads, bytes32(0), VaultsFix.STOCK_SALT, delay);
        vm.stopBroadcast();

        bytes32 seatOp = tl.hashOperationBatch(s.targets, s.values, s.payloads, bytes32(0), VaultsFix.SEAT_SALT);
        bytes32 stockOp = tl.hashOperationBatch(k.targets, k.values, k.payloads, bytes32(0), VaultsFix.STOCK_SALT);
        require(tl.isOperationPending(seatOp) && tl.isOperationPending(stockOp), "not scheduled");
        console2.logBytes32(seatOp);
        console2.logBytes32(stockOp);
        console2.log("ready at (unix) ", tl.getTimestamp(seatOp));
        string memory f = vm.envOr("FIX_OPS", string("deployments/vaultsfix-ops-4663.json"));
        string memory j = "fixops";
        j.serialize("seatOp", seatOp);
        j.serialize("stockOp", stockOp);
        j.serialize("seatPayloads", s.payloads);
        j.serialize("stockPayloads", k.payloads);
        vm.writeJson(j.serialize("readyAt", tl.getTimestamp(seatOp)), f);
    }
}

contract VaultsFixExecute is VaultsFixScript {
    using stdJson for string;

    function run() external {
        require(block.chainid == 4663, "not Robinhood Chain");
        TimelockController tl = TimelockController(VaultsFix.TIMELOCK);
        string memory ops = vm.readFile(vm.envOr("FIX_OPS", string("deployments/vaultsfix-ops-4663.json")));
        VaultsFix.Out memory o = _deployed();
        address[] memory tokens = _tokens();
        FixBatch memory s = VaultsFix.seatBatch(o);
        FixBatch memory k = VaultsFix.stockBatch(o, tokens);
        // the batches are rebuilt from the chain; the queued ones were built from the rules of that time
        s.payloads = ops.readBytesArray(".seatPayloads");
        k.payloads = ops.readBytesArray(".stockPayloads");
        require(
            tl.hashOperationBatch(s.targets, s.values, s.payloads, bytes32(0), VaultsFix.SEAT_SALT)
                == ops.readBytes32(".seatOp"),
            "seat op"
        );
        require(
            tl.hashOperationBatch(k.targets, k.values, k.payloads, bytes32(0), VaultsFix.STOCK_SALT)
                == ops.readBytes32(".stockOp"),
            "stock op"
        );
        VaultsFix.requireNothingOpen();

        vm.startBroadcast();
        tl.executeBatch(s.targets, s.values, s.payloads, bytes32(0), VaultsFix.SEAT_SALT);
        tl.executeBatch(k.targets, k.values, k.payloads, bytes32(0), VaultsFix.STOCK_SALT);
        vm.stopBroadcast();

        VaultsFix.checkTakenOver(o, tokens);
        console2.log("taken over: seat id / stock id", o.seat.sponsorId(), o.stock.sponsorId());
    }
}
