// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiLens} from "../src/MiraiLens.sol";

contract MiraiLensTest is MiraiTestBase {
    uint256 internal sponsorId;
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        sponsorId = _enroll(sponsorEoa, 2_000 * USD);
        agentId = _register(alice);
    }

    function _loanCycle(uint256 amount, uint64 term, uint256 hold) internal {
        uint256 id = _borrow(alice, agentId, amount, term);
        vm.warp(block.timestamp + hold);
        _repay(alice, id);
    }

    function test_score_freshAgent_isZero() public view {
        assertEq(lens.score(agentId), 0);
        MiraiLens.Report memory r = lens.creditReport(agentId);
        assertEq(r.owner, alice);
        assertFalse(r.hasLine);
        assertEq(r.daysEnrolled, 0);
    }

    /// @dev Reproduces the reference example: 455 $-days, 5 qualified loans, $25 line, 40 days -> 230.
    function test_score_referenceExample() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 25 * USD, 0);
        uint256 start = block.timestamp;
        for (uint256 i; i < 5; i++) {
            _loanCycle(13 * USD, 7 days, 7 days);
        }
        vm.warp(start + 40 days);
        MiraiLens.Report memory r = lens.creditReport(agentId);
        assertEq(r.dollarDaysRepaid, 455 * USD);
        assertEq(r.termDollarDays, 45);
        assertEq(r.qualifiedRepaid, 5);
        assertEq(r.termQualified, 100);
        assertEq(r.termBacking, 5);
        assertEq(r.daysEnrolled, 40);
        assertEq(r.termAge, 80);
        assertEq(r.penalty, 0);
        assertEq(r.score, 230);
        assertEq(lens.score(agentId), 230);
        assertEq(r.repaidCount, 5);
        assertEq(r.totalBorrowed, 65 * USD);
        assertEq(r.totalRepaid, 65 * USD);
        assertEq(r.line, 25 * USD);
        assertEq(r.available, 25 * USD);
        assertEq(r.sponsorId, sponsorId);
    }

    function test_score_allTermsCapped() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 750 * USD, 0);
        for (uint256 i; i < 10; i++) {
            _loanCycle(500 * USD, 30 days, 30 days);
        }
        MiraiLens.Report memory r = lens.creditReport(agentId);
        assertEq(r.termDollarDays, 400);
        assertEq(r.termQualified, 200);
        assertEq(r.termBacking, 150);
        assertEq(r.termAge, 150);
        assertEq(r.score, 900);
    }

    function test_score_shortLoans_notQualified_and_lateCosts10() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 100 * USD, 0);
        _loanCycle(100 * USD, 3 days, 3 days); // 300 $-days -> 30, not qualified
        _loanCycle(100 * USD, 1 days, 2 days); // late; 100 $-days -> 10, not qualified
        MiraiLens.Report memory r = lens.creditReport(agentId);
        assertEq(r.qualifiedRepaid, 0);
        assertEq(r.lateCount, 1);
        assertEq(r.termDollarDays, 40);
        assertEq(r.termBacking, 20);
        assertEq(r.daysEnrolled, 5);
        assertEq(r.penalty, 10);
        assertEq(r.score, 40 + 20 + 10 - 10);
    }

    function test_score_defaultedIsZero() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 100 * USD, 0);
        _loanCycle(50 * USD, 7 days, 7 days);
        assertGt(lens.score(agentId), 0);
        uint256 id = _borrow(alice, agentId, 50 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);
        assertEq(lens.score(agentId), 0);
        MiraiLens.Report memory r = lens.creditReport(agentId);
        assertTrue(r.defaulted);
        assertEq(r.ownerDefaults, 1);
    }

    function test_score_childrenDefaulted_penalizesSponsorIdentity_flooredAtZero() public {
        // the sponsor identity also has a small line of its own as an agent
        uint256 s2 = _enroll(carol, 500 * USD);
        _vouch(sponsorEoa, sponsorId, carolPk, s2, 10 * USD, 0); // 2 backing points
        _vouch(carol, s2, alicePk, agentId, 100 * USD, 0);
        uint256 id = _borrow(alice, agentId, 50 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(id);
        MiraiLens.Report memory r = lens.creditReport(s2);
        assertEq(r.childrenDefaulted, 1);
        assertEq(r.penalty, 75);
        assertEq(r.score, 0, "floored at zero");
    }

    function test_quoteFee() public {
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 100 * USD, 100);
        (uint256 fee, uint256 premium) = lens.quoteFee(agentId, 90 * USD, 30 days);
        assertEq(fee, 900_000);
        assertEq(premium, 900_000);
        (fee, premium) = lens.quoteFee(agentId + 99, 90 * USD, 30 days);
        assertEq(premium, 0);
    }

    function test_poolStats() public {
        _deposit(lender, 1_000 * USD);
        _vouch(sponsorEoa, sponsorId, alicePk, agentId, 300 * USD, 0);
        _loanCycle(100 * USD, 30 days, 10 days);
        uint256 open = _borrow(alice, agentId, 50 * USD, 1 days);
        uint256 bad = _borrow(alice, agentId, 60 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(bad);
        MiraiLens.PoolStats memory s = lens.poolStats();
        assertEq(s.totalAssets, pool.totalAssets());
        assertEq(s.totalShares, pool.totalShares());
        assertEq(s.reserve, 250_000);
        assertEq(s.principalOut, 50 * USD);
        assertEq(s.loanCount, 3);
        assertEq(s.defaultCount, 1);
        assertEq(s.repaidCount, 1);
        assertEq(s.totalRepaid, 100 * USD);
        assertEq(s.totalLent, 210 * USD);
        assertEq(s.liquid, pool.liquid());
        assertEq(s.unclaimedSponsorFees, 250_000);
        assertEq(s.sharePrice, pool.sharePrice());
        assertGt(s.sharePrice, 1e6);
        assertEq(s.totalBadDebt, 0);
        open;
    }
}
