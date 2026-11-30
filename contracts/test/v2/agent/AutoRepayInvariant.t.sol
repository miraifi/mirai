// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {AutoRepay} from "../../../src/v2/agent/AutoRepay.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {MockRegistry} from "../../mocks/MockRegistry.sol";
import {FreezableUSDG} from "./mocks/FreezableUSDG.sol";

/// @notice Random borrows (by owners, wallets and a leaked operator), marks, plans, allowances, time and runs.
contract AutoRepayHandler is Test {
    MiraiPool internal pool;
    AutoRepay internal ar;
    FreezableUSDG internal usdg;
    MockRegistry internal registry;

    uint256 public agentA; // owner alice, wallet wA, operator leaked
    uint256 public agentB; // owner bob, declared wallet = bob (the unsafe case)
    address public alice;
    address public bob;
    address public wA;
    address public leaked;

    uint256[] public loanIds;
    uint256 public totalPulled;
    uint256 public totalDueRun;
    uint256 public runs;
    uint256 public violations;

    constructor(
        MiraiPool pool_,
        AutoRepay ar_,
        FreezableUSDG usdg_,
        MockRegistry registry_,
        uint256 a,
        uint256 b,
        address alice_,
        address bob_,
        address wA_,
        address leaked_
    ) {
        pool = pool_;
        ar = ar_;
        usdg = usdg_;
        registry = registry_;
        agentA = a;
        agentB = b;
        alice = alice_;
        bob = bob_;
        wA = wA_;
        leaked = leaked_;
    }

    function loanCount() external view returns (uint256) {
        return loanIds.length;
    }

    function borrow(uint256 agentSeed, uint256 actorSeed, uint256 amount, uint256 term) external {
        bool onA = agentSeed % 2 == 0;
        uint256 agent = onA ? agentA : agentB;
        address actor;
        if (onA) {
            uint256 k = actorSeed % 3;
            actor = k == 0 ? alice : (k == 1 ? wA : leaked);
        } else {
            actor = bob;
        }
        amount = bound(amount, 5e6, 60e6);
        term = bound(term, 1 days, 9 days);
        vm.prank(actor);
        try pool.borrow(agent, amount, uint64(term), actor, type(uint256).max) returns (uint256 id) {
            loanIds.push(id);
        } catch {}
    }

    function cover(uint256 loanSeed) external {
        if (loanIds.length == 0) return;
        uint256 id = loanIds[loanSeed % loanIds.length];
        address o = pool.loans(id).borrowerOwner;
        vm.prank(o);
        try ar.cover(id) {} catch {}
    }

    function setPlans(uint256 seed, uint256 cap, uint256 budget) external {
        // mostly caps that fit every loan here (dues stay under 61 USDG), sometimes caps that do not
        cap = seed % 5 == 0 ? bound(cap, 1e6, 60e6) : bound(cap, 61e6, 200e6);
        budget = bound(budget, cap, 2_000e6);
        bool late = seed % 3 == 0;
        uint256 k = seed % 4;
        if (k == 0) {
            vm.prank(wA);
            try ar.setWalletPlan(agentA, cap, budget, late) {} catch {}
        } else if (k == 1) {
            vm.prank(alice);
            try ar.setOwnerPlan(agentA, cap, budget, late) {} catch {}
        } else if (k == 2) {
            vm.prank(bob);
            try ar.setOwnerPlan(agentB, cap, budget, late) {} catch {}
        } else {
            // the unsafe case must always be refused
            vm.prank(bob);
            try ar.setWalletPlan(agentB, cap, budget, late) {
                violations += 1;
            } catch {}
        }
    }

    function revoke(uint256 seed) external {
        uint256 k = seed % 3;
        if (k == 0) {
            vm.prank(wA);
            try ar.revoke(agentA, AutoRepay.Source.Wallet) {} catch {}
        } else if (k == 1) {
            vm.prank(alice);
            try ar.revoke(agentA, AutoRepay.Source.Owner) {} catch {}
        } else {
            vm.prank(bob);
            try ar.revoke(agentB, AutoRepay.Source.Owner) {} catch {}
        }
    }

    function fund(uint256 seed, uint256 amount, uint256 allowance) external {
        address who = seed % 3 == 0 ? alice : (seed % 3 == 1 ? wA : bob);
        usdg.mint(who, bound(amount, 0, 300e6));
        vm.prank(who);
        usdg.approve(address(ar), allowance % 4 == 0 ? bound(allowance, 0, 100e6) : 10_000e6);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 12 hours));
    }

    function repayByHand(uint256 loanSeed) external {
        if (loanIds.length == 0) return;
        uint256 id = loanIds[loanSeed % loanIds.length];
        Loan memory ln = pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        address payer = address(0xFEE);
        usdg.mint(payer, due);
        vm.startPrank(payer);
        usdg.approve(address(pool), due);
        pool.repay(id, ln.agentId, due);
        vm.stopPrank();
    }

    /// @dev Pick an open loan not yet past due (starting from a random one), move time into its window if it is
    ///      still ahead, then run it.
    function runInWindow(uint256 loanSeed, uint256 offset) external {
        uint256 n = loanIds.length;
        if (n == 0) return;
        uint256 id;
        uint256 first = loanSeed % n;
        for (uint256 i; i < n; ++i) {
            uint256 cand = loanIds[(first + i) % n];
            Loan memory c = pool.loans(cand);
            if (c.status == LoanStatus.Open && block.timestamp <= c.dueAt) {
                id = cand;
                break;
            }
        }
        if (id == 0) return;
        uint256 opens = ar.opensAt(id);
        if (block.timestamp < opens) vm.warp(opens + bound(offset, 0, 5 hours));
        _run(id);
    }

    function run(uint256 loanSeed) external {
        if (loanIds.length == 0) return;
        _run(loanIds[loanSeed % loanIds.length]);
    }

    function _run(uint256 id) internal {
        Loan memory ln = pool.loans(id);
        address owner_ = registry.ownerOf(ln.agentId);
        address wallet = registry.getAgentWallet(ln.agentId);
        uint256 coveredBefore = ar.coveredIn(id);
        uint256 a0 = usdg.balanceOf(alice);
        uint256 w0 = usdg.balanceOf(wA);
        uint256 b0 = usdg.balanceOf(bob);
        try ar.run(id) returns (uint256 due) {
            uint256 pulled = (a0 - usdg.balanceOf(alice)) + (w0 - usdg.balanceOf(wA)) + (b0 - usdg.balanceOf(bob));
            uint256 owed = uint256(ln.principal) + ln.fee + ln.premium;
            totalPulled += pulled;
            totalDueRun += due;
            runs += 1;
            if (pulled != due || due != owed) violations += 1;
            if (pool.loans(id).status != LoanStatus.Repaid) violations += 1;
            // the owner's account paid only for a loan it marked and was taken under it
            uint256 fromOwner = owner_ == alice ? a0 - usdg.balanceOf(alice) : b0 - usdg.balanceOf(bob);
            if (fromOwner != 0 && (coveredBefore == 0 || ln.borrowerOwner != owner_)) violations += 1;
            // a wallet that is the owner never pays under a wallet plan
            if (wallet == owner_ && fromOwner != 0 && coveredBefore == 0) violations += 1;
            // nothing paid before the window opened
            if (block.timestamp < ar.opensAt(id) && due != 0) violations += 1;
        } catch {}
    }
}

contract AutoRepayInvariantTest is AgentTestBase {
    /// @dev Shown with -vv: how much each run exercised.
    function afterInvariant() public {
        console2.log("runs", handler.runs(), "loans", handler.loanCount());
    }

    AutoRepayHandler internal handler;
    uint256 internal agentA;
    uint256 internal agentB;

    function setUp() public override {
        super.setUp();
        address wA = makeAddr("walletA");
        address leaked = makeAddr("leakedOperator");
        agentA = _agentWithLine(alicePk, 5_000 * USD);
        agentB = _agentWithLine(bobPk, 5_000 * USD);
        _setWallet(alice, agentA, wA);
        _setWallet(bob, agentB, bob);
        vm.prank(alice);
        pool.setOperator(agentA, leaked, true);
        handler = new AutoRepayHandler(pool, autoRepay, usdg, registry, agentA, agentB, alice, bob, wA, leaked);
        targetContract(address(handler));
    }

    function invariant_holdsNothing() public view {
        assertEq(usdg.balanceOf(address(autoRepay)), 0);
        assertEq(usdg.allowance(address(autoRepay), address(pool)), 0);
    }

    function invariant_pullsExactlyWhatIsDue() public view {
        assertEq(handler.violations(), 0);
        assertEq(handler.totalPulled(), handler.totalDueRun());
    }

    function invariant_plansStayWithinBudget() public view {
        AutoRepay.Plan memory p = autoRepay.planOf(agentA, AutoRepay.Source.Wallet);
        assertLe(p.spent, p.budget);
        p = autoRepay.planOf(agentA, AutoRepay.Source.Owner);
        assertLe(p.spent, p.budget);
        p = autoRepay.planOf(agentB, AutoRepay.Source.Owner);
        assertLe(p.spent, p.budget);
        assertFalse(autoRepay.planOf(agentB, AutoRepay.Source.Wallet).on);
    }
}
