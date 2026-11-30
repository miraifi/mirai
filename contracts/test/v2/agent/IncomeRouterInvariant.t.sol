// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {IncomeRouter} from "../../../src/v2/agent/IncomeRouter.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {MockRegistry} from "../../mocks/MockRegistry.sol";
import {FreezableUSDG} from "./mocks/FreezableUSDG.sol";

/// @notice Random income, borrows, pokes, settles, hand repays, defaults, seizures, a sale and a buy-back.
contract IncomeRouterHandler is Test {
    MiraiPool internal pool;
    IncomeRouter internal router;
    FreezableUSDG internal usdg;
    MockRegistry internal registry;
    uint256 internal agent;
    address public alice;
    address public bob;
    address public payoutA = address(0xA0A0);
    address public payoutB = address(0xB0B0);
    address public box;

    uint256[] public loanIds;
    uint256 public totalIncome;
    uint256 public totalSeized;
    uint256 public routerRepaid;
    uint256 public violations;

    constructor(
        MiraiPool pool_,
        IncomeRouter router_,
        FreezableUSDG usdg_,
        MockRegistry registry_,
        uint256 agent_,
        address alice_,
        address bob_
    ) {
        pool = pool_;
        router = router_;
        usdg = usdg_;
        registry = registry_;
        agent = agent_;
        alice = alice_;
        bob = bob_;
        box = router.boxOf(agent);
    }

    function income(uint256 amount) external {
        amount = bound(amount, 0, 300e6);
        usdg.mint(box, amount);
        totalIncome += amount;
    }

    function borrow(uint256 amount, uint256 term) external {
        address o = registry.ownerOf(agent);
        vm.prank(o);
        try pool.borrow(agent, bound(amount, 5e6, 150e6), uint64(bound(term, 1 days, 10 days)), o, type(uint256).max)
        returns (uint256 id) {
            loanIds.push(id);
        } catch {}
    }

    function poke() external {
        uint256[] memory open = _open();
        uint256 before = _openDues();
        try router.poke(agent, open) {
            routerRepaid += before - _openDues();
        } catch {}
    }

    function settle(uint256 seed) external {
        address who = seed % 2 == 0 ? alice : bob;
        uint256[] memory open = _open();
        uint256 before = _openDues();
        try router.settle(agent, who, open) {
            routerRepaid += before - _openDues();
        } catch {}
    }

    function repayByHand(uint256 seed) external {
        if (loanIds.length == 0) return;
        uint256 id = loanIds[seed % loanIds.length];
        Loan memory ln = pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        usdg.mint(address(this), due);
        usdg.approve(address(pool), due);
        pool.repay(id, agent, due);
    }

    function markDefault(uint256 seed) external {
        if (loanIds.length == 0) return;
        try pool.markDefault(loanIds[seed % loanIds.length]) {} catch {}
    }

    function seize(uint256 amount) external {
        uint256 bal = usdg.balanceOf(box);
        amount = bound(amount, 0, bal / 4);
        usdg.seize(box, amount);
        totalSeized += amount;
    }

    /// @dev The agent changes hands (alice <-> bob); each new owner sets a plan.
    function transfer(uint256 share) external {
        address from = registry.ownerOf(agent);
        address to = from == alice ? bob : alice;
        vm.prank(from);
        registry.transferFrom(from, to, agent);
        vm.prank(to);
        router.enroll(agent, bound(share, 0, 10_000), to == alice ? payoutA : payoutB, 500e6, share % 2 == 0);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 2 days));
    }

    /// @dev Open loans of the agent, ids rising (as the pool created them).
    function _open() internal view returns (uint256[] memory out) {
        uint256 n;
        out = new uint256[](loanIds.length);
        for (uint256 i; i < loanIds.length; ++i) {
            if (pool.loans(loanIds[i]).status == LoanStatus.Open) out[n++] = loanIds[i];
        }
        assembly {
            mstore(out, n)
        }
    }

    function _openDues() internal view returns (uint256 sum) {
        for (uint256 i; i < loanIds.length; ++i) {
            Loan memory ln = pool.loans(loanIds[i]);
            if (ln.status == LoanStatus.Open) sum += uint256(ln.principal) + ln.fee + ln.premium;
        }
    }
}

contract IncomeRouterInvariantTest is AgentTestBase {
    /// @dev Shown with -vv: how much each run exercised.
    function afterInvariant() public {
        console2.log("repaid by router", handler.routerRepaid(), "income", handler.totalIncome());
    }

    IncomeRouterHandler internal handler;
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        agent = _register(alice);
        _vouch(alicePk, agent, 3_000 * USD, 0);
        handler = new IncomeRouterHandler(pool, router, usdg, registry, agent, alice, bob);
        address payoutA = handler.payoutA();
        vm.prank(alice);
        router.enroll(agent, 6_000, payoutA, 500 * USD, false);
        targetContract(address(handler));
    }

    function invariant_routerHoldsNothing() public view {
        assertEq(usdg.balanceOf(address(router)), 0);
        assertEq(usdg.allowance(address(router), address(pool)), 0);
    }

    /// @dev Money that reached the box is still there, went to a payout, repaid a loan, or was seized: nothing else.
    function invariant_boxMoneyLeavesOnlyByTheRules() public view {
        address box = handler.box();
        uint256 out = usdg.balanceOf(box) + usdg.balanceOf(handler.payoutA()) + usdg.balanceOf(handler.payoutB())
            + handler.routerRepaid() + handler.totalSeized();
        assertEq(out, handler.totalIncome());
    }

    function invariant_setAsideNeverExceedsTheBox() public view {
        uint256 total = router.setAsideTotal(agent);
        assertLe(total, usdg.balanceOf(handler.box()));
        assertLe(router.setAsideOf(agent, alice) + router.setAsideOf(agent, bob), total);
    }
}
