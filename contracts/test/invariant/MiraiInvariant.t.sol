// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPool} from "../../src/MiraiPool.sol";
import {Line, SponsorView} from "../../src/MiraiTypes.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {MockRegistry} from "../mocks/MockRegistry.sol";
import {PoolHandler} from "./PoolHandler.sol";

/// @notice Stateful invariants of the pool.
///   I1 solvency : totalBadDebt == 0 and the share price never falls
///   I2 cash     : USDG balance >= liquid + reserve + unclaimed sponsor fees
///   I3 exposure : for all agents principalOut <= delegatedIn; for all sponsors
///                 delegatedOut (+ feeLocked) <= backing + dust
///   I4 exits    : lenders' whole claim is always liquid, so withdrawals never wait for loans
///   I5 books    : totalShares and totalPrincipalOut equal the sum of their parts
///   I6 liveness : a due repay or an eligible default never reverts
contract MiraiInvariantTest is StdInvariant, Test {
    uint256 internal constant DUST = 2;

    MockUSDG internal usdg;
    MockRegistry internal registry;
    MiraiPool internal pool;
    PoolHandler internal handler;
    address internal admin = makeAddr("admin");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdg = new MockUSDG();
        registry = new MockRegistry();
        pool = new MiraiPool(IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin);
        handler = new PoolHandler(pool, usdg, registry, admin);
        handler.init();

        bytes4[] memory selectors = new bytes4[](20);
        selectors[0] = PoolHandler.deposit.selector;
        selectors[1] = PoolHandler.withdraw.selector;
        selectors[2] = PoolHandler.addStake.selector;
        selectors[3] = PoolHandler.removeStake.selector;
        selectors[4] = PoolHandler.vouch.selector;
        selectors[5] = PoolHandler.vouch.selector;
        selectors[6] = PoolHandler.unvouch.selector;
        selectors[7] = PoolHandler.borrow.selector;
        selectors[8] = PoolHandler.borrow.selector;
        selectors[9] = PoolHandler.borrow.selector;
        selectors[10] = PoolHandler.repay.selector;
        selectors[11] = PoolHandler.repay.selector;
        selectors[12] = PoolHandler.markDefault.selector;
        selectors[13] = PoolHandler.leave.selector;
        selectors[14] = PoolHandler.claimFees.selector;
        selectors[15] = PoolHandler.fundReserve.selector;
        selectors[16] = PoolHandler.warp.selector;
        selectors[17] = PoolHandler.warp.selector;
        selectors[18] = PoolHandler.setParams.selector;
        selectors[19] = PoolHandler.newAgent.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    function invariant_I1_noBadDebt_priceNeverFalls() public view {
        assertEq(pool.totalBadDebt(), 0, "bad debt reached lenders");
        assertFalse(handler.ghostPriceFell(), "share price fell");
        assertGe(pool.sharePrice(), 1e6 - 1, "share price below genesis");
    }

    function invariant_I2_cash() public view {
        assertGe(
            usdg.balanceOf(address(pool)),
            pool.liquid() + pool.reserve() + pool.totalSponsorFees(),
            "USDG balance does not cover liquid + reserve + sponsor fees"
        );
    }

    function invariant_I3_exposure() public view {
        uint256 n = handler.agentCount();
        for (uint256 i; i < n; i++) {
            Line memory l = pool.lines(handler.agentIds(i));
            assertLe(l.principalOut, l.delegatedIn, "agent owes more than its line");
            if (!l.active) assertEq(l.delegatedIn, 0, "inactive line holds delegation");
        }
        uint256 m = handler.sponsorCount();
        for (uint256 i; i < m; i++) {
            SponsorView memory v = pool.sponsorInfo(handler.sponsorIds(i));
            assertLe(v.delegatedOut, v.backing + DUST, "sponsor vouched more than its stake");
            assertLe(v.delegatedOut + v.feeLocked, v.backing + DUST, "stake does not cover lines + locked fees");
        }
    }

    function invariant_I4_withdrawalsNeverWait() public view {
        uint256 lenderShares;
        uint256 k = handler.lenderCount();
        for (uint256 i; i < k; i++) {
            lenderShares += pool.sharesOf(handler.lenders(i));
        }
        assertLe(pool.convertToAssets(lenderShares), pool.liquid() + DUST, "lender claims exceed liquid USDG");
        assertFalse(handler.ghostWithdrawWaited(), "a withdrawal waited for loans");
    }

    function invariant_I5_books() public view {
        uint256 shares;
        uint256 k = handler.lenderCount();
        for (uint256 i; i < k; i++) {
            shares += pool.sharesOf(handler.lenders(i));
        }
        uint256 m = handler.sponsorCount();
        uint256 delegated;
        for (uint256 i; i < m; i++) {
            SponsorView memory v = pool.sponsorInfo(handler.sponsorIds(i));
            shares += v.shares;
            delegated += v.delegatedOut;
        }
        assertEq(shares, pool.totalShares(), "share books do not add up");

        uint256 out;
        uint256 lines;
        uint256 n = handler.agentCount();
        for (uint256 i; i < n; i++) {
            Line memory l = pool.lines(handler.agentIds(i));
            out += l.principalOut;
            lines += l.delegatedIn;
        }
        assertEq(out, pool.totalPrincipalOut(), "principal books do not add up");
        assertEq(lines, delegated, "delegation books do not add up");
    }

    function invariant_I6_liveness() public view {
        assertFalse(handler.ghostStuck(), "a repay or default got stuck");
    }

    /// @dev A trace of what each run exercised (visible with -vv).
    function afterInvariant() external view {
        console2.log("loans", pool.loanCount(), "repaid", pool.repaidCount());
        console2.log("defaults", pool.defaultCount(), "sharePrice", pool.sharePrice());
        console2.log("borrow calls", handler.calls("borrow"), "ok", handler.ok("borrow"));
        uint256 active;
        for (uint256 i; i < handler.agentCount(); i++) {
            if (pool.lines(handler.agentIds(i)).active) active++;
        }
        console2.log("vouch ok", handler.ok("vouch"), "active lines", active);
        console2.log("repay ok", handler.ok("repay"), "default ok", handler.ok("default"));
    }
}
