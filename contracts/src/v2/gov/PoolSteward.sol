// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Params} from "../../MiraiTypes.sol";
import {GuardianPause} from "./GuardianPause.sol";
import {IStewardPool} from "./interfaces/IGovDeps.sol";

/// @title PoolSteward
/// @notice Owner of the deployed MiraiPool, standing between the protocol's TimelockController and the pool.
///
///         Every owner power of the pool is reached only through this contract, and each one is held to a written
///         policy that is compiled in (constants) and that no owner can widen:
///         - `setParams`: fee 0.25%..2% per 30 days, sponsor share <= 30%, reserve share <= 30%, lenders >= 45%,
///           keeper bounty exactly 0, loans $1..$5,000, terms 1..60 days, grace 1..14 days, minimum root stake
///           $1..$100,000, utilization cap >= 80%, qualified-loan hold >= 1 day, early-exit fee <= 1% within <= 14
///           days, reserve floor >= $10.
///         - `withdrawReserve`: never below the reserve keep (the larger of an absolute amount and a share of the
///           pool's total assets, measured against the higher of now and the last sweep).
///         - pause: the guardian's bounded pause and the owner's halt are mirrored onto the pool; repay, withdraw
///           and markDefault are never paused by the pool itself.
///         - `transferOwnership` (the handback): announced first, executable only HANDBACK_DELAY later and within
///           HANDBACK_WINDOW, on top of the timelock's own delay, so leaving the policy is always public days ahead.
///         - `renounceOwnership` of the pool is never called.
///
///         `sweep()` (anyone, once a day) sends the reserve above its keep to the revenue router.
/// @dev The owner of this contract is meant to be an OpenZeppelin TimelockController whose proposer, executor and
///      canceller is the Safe. Ownable2Step lets the timelock move to a new timelock; renouncing is disabled.
contract PoolSteward is GuardianPause, ReentrancyGuard {
    // ---------------------------------------------------------------------------------------------
    // Policy (compiled in; nothing can widen it)
    // ---------------------------------------------------------------------------------------------

    uint256 public constant BPS = 10_000;

    uint256 public constant MIN_FEE_BPS = 25;
    uint256 public constant MAX_FEE_BPS = 200;
    uint256 public constant MAX_SPONSOR_FEE_BPS = 3_000;
    uint256 public constant MAX_PROTOCOL_FEE_BPS = 3_000;
    uint256 public constant MIN_LENDER_FEE_BPS = 4_500;
    /// @notice The keeper bounty is paid from the reserve while a defaulting root pays only its own loan, so any
    ///         bounty above a loan's fee lets a root farm it with throwaway agents. The policy pins it at 0.
    uint256 public constant MAX_KEEPER_BOUNTY = 0;
    uint256 public constant MIN_LOAN_FLOOR = 1e6;
    uint256 public constant MAX_LOAN_CEILING = 5_000e6;
    uint256 public constant MIN_TERM_FLOOR = 1 days;
    uint256 public constant MAX_TERM_CEILING = 60 days;
    uint256 public constant MIN_GRACE = 1 days;
    uint256 public constant MAX_GRACE = 14 days;
    uint256 public constant MIN_STAKE_FLOOR = 1e6;
    uint256 public constant MAX_STAKE_CEILING = 100_000e6;
    /// @notice Every line is fully backed by its root, so a low utilization cap protects no lender's principal and
    ///         only lets a looping root freeze honest borrowing. The policy keeps it high.
    uint256 public constant MIN_UTILIZATION_BPS = 8_000;
    uint256 public constant MIN_SCORE_TERM_FLOOR = 1 days;
    uint256 public constant MAX_SCORE_TERM_CEILING = 30 days;
    uint256 public constant MAX_EARLY_EXIT_BPS = 100;
    uint256 public constant MAX_EARLY_EXIT_WINDOW = 14 days;
    uint256 public constant MIN_RESERVE_FLOOR = 10e6;
    uint256 public constant MAX_RESERVE_FLOOR = 1_000_000e6;

    /// @notice The reserve keep never goes under this absolute amount.
    uint256 public constant MIN_KEEP_ABS = 25e6;
    /// @notice Bounds of the keep's share of total assets.
    uint256 public constant MIN_KEEP_BPS = 100;
    uint256 public constant MAX_KEEP_BPS = 2_000;

    uint256 public constant SWEEP_INTERVAL = 1 days;
    /// @notice A sweep under this sends nothing and changes nothing, so small arrivals add up.
    uint256 public constant MIN_SWEEP = 10e6;

    /// @notice A proposed handback can run this long after it is announced, at the earliest.
    uint256 public constant HANDBACK_DELAY = 3 days;
    /// @notice ... and no later than this after it became ready.
    uint256 public constant HANDBACK_WINDOW = 14 days;

    // ---------------------------------------------------------------------------------------------
    // State
    // ---------------------------------------------------------------------------------------------

    /// @notice The deployed MiraiPool.
    IStewardPool public immutable pool;

    /// @notice Where `sweep()` sends the reserve above its keep (the RevenueRouter).
    address public router;
    /// @notice Absolute part of the reserve keep, USDG.
    uint256 public keepAbs;
    /// @notice Share of total assets part of the reserve keep, bps.
    uint256 public keepBps;
    /// @notice The pool's total assets when the steward took the pool, then at every sweep. The keep is measured
    ///         against the higher of this and the current total assets, so a lender who withdraws just before a
    ///         sweep and deposits right after cannot shrink the keep.
    uint256 public assetsMark;
    /// @notice Last successful sweep (0 = never).
    uint64 public lastSweepAt;

    /// @notice Announced handback target (0 = none).
    address public handbackTo;
    /// @notice When the announced handback becomes executable.
    uint64 public handbackReadyAt;

    // ---------------------------------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------------------------------

    event PoolOwnershipAccepted(uint256 assetsMark, bool wasPaused);
    event PoolParamsSet(uint256 feeBps, uint256 sponsorFeeBps, uint256 protocolFeeBps);
    event PoolCustodianSet(address indexed account, bool allowed);
    event ReserveWithdrawn(address indexed to, uint256 amount, uint256 reserveAfter);
    event Swept(address indexed router, uint256 amount, uint256 reserveAfter, uint256 assetsMark);
    event KeepSet(uint256 keepAbs, uint256 keepBps);
    event RouterSet(address indexed router);
    event PoolPauseSynced(bool paused);
    event HandbackProposed(address indexed to, uint64 readyAt);
    event HandbackCancelled(address indexed to);
    event HandbackExecuted(address indexed to);

    error ZeroAddress();
    error FeeOutOfPolicy(uint256 feeBps);
    error SponsorShareOutOfPolicy(uint256 sponsorFeeBps);
    error ProtocolShareOutOfPolicy(uint256 protocolFeeBps);
    error LenderShareOutOfPolicy(uint256 lenderBps);
    error KeeperBountyOutOfPolicy(uint256 keeperBounty);
    error LoanSizeOutOfPolicy(uint256 minLoan, uint256 maxLoan);
    error TermOutOfPolicy(uint256 minTerm, uint256 maxTerm);
    error GraceOutOfPolicy(uint256 grace);
    error MinStakeOutOfPolicy(uint256 minStake);
    error UtilizationOutOfPolicy(uint256 maxUtilizationBps);
    error ScoreTermOutOfPolicy(uint256 minScoreTerm);
    error EarlyExitOutOfPolicy(uint256 earlyExitBps, uint256 earlyExitWindow);
    error ReserveFloorOutOfPolicy(uint256 reserveFloor);
    error BelowKeep(uint256 reserve, uint256 amount, uint256 keep);
    error BadKeep(uint256 keepAbs, uint256 keepBps);
    error SweepTooSoon(uint256 nextAt);
    error NoHandback();
    error HandbackNotReady(uint256 readyAt);
    error HandbackExpired(uint256 expiredAt);
    error BadHandbackTarget(address to);

    /// @param pool_ the deployed MiraiPool
    /// @param router_ the RevenueRouter (sweep destination)
    /// @param owner_ the TimelockController
    /// @param guardian_ the guardian (pause only; may be 0)
    constructor(IStewardPool pool_, address router_, address owner_, address guardian_)
        Ownable(owner_)
        GuardianPause(guardian_)
    {
        if (address(pool_) == address(0) || router_ == address(0)) revert ZeroAddress();
        pool = pool_;
        router = router_;
        keepAbs = 50e6;
        keepBps = 500;
        emit RouterSet(router_);
        emit KeepSet(50e6, 500);
    }

    // ---------------------------------------------------------------------------------------------
    // Taking the pool
    // ---------------------------------------------------------------------------------------------

    /// @notice Complete the pool's two-step transfer to this steward, after the pool's current owner called
    ///         `transferOwnership(steward)`. Anyone can call: it only finishes what the pool's owner started.
    /// @dev A pool that was already paused stays paused as an owner halt, which only the timelock lifts.
    function acceptPoolOwnership() external nonReentrant {
        pool.acceptOwnership();
        uint256 mark = pool.totalAssets();
        assetsMark = mark;
        bool wasPaused = pool.paused();
        if (wasPaused) _setHalted(true);
        emit PoolOwnershipAccepted(mark, wasPaused);
        // a guardian pause started before the handover reaches the pool now
        _syncPool();
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (timelock) calls, each held to the policy
    // ---------------------------------------------------------------------------------------------

    /// @notice Replace the pool's parameters. Reverts unless every field is inside the policy.
    function setParams(Params calldata p) external onlyOwner {
        checkParams(p);
        pool.setParams(p);
        emit PoolParamsSet(p.feeBps, p.sponsorFeeBps, p.protocolFeeBps);
    }

    /// @notice List or unlist a custodian on the pool.
    function setCustodian(address account, bool allowed) external onlyOwner {
        pool.setCustodian(account, allowed);
        emit PoolCustodianSet(account, allowed);
    }

    /// @notice Withdraw reserve USDG to `to`, never below the reserve keep (nor the pool's own floor).
    function withdrawReserve(address to, uint256 amount) external onlyOwner nonReentrant {
        uint256 r = pool.reserve();
        uint256 k = reserveKeep();
        if (amount > r || r - amount < k) revert BelowKeep(r, amount, k);
        pool.withdrawReserve(to, amount);
        emit ReserveWithdrawn(to, amount, r - amount);
    }

    /// @notice Set the reserve keep: at least MIN_KEEP_ABS, share of total assets within [MIN_KEEP_BPS, MAX_KEEP_BPS].
    function setKeep(uint256 abs_, uint256 bps_) external onlyOwner {
        if (abs_ < MIN_KEEP_ABS || bps_ < MIN_KEEP_BPS || bps_ > MAX_KEEP_BPS) revert BadKeep(abs_, bps_);
        keepAbs = abs_;
        keepBps = bps_;
        emit KeepSet(abs_, bps_);
    }

    /// @notice Set the sweep destination.
    function setRouter(address router_) external onlyOwner {
        if (router_ == address(0)) revert ZeroAddress();
        router = router_;
        emit RouterSet(router_);
    }

    // ---------------------------------------------------------------------------------------------
    // Handback (leaving the policy, always announced)
    // ---------------------------------------------------------------------------------------------

    /// @notice Announce a handback of the pool to `to` (the timelock itself, or a new steward). Replaces any earlier
    ///         announcement and clears a handback that ran but was never accepted.
    function proposeHandback(address to) external onlyOwner {
        if (to == address(0) || to == address(this) || to == address(pool)) revert BadHandbackTarget(to);
        _clearPendingPoolOwner();
        uint64 readyAt = SafeCast.toUint64(block.timestamp + HANDBACK_DELAY);
        handbackTo = to;
        handbackReadyAt = readyAt;
        emit HandbackProposed(to, readyAt);
    }

    /// @notice Drop the announced handback. If it already ran and `to` has not accepted yet, the pool's pending owner
    ///         is cleared too, so the transfer can no longer complete.
    function cancelHandback() external onlyOwner {
        address to = handbackTo;
        if (to == address(0)) revert NoHandback();
        handbackTo = address(0);
        handbackReadyAt = 0;
        _clearPendingPoolOwner();
        emit HandbackCancelled(to);
    }

    /// @notice Start the pool's two-step transfer to the announced target, which must then accept on the pool.
    ///         Executable from `handbackReadyAt` to `handbackReadyAt + HANDBACK_WINDOW`, once.
    function executeHandback() external onlyOwner {
        address to = handbackTo;
        uint256 readyAt = handbackReadyAt;
        // readyAt 0 means nothing announced, or already executed
        if (to == address(0) || readyAt == 0) revert NoHandback();
        if (block.timestamp < readyAt) revert HandbackNotReady(readyAt);
        if (block.timestamp > readyAt + HANDBACK_WINDOW) revert HandbackExpired(readyAt + HANDBACK_WINDOW);
        handbackReadyAt = 0;
        pool.transferOwnership(to);
        emit HandbackExecuted(to);
    }

    // ---------------------------------------------------------------------------------------------
    // Pause mirroring
    // ---------------------------------------------------------------------------------------------

    /// @notice Bring the pool's pause in line with this steward's state: paused while the guardian pause runs or the
    ///         owner has halted, unpaused otherwise. Anyone can call (it ends an expired guardian pause on the pool).
    function syncPool() external {
        _syncPool();
    }

    // ---------------------------------------------------------------------------------------------
    // Sweep
    // ---------------------------------------------------------------------------------------------

    /// @notice Send the reserve above its keep to the router. Anyone, at most once per SWEEP_INTERVAL. Under
    ///         MIN_SWEEP nothing is sent and nothing changes.
    /// @return amount USDG sent to the router
    function sweep() external nonReentrant whenNotPaused returns (uint256 amount) {
        uint256 last = lastSweepAt;
        if (last != 0 && block.timestamp < last + SWEEP_INTERVAL) revert SweepTooSoon(last + SWEEP_INTERVAL);
        uint256 r;
        (amount, r) = _sweepable();
        if (amount < MIN_SWEEP) return 0;
        lastSweepAt = uint64(block.timestamp);
        uint256 mark = pool.totalAssets();
        assetsMark = mark;
        address to = router;
        pool.withdrawReserve(to, amount);
        emit Swept(to, amount, r - amount, mark);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Reverts with the first policy rule `p` breaks; returns quietly when `p` is inside the policy.
    function checkParams(Params memory p) public pure {
        if (p.feeBps < MIN_FEE_BPS || p.feeBps > MAX_FEE_BPS) revert FeeOutOfPolicy(p.feeBps);
        if (p.sponsorFeeBps > MAX_SPONSOR_FEE_BPS) revert SponsorShareOutOfPolicy(p.sponsorFeeBps);
        if (p.protocolFeeBps > MAX_PROTOCOL_FEE_BPS) revert ProtocolShareOutOfPolicy(p.protocolFeeBps);
        // both shares are capped at 3,000 above, so this cannot underflow
        uint256 lenders = BPS - p.sponsorFeeBps - p.protocolFeeBps;
        if (lenders < MIN_LENDER_FEE_BPS) revert LenderShareOutOfPolicy(lenders);
        if (p.keeperBounty > MAX_KEEPER_BOUNTY) revert KeeperBountyOutOfPolicy(p.keeperBounty);
        if (p.minLoan < MIN_LOAN_FLOOR || p.maxLoan > MAX_LOAN_CEILING || p.minLoan > p.maxLoan) {
            revert LoanSizeOutOfPolicy(p.minLoan, p.maxLoan);
        }
        if (p.minTerm < MIN_TERM_FLOOR || p.maxTerm > MAX_TERM_CEILING || p.minTerm > p.maxTerm) {
            revert TermOutOfPolicy(p.minTerm, p.maxTerm);
        }
        if (p.grace < MIN_GRACE || p.grace > MAX_GRACE) revert GraceOutOfPolicy(p.grace);
        if (p.minStake < MIN_STAKE_FLOOR || p.minStake > MAX_STAKE_CEILING) revert MinStakeOutOfPolicy(p.minStake);
        if (p.maxUtilizationBps < MIN_UTILIZATION_BPS || p.maxUtilizationBps > BPS) {
            revert UtilizationOutOfPolicy(p.maxUtilizationBps);
        }
        if (p.minScoreTerm < MIN_SCORE_TERM_FLOOR || p.minScoreTerm > MAX_SCORE_TERM_CEILING) {
            revert ScoreTermOutOfPolicy(p.minScoreTerm);
        }
        if (p.earlyExitBps > MAX_EARLY_EXIT_BPS || p.earlyExitWindow > MAX_EARLY_EXIT_WINDOW) {
            revert EarlyExitOutOfPolicy(p.earlyExitBps, p.earlyExitWindow);
        }
        if (p.reserveFloor < MIN_RESERVE_FLOOR || p.reserveFloor > MAX_RESERVE_FLOOR) {
            revert ReserveFloorOutOfPolicy(p.reserveFloor);
        }
    }

    /// @notice True when `p` is inside the policy.
    function isWithinPolicy(Params memory p) external view returns (bool) {
        try this.checkParams(p) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice The reserve the steward never takes the pool under: max(keepAbs, keepBps of the higher of the pool's
    ///         total assets now and at the last sweep), and never under the pool's own reserve floor.
    function reserveKeep() public view returns (uint256) {
        uint256 base = Math.max(pool.totalAssets(), assetsMark);
        uint256 k = Math.max(keepAbs, Math.mulDiv(base, keepBps, BPS, Math.Rounding.Ceil));
        return Math.max(k, pool.getParams().reserveFloor);
    }

    /// @notice What a sweep would send now (before MIN_SWEEP and the interval).
    function sweepable() external view returns (uint256 amount) {
        (amount,) = _sweepable();
    }

    /// @notice First time `sweep()` may run (0 = now).
    function nextSweepAt() external view returns (uint256) {
        uint256 last = lastSweepAt;
        if (last == 0 || block.timestamp >= last + SWEEP_INTERVAL) return 0;
        return last + SWEEP_INTERVAL;
    }

    /// @notice True when this steward owns the pool.
    function ownsPool() public view returns (bool) {
        return pool.owner() == address(this);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _clearPendingPoolOwner() internal {
        if (ownsPool() && pool.pendingOwner() != address(0)) pool.transferOwnership(address(0));
    }

    function _sweepable() internal view returns (uint256 amount, uint256 r) {
        r = pool.reserve();
        uint256 k = reserveKeep();
        amount = r > k ? r - k : 0;
    }

    function _afterPauseChange() internal override {
        _syncPool();
    }

    function _syncPool() internal {
        if (!ownsPool()) return;
        bool want = paused();
        bool isPaused = pool.paused();
        if (want && !isPaused) {
            pool.pause();
            emit PoolPauseSynced(true);
        } else if (!want && isPaused) {
            pool.unpause();
            emit PoolPauseSynced(false);
        }
    }
}
