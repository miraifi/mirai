// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Params, SponsorView} from "../../../src/MiraiTypes.sol";
import {TokenSeatVault} from "../../../src/v2/gov/TokenSeatVault.sol";
import {EthosLane} from "../../../src/v2/gov/EthosLane.sol";

import {GovTestBase} from "./GovTestBase.sol";
import {StewardHandler, SeatHandler, LaneHandler} from "./handlers/GovHandlers.sol";

/// @notice Steward invariants.
///   S1 policy  : the pool's parameters are always inside the steward's compiled policy
///   S2 guardian: while a guardian pause runs or the owner has halted, the pool is paused; the guardian never ends
///                a pause by any call
///   S3 keep    : the steward owns the pool, and no sweep or reserve withdrawal ever leaves the reserve under its keep
contract StewardInvariantTest is GovTestBase {
    StewardHandler internal handler;

    function setUp() public override {
        super.setUp();
        _deposit(lender, 5_000e6);
        handler = new StewardHandler(steward, pool, usdg, address(timelock), guardian);
        bytes4[] memory selectors = new bytes4[](16);
        selectors[0] = StewardHandler.setParams.selector;
        selectors[1] = StewardHandler.setParams.selector;
        selectors[2] = StewardHandler.setParams.selector;
        selectors[3] = StewardHandler.guardianPause.selector;
        selectors[4] = StewardHandler.guardianTriesToUnpause.selector;
        selectors[5] = StewardHandler.guardianTriesToUnpause.selector;
        selectors[6] = StewardHandler.anyoneSyncs.selector;
        selectors[7] = StewardHandler.timelockHalts.selector;
        selectors[8] = StewardHandler.timelockLifts.selector;
        selectors[9] = StewardHandler.warp.selector;
        selectors[10] = StewardHandler.fundReserve.selector;
        selectors[11] = StewardHandler.deposit.selector;
        selectors[12] = StewardHandler.withdraw.selector;
        selectors[13] = StewardHandler.sweep.selector;
        selectors[14] = StewardHandler.withdrawReserve.selector;
        selectors[15] = StewardHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_S1_paramsAlwaysInsidePolicy() public view {
        Params memory p = pool.getParams();
        steward.checkParams(p);
        assertEq(p.keeperBounty, 0);
        assertLe(p.feeBps, steward.MAX_FEE_BPS());
        assertGe(10_000 - uint256(p.sponsorFeeBps) - p.protocolFeeBps, steward.MIN_LENDER_FEE_BPS());
    }

    function invariant_S2_guardianNeverUnpauses() public view {
        assertFalse(handler.ghostGuardianUnpaused(), "the guardian ended a pause");
        if (steward.guardianPauseActive() || steward.halted()) assertTrue(pool.paused(), "pool not paused");
    }

    function invariant_S3_ownershipAndKeep() public view {
        assertEq(pool.owner(), address(steward));
        assertFalse(handler.ghostKeepBroken(), "reserve left under its keep");
        assertEq(pool.totalBadDebt(), 0);
    }
}

/// @notice Token seat vault invariants.
///   V1 backing : the vault root's USDG backing always covers every open line and locked fee
///   V2 tokens  : the vault holds exactly the tokens its seats record; nothing is stranded or double counted
///   V3 bounds  : the root never vouches over its cap; lenders never lose (no bad debt, the share price never falls);
///                every due repay and eligible default goes through
contract SeatVaultInvariantTest is GovTestBase {
    SeatHandler internal handler;

    function setUp() public override {
        super.setUp();
        _deposit(lender, 20_000e6);
        _fundSeatVault(3_000e6);
        TokenSeatVault.SeatParams memory sp = vault.seatParams();
        sp.ownerCooldown = 0; // let the handler open many seats
        vm.prank(address(timelock));
        vault.setSeatParams(sp);
        handler = new SeatHandler(pool, vault, usdg, mirai, registry, oracle, vaultId);
        handler.init();
        bytes4[] memory selectors = new bytes4[](18);
        selectors[0] = SeatHandler.open.selector;
        selectors[1] = SeatHandler.open.selector;
        selectors[2] = SeatHandler.open.selector;
        selectors[3] = SeatHandler.addStake.selector;
        selectors[4] = SeatHandler.raise.selector;
        selectors[5] = SeatHandler.withdrawExcess.selector;
        selectors[6] = SeatHandler.close.selector;
        selectors[7] = SeatHandler.sell.selector;
        selectors[8] = SeatHandler.borrow.selector;
        selectors[9] = SeatHandler.borrow.selector;
        selectors[10] = SeatHandler.repay.selector;
        selectors[11] = SeatHandler.markDefault.selector;
        selectors[12] = SeatHandler.expire.selector;
        selectors[13] = SeatHandler.refresh.selector;
        selectors[14] = SeatHandler.resize.selector;
        selectors[15] = SeatHandler.warp.selector;
        selectors[16] = SeatHandler.borrow.selector;
        selectors[17] = SeatHandler.repay.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_V1_backingCoversOpenLines() public view {
        SponsorView memory si = pool.sponsorInfo(vaultId);
        // 2 units of rounding, as in the pool's own exposure invariant
        assertGe(si.backing + 2, si.delegatedOut + si.feeLocked, "vault lines not fully backed in USDG");
    }

    function invariant_V2_tokensAccounted() public view {
        uint256 sum;
        uint256 open;
        uint256 n = handler.agentCount();
        for (uint256 i; i < n; i++) {
            TokenSeatVault.Seat memory s = vault.seats(handler.agents(i));
            if (s.owner != address(0)) {
                sum += s.staked;
                open++;
            }
        }
        assertEq(sum, vault.totalStaked(), "seat stakes do not add up");
        assertEq(open, vault.openSeats(), "open seat count");
        assertEq(mirai.balanceOf(address(vault)), vault.totalStaked(), "vault token balance");
    }

    function invariant_V3_capsAndLenders() public view {
        assertLe(pool.sponsorInfo(vaultId).delegatedOut, vault.seatParams().vouchCap);
        assertEq(pool.totalBadDebt(), 0);
        assertFalse(handler.ghostPriceFell(), "share price fell");
        assertFalse(handler.ghostStuck(), "a repay or default was stuck");
        assertEq(vault.defaultsProcessed(), pool.sponsorInfo(vaultId).childrenDefaulted);
    }
}

/// @notice Ethos lane invariants.
///   E1 caps    : no epoch ever opens more than maxLinesPerEpoch lines and the lane never vouches over maxOutstanding
///   E2 backing : the lane root's backing covers its lines; every default is processed by the hook
contract EthosLaneInvariantTest is GovTestBase {
    LaneHandler internal handler;

    function setUp() public override {
        super.setUp();
        _deposit(lender, 10_000e6);
        _fundLane(400e6);
        EthosLane.LaneParams memory lp = lane.laneParams();
        lp.maxOutstanding = 300e6;
        lp.breakerLoss = 1_000_000e6; // keep the lane open so the caps are what bind
        vm.prank(address(timelock));
        lane.setLaneParams(lp);
        handler = new LaneHandler(pool, lane, usdg, registry, laneId, attesterPk);
        bytes4[] memory selectors = new bytes4[](10);
        selectors[0] = LaneHandler.open.selector;
        selectors[1] = LaneHandler.open.selector;
        selectors[2] = LaneHandler.open.selector;
        selectors[3] = LaneHandler.borrow.selector;
        selectors[4] = LaneHandler.repay.selector;
        selectors[5] = LaneHandler.markDefault.selector;
        selectors[6] = LaneHandler.reclaim.selector;
        selectors[7] = LaneHandler.sell.selector;
        selectors[8] = LaneHandler.warp.selector;
        selectors[9] = LaneHandler.borrow.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_E1_caps() public view {
        EthosLane.LaneParams memory lp = lane.laneParams();
        assertLe(handler.ghostMaxLinesInAnEpoch(), lp.maxLinesPerEpoch, "epoch cap exceeded");
        assertLe(pool.sponsorInfo(laneId).delegatedOut, lp.maxOutstanding, "outstanding cap exceeded");
    }

    function invariant_E2_backingAndDefaults() public view {
        SponsorView memory si = pool.sponsorInfo(laneId);
        assertGe(si.backing + 2, si.delegatedOut + si.feeLocked);
        assertEq(lane.defaultsProcessed(), si.childrenDefaulted);
        assertEq(pool.totalBadDebt(), 0);
    }
}
