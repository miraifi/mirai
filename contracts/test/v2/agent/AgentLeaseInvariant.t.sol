// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {AgentLease} from "../../../src/v2/agent/AgentLease.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {MockRegistry} from "../../mocks/MockRegistry.sol";
import {FreezableUSDG} from "./mocks/FreezableUSDG.sol";

/// @notice Random rents, claims, renter loans, settlements, ends (by anyone), repays, defaults, freezes and relists.
contract AgentLeaseHandler is Test {
    MiraiPool internal pool;
    AgentLease internal lease;
    FreezableUSDG internal usdg;
    MockRegistry internal registry;
    uint256 internal agent;
    address internal owner_;
    address[2] internal renters;

    uint256[] public loanIds;
    uint256 public ends;

    function loanCount() external view returns (uint256) {
        return loanIds.length;
    }

    constructor(
        MiraiPool pool_,
        AgentLease lease_,
        FreezableUSDG usdg_,
        MockRegistry registry_,
        uint256 agent_,
        address owner__
    ) {
        pool = pool_;
        lease = lease_;
        usdg = usdg_;
        registry = registry_;
        agent = agent_;
        owner_ = owner__;
        renters = [address(0x5001), address(0x5002)];
        for (uint256 i; i < 2; ++i) {
            usdg.mint(renters[i], 1_000_000e6);
            vm.prank(renters[i]);
            usdg.approve(address(lease), type(uint256).max);
        }
    }

    function rent(uint256 who, uint256 days_) external {
        vm.prank(renters[who % 2]);
        try lease.rent(agent, bound(days_, 2, 4), type(uint256).max) {} catch {}
    }

    function claim() external {
        try lease.claimRent(agent) {} catch {}
    }

    function leaseBorrow(uint256 amount, uint256 term) external {
        address r = lease.leaseOf(agent).renter;
        if (r == address(0)) return;
        uint256 end_ = lease.userExpires(agent);
        if (end_ < block.timestamp + 1 days) return;
        term = bound(term, 1 days, end_ - block.timestamp);
        vm.prank(r);
        try lease.leaseBorrow(agent, bound(amount, 5e6, 120e6), uint64(term), r, type(uint256).max)
        returns (uint256 id) {
            loanIds.push(id);
        } catch {}
    }

    function settle(uint256 seed) external {
        if (loanIds.length == 0) return;
        try lease.settleLoan(agent, loanIds[seed % loanIds.length]) {} catch {}
    }

    function end(uint256 seed) external {
        address r = lease.leaseOf(agent).renter;
        uint256 k = seed % 3;
        address caller = k == 0 ? r : (k == 1 ? owner_ : address(0xCAFE));
        vm.prank(caller);
        try lease.endLease(agent) {
            ends += 1;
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

    /// @dev Rare on purpose: a default blocks the agent for the rest of the run.
    function markDefault(uint256 seed) external {
        if (loanIds.length == 0 || seed % 8 != 0) return;
        try pool.markDefault(loanIds[seed % loanIds.length]) {} catch {}
    }

    /// @dev Mostly unfreezes, so a frozen renter does not stall the whole run.
    function freeze(uint256 seed, bool on) external {
        usdg.freeze(renters[seed % 2], on && seed % 4 == 0);
    }

    function withdraw(uint256 seed) external {
        address a = seed % 3 == 2 ? owner_ : renters[seed % 2];
        if (usdg.frozen(a)) return;
        try lease.withdraw(a) {} catch {}
    }

    function relist() external {
        if (registry.ownerOf(agent) != owner_) return;
        vm.startPrank(owner_);
        registry.approve(address(lease), agent);
        try lease.list(
            agent,
            AgentLease.Terms({
                dayPrice: uint96(5e6),
                minDays: 1,
                maxDays: 10,
                expiry: uint64(block.timestamp + 60 days),
                renter: address(0),
                borrowCap: uint96(200e6)
            })
        ) {} catch {}
        vm.stopPrank();
    }

    function delist(uint256 seed) external {
        if (seed % 4 != 0) return;
        vm.prank(owner_);
        try lease.delist(agent) {} catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 1 days));
    }
}

contract AgentLeaseInvariantTest is AgentTestBase {
    /// @dev Shown with -vv: how much each run exercised.
    function afterInvariant() public {
        console2.log("ends", handler.ends(), "renter loans", handler.loanCount());
    }

    AgentLeaseHandler internal handler;
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        agent = _agentWithLine(alicePk, 1_000 * USD);
        handler = new AgentLeaseHandler(pool, lease, usdg, registry, agent, alice);
        handler.relist();
        targetContract(address(handler));
    }

    /// @dev The lease holds exactly the unpaid rent and the deposit of the running lease, plus what is owed.
    function invariant_balanceIsExactlyRentDepositAndOwed() public view {
        AgentLease.Lease memory s = lease.leaseOf(agent);
        uint256 expected = lease.totalOwed();
        if (s.renter != address(0)) {
            expected += (uint256(s.days_) - s.paidDays) * uint256(s.dayPrice) + s.deposit;
        }
        assertEq(usdg.balanceOf(address(lease)), expected);
    }

    function invariant_renterDuesNeverPassTheDeposit() public view {
        AgentLease.Lease memory s = lease.leaseOf(agent);
        assertLe(s.openDue, s.deposit);
        assertLe(s.deposit, s.borrowCap);
    }

    /// @dev Outside a running lease, the agent never carries an open MIRAI loan.
    function invariant_noOpenLoanWithoutALease() public view {
        if (lease.leaseOf(agent).renter == address(0)) {
            assertEq(pool.agentRecord(agent).openLoans, 0);
            assertEq(lease.userOf(agent), address(0));
        }
    }

    /// @dev The NFT is either with its owner (no listing) or escrowed here (listed).
    function invariant_escrowMatchesTheListing() public view {
        address held = registry.ownerOf(agent);
        if (lease.escrowedOwnerOf(agent) == address(0)) {
            assertEq(held, alice);
            assertEq(lease.leaseOf(agent).renter, address(0));
        } else {
            assertEq(held, address(lease));
            assertEq(lease.escrowedOwnerOf(agent), alice);
        }
    }
}
