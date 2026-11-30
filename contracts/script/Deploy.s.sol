// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPool} from "../src/MiraiPool.sol";
import {MiraiLens} from "../src/MiraiLens.sol";
import {InviteBond} from "../src/InviteBond.sol";
import {TreasurySponsor, IInviteBond, IScoreLens} from "../src/TreasurySponsor.sol";
import {StockVault} from "../src/StockVault.sol";
import {SeatVault} from "../src/SeatVault.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";

/// @notice Shared deployment of the MIRAI contracts, wired together.
abstract contract MiraiDeployer is Script {
    struct Core {
        MiraiPool pool;
        MiraiLens lens;
        InviteBond bond;
        TreasurySponsor treasury;
        StockVault stockVault;
        SeatVault seatVault;
    }

    /// @dev Deploys everything with `owner` as owner of every contract. Must run inside a broadcast.
    function _deployCore(address usdg, address registry, address safe, address inviteSigner, address owner)
        internal
        returns (Core memory c)
    {
        IERC20 u = IERC20(usdg);
        IIdentityRegistry r = IIdentityRegistry(registry);
        c.pool = new MiraiPool(u, r, owner);
        IMiraiPool p = IMiraiPool(address(c.pool));
        c.lens = new MiraiLens(p, r);
        c.bond = new InviteBond(p, u, r, safe, owner);
        c.treasury = new TreasurySponsor(
            p, u, r, IInviteBond(address(c.bond)), IScoreLens(address(c.lens)), inviteSigner, owner
        );
        c.stockVault = new StockVault(p, u, r, safe, owner);
        c.seatVault = new SeatVault(p, u, r, owner);
    }

    /// @dev Each sponsor contract registers (and owns) its own ERC-8004 sponsor identity.
    function _registerIdentities(Core memory c) internal {
        c.treasury.registerIdentity();
        c.stockVault.registerIdentity();
        c.seatVault.registerIdentity();
    }

    /// @dev Lock, once, the only wallet the sponsor contracts may ever send unlocked capital or fees to.
    function _lockPayout(Core memory c, address payout) internal {
        c.treasury.setPayout(payout);
        c.stockVault.setPayout(payout);
        c.seatVault.setPayout(payout);
    }

    function _broadcaster() internal view returns (address who) {
        (, who,) = vm.readCallers();
    }

    function _log(Core memory c) internal pure {
        console2.log("MiraiPool       ", address(c.pool));
        console2.log("MiraiLens       ", address(c.lens));
        console2.log("InviteBond      ", address(c.bond));
        console2.log("TreasurySponsor ", address(c.treasury));
        console2.log("StockVault      ", address(c.stockVault));
        console2.log("SeatVault       ", address(c.seatVault));
    }
}

/// @notice Production deployment (Robinhood Chain, chain id 4663).
/// @dev env: REGISTRY, USDG (default: the mainnet addresses), SAFE, INVITE_SIGNER, OWNER (default: the
///      broadcaster), REGISTER_IDENTITIES (default true). If OWNER differs from the broadcaster, ownership
///      is offered to OWNER (Ownable2Step: OWNER must call acceptOwnership on each contract).
///      Example: forge script script/Deploy.s.sol --rpc-url $RPC --sender $ADDR --ledger --broadcast
contract Deploy is MiraiDeployer {
    address internal constant MAINNET_REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address internal constant MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;

    function run() external returns (Core memory c) {
        address registry = vm.envOr("REGISTRY", MAINNET_REGISTRY);
        address usdg = vm.envOr("USDG", MAINNET_USDG);
        uint256 deployBlock = block.number;

        vm.startBroadcast();
        address deployer = _broadcaster();
        address safe = vm.envOr("SAFE", deployer);
        address inviteSigner = vm.envOr("INVITE_SIGNER", deployer);
        address owner = vm.envOr("OWNER", deployer);
        // capital and slashed bonds go to the owner's own wallet, never to the hot deployer key
        address payout = vm.envOr("PAYOUT", safe);
        if (block.chainid == 4663) require(safe != deployer && payout != deployer, "set SAFE (and PAYOUT) to the owner wallet");

        c = _deployCore(usdg, registry, safe, inviteSigner, deployer);
        if (vm.envOr("REGISTER_IDENTITIES", true)) _registerIdentities(c);
        _lockPayout(c, payout);
        if (owner != deployer) {
            c.pool.transferOwnership(owner);
            c.bond.transferOwnership(owner);
            c.treasury.transferOwnership(owner);
            c.stockVault.transferOwnership(owner);
            c.seatVault.transferOwnership(owner);
        }
        vm.stopBroadcast();

        _log(c);
        // a dry run must not leave a deployments file behind
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return c;
        string memory k = "deploy";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", deployBlock);
        vm.serializeAddress(k, "registry", registry);
        vm.serializeAddress(k, "usdg", usdg);
        vm.serializeAddress(k, "safe", safe);
        vm.serializeAddress(k, "payout", payout);
        vm.serializeAddress(k, "inviteSigner", inviteSigner);
        vm.serializeAddress(k, "owner", owner);
        vm.serializeAddress(k, "pool", address(c.pool));
        vm.serializeAddress(k, "lens", address(c.lens));
        vm.serializeAddress(k, "inviteBond", address(c.bond));
        vm.serializeAddress(k, "treasury", address(c.treasury));
        vm.serializeAddress(k, "stockVault", address(c.stockVault));
        string memory json = vm.serializeAddress(k, "seatVault", address(c.seatVault));
        vm.writeJson(json, string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json"));
    }
}
