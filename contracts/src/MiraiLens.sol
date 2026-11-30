// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {Line, AgentRecord, SponsorView} from "./MiraiTypes.sol";
import {IMiraiPool} from "./interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";

/// @title MiraiLens
/// @notice Read-only views over a MiraiPool: the agent score (0..1000), the credit report it is
///         computed from, and pool-wide statistics. Nobody sets or adjusts a score by hand.
/// @dev score = defaulted ? 0 :
///        min(400, dollarDaysRepaid / $10)
///      + min(200, 20 * qualifiedRepaid)
///      + min(150, delegatedIn / $5)
///      + min(150, 2 * daysEnrolled)
///      - 75 * childrenDefaulted - 10 * lateCount     (floored at 0)
contract MiraiLens {
    uint256 public constant MAX_SCORE = 1000;
    uint256 public constant DOLLAR_DAYS_CAP = 400;
    uint256 public constant QUALIFIED_CAP = 200;
    uint256 public constant BACKING_CAP = 150;
    uint256 public constant AGE_CAP = 150;
    uint256 public constant CHILD_DEFAULT_PENALTY = 75;
    uint256 public constant LATE_PENALTY = 10;

    /// @notice The pool this lens reads.
    IMiraiPool public immutable pool;
    /// @notice The identity registry (for the owner field of a report).
    IIdentityRegistry public immutable registry;

    /// @notice Every input of the score plus the score itself.
    struct Report {
        uint256 agentId;
        address owner;
        bool hasLine;
        uint256 sponsorId;
        uint256 line; // delegatedIn
        uint256 principalOut;
        uint256 available;
        uint256 repaidCount;
        uint256 qualifiedRepaid;
        uint256 dollarDaysRepaid; // USDG base units * days
        uint256 lateCount;
        uint256 openLoans;
        uint256 lastRepaidAt;
        uint256 firstLineAt;
        uint256 daysEnrolled;
        uint256 childrenDefaulted; // defaults of agents this identity vouched as a sponsor
        bool defaulted;
        uint256 ownerDefaults;
        uint256 totalBorrowed;
        uint256 totalRepaid;
        uint256 termDollarDays;
        uint256 termQualified;
        uint256 termBacking;
        uint256 termAge;
        uint256 penalty;
        uint256 score;
    }

    /// @notice Pool-wide statistics.
    struct PoolStats {
        uint256 totalAssets;
        uint256 totalShares;
        uint256 reserve;
        uint256 principalOut;
        uint256 loanCount;
        uint256 defaultCount;
        uint256 repaidCount;
        uint256 totalRepaid;
        uint256 totalLent;
        uint256 liquid;
        uint256 unclaimedSponsorFees;
        uint256 sharePrice;
        uint256 totalBadDebt;
    }

    constructor(IMiraiPool pool_, IIdentityRegistry registry_) {
        pool = pool_;
        registry = registry_;
    }

    /// @notice The agent's score, 0..1000.
    function score(uint256 agentId) external view returns (uint256) {
        return creditReport(agentId).score;
    }

    /// @notice The full report the score is computed from.
    function creditReport(uint256 agentId) public view returns (Report memory rep) {
        AgentRecord memory r = pool.agentRecord(agentId);
        Line memory l = pool.lines(agentId);
        SponsorView memory asSponsor = pool.sponsorInfo(agentId);

        rep.agentId = agentId;
        try registry.ownerOf(agentId) returns (address o) {
            rep.owner = o;
            rep.ownerDefaults = pool.ownerDefaults(o);
        } catch {}
        rep.hasLine = l.active;
        if (l.active) {
            rep.sponsorId = l.sponsorId;
            rep.line = l.delegatedIn;
            rep.principalOut = l.principalOut;
            rep.available = uint256(l.delegatedIn) - l.principalOut;
        }
        rep.repaidCount = r.repaidCount;
        rep.qualifiedRepaid = r.qualifiedRepaid;
        rep.dollarDaysRepaid = r.dollarDaysRepaid;
        rep.lateCount = r.lateCount;
        rep.openLoans = r.openLoans;
        rep.lastRepaidAt = r.lastRepaidAt;
        rep.firstLineAt = r.firstLineAt;
        rep.daysEnrolled = r.firstLineAt == 0 ? 0 : (block.timestamp - r.firstLineAt) / 1 days;
        rep.childrenDefaulted = asSponsor.childrenDefaulted;
        rep.defaulted = r.defaulted;
        rep.totalBorrowed = r.totalBorrowed;
        rep.totalRepaid = r.totalRepaid;

        rep.termDollarDays = Math.min(DOLLAR_DAYS_CAP, rep.dollarDaysRepaid / 10e6);
        rep.termQualified = Math.min(QUALIFIED_CAP, 20 * rep.qualifiedRepaid);
        rep.termBacking = Math.min(BACKING_CAP, rep.line / 5e6);
        rep.termAge = Math.min(AGE_CAP, 2 * rep.daysEnrolled);
        rep.penalty = CHILD_DEFAULT_PENALTY * rep.childrenDefaulted + LATE_PENALTY * rep.lateCount;

        if (!rep.defaulted) {
            uint256 positive = rep.termDollarDays + rep.termQualified + rep.termBacking + rep.termAge;
            rep.score = positive > rep.penalty ? Math.min(MAX_SCORE, positive - rep.penalty) : 0;
        }
    }

    /// @notice Base fee and premium a loan of `amount` for `term` seconds would pay on the agent's line now
    ///         (the pool rounds both up, as here).
    function quoteFee(uint256 agentId, uint256 amount, uint256 term)
        external
        view
        returns (uint256 fee, uint256 premium)
    {
        uint256 feeBps = pool.getParams().feeBps;
        uint256 premiumBps = pool.lines(agentId).premiumBps;
        fee = Math.mulDiv(amount, feeBps * term, 10_000 * 30 days, Math.Rounding.Ceil);
        premium = premiumBps == 0 ? 0 : Math.mulDiv(amount, premiumBps * term, 10_000 * 30 days, Math.Rounding.Ceil);
    }

    /// @notice Pool-wide statistics in one call.
    function poolStats() external view returns (PoolStats memory s) {
        s.totalAssets = pool.totalAssets();
        s.totalShares = pool.totalShares();
        s.reserve = pool.reserve();
        s.principalOut = pool.totalPrincipalOut();
        s.loanCount = pool.loanCount();
        s.defaultCount = pool.defaultCount();
        s.repaidCount = pool.repaidCount();
        s.totalRepaid = pool.totalRepaid();
        s.totalLent = pool.totalLent();
        s.liquid = pool.liquid();
        s.unclaimedSponsorFees = pool.totalSponsorFees();
        s.sharePrice = pool.sharePrice();
        s.totalBadDebt = pool.totalBadDebt();
    }
}
