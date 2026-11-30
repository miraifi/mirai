// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Loan, LoanStatus} from "../../MiraiTypes.sol";
import {IMiraiAgentPool, IMiraiAgentRegistry} from "./interfaces/IMiraiAgentPool.sol";
import {RepayWindow} from "./RepayWindow.sol";
import {AgentPausable} from "./AgentPausable.sol";

/// @title AutoRepay
/// @notice "Repay on time" for MIRAI loans. A payer sets a plan for one agent and approves this contract for a budget
///         in USDG. In the hours before one of the agent's loans is due, anyone (a keeper) calls `run(loanId)` and the
///         loan is repaid in full from the plan's funding account, in the same transaction, so the agent is not late.
///
///         Two kinds of plan, at most one of each per agent:
///         - Wallet plan: the agent's declared ERC-8004 wallet pays the agent's loans. Set by that wallet. It counts
///           only while the registry still names the same owner and the same wallet as when it was set (any change
///           starts a new epoch and the plan stops), and only for loans taken under that owner. A wallet that is the
///           owner's own address can never hold a wallet plan: the owner's account would then pay every loan of the
///           agent, including ones a leaked agent key took, without the owner ever saying so.
///         - Owner plan: the agent's registry owner pays, but only loans it marked as its own with `cover`. A loan
///           that an operator or the agent's key took, and the owner never marked, is never paid from the owner's
///           account. It counts only while the same owner holds the agent.
///
///         Beside a wallet plan, the owner plan pays only what the wallet leaves missing. Every plan has a cap per
///         loan (a loan owing more is left alone) and a budget (the most the plan pays in all), and is also bounded by
///         the USDG allowance its payer gave this contract. A run pulls exactly what the loan owes and repays it, or
///         reverts with nothing moved; the caller pays nothing and earns nothing. The contract holds no USDG between
///         calls, has no owner and no upgrade. The guardian can halt `run` for at most 14 days at a time; setting
///         plans, revoking and covering are never halted.
contract AutoRepay is AgentPausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    /// @notice Largest cap per loan or budget (1,000,000 USDG); far above MiraiPool's hard loan bound.
    uint256 public constant MAX_AMOUNT = 1_000_000e6;

    enum Source {
        Owner,
        Wallet
    }

    /// @notice One plan. `funder` is who pays: the owner for an Owner plan, the declared wallet for a Wallet plan.
    struct Plan {
        address funder;
        uint64 capPerLoan; // a loan owing more than this is never touched
        bool late; // also pay after dueAt, in the pool's grace period
        bool on;
        address owner; // the agent's registry owner when the plan was set
        uint32 epoch; // ownerEpoch (Owner plan) or pairEpoch (Wallet plan) when set
        uint64 budget; // the most this plan pays in all
        uint64 spent; // paid so far
    }

    /// @notice The agent's registry owner and declared wallet as this contract last saw them. `ownerEpoch` counts the
    ///         owner changes it has seen, `pairEpoch` the changes of either.
    struct Seen {
        address owner;
        uint32 ownerEpoch;
        address wallet;
        uint32 pairEpoch;
    }

    enum Status {
        Ready,
        NotOpen,
        Halted,
        RegistryDown,
        TooEarly,
        WindowClosed,
        NoPlan,
        Short
    }

    /// @notice What `run(loanId)` would do now.
    struct Quote {
        Status status;
        uint256 agentId;
        uint256 due;
        uint256 opens;
        uint256 closes;
        address wallet; // zero when the wallet plan pays nothing
        uint256 fromWallet;
        address owner; // zero when the owner plan pays nothing
        uint256 fromOwner;
    }

    IMiraiAgentPool public immutable pool;
    IERC20 public immutable usdg;
    IMiraiAgentRegistry public immutable registry;
    /// @notice Seconds before a loan's due time its window opens (see RepayWindow).
    uint256 public immutable window;

    /// @notice agentId => source => plan.
    mapping(uint256 => mapping(Source => Plan)) internal _plans;
    /// @notice agentId => what was last seen.
    mapping(uint256 => Seen) public seen;
    /// @notice loanId => the owner epoch in which its borrower-owner marked it (0: not marked).
    mapping(uint256 => uint32) public coveredIn;

    event PlanSet(
        uint256 indexed agentId,
        Source indexed source,
        address indexed funder,
        address owner,
        uint256 capPerLoan,
        uint256 budget,
        bool late,
        uint256 epoch
    );
    event PlanRevoked(uint256 indexed agentId, Source indexed source, address indexed funder);
    event LoanCovered(uint256 indexed loanId, uint256 indexed agentId, address indexed owner, uint256 epoch);
    event LoanUncovered(uint256 indexed loanId, uint256 indexed agentId, address indexed owner);
    event AgentSeen(uint256 indexed agentId, address owner, address wallet, uint256 ownerEpoch, uint256 pairEpoch);
    event AutoRepaid(
        uint256 indexed loanId,
        uint256 indexed agentId,
        address indexed keeper,
        address wallet,
        uint256 fromWallet,
        address owner,
        uint256 fromOwner
    );

    error ZeroAddress();
    error BadWindow(uint256 window);
    error BadAmounts(uint256 capPerLoan, uint256 budget);
    error NotAgentOwner(uint256 agentId, address caller);
    error NotAgentWallet(uint256 agentId, address caller);
    error WalletIsOwner(uint256 agentId, address wallet);
    error NoPlanToRevoke(uint256 agentId, Source source, address caller);
    error NotLoanOwner(uint256 loanId, address caller);
    error LoanNotOpen(uint256 loanId);
    error NotReady(uint256 loanId, Status status);
    error Shortfall(uint256 loanId, uint256 due, uint256 available);

    /// @param pool_ the MiraiPool (USDG and the registry are read from it)
    /// @param guardian_ the only address that can halt `run` (the protocol Safe)
    /// @param window_ seconds before a due time a loan's window opens (1 to 24 hours; 6 hours suggested)
    constructor(IMiraiAgentPool pool_, address guardian_, uint256 window_) AgentPausable(guardian_) {
        if (address(pool_) == address(0)) revert ZeroAddress();
        if (window_ < RepayWindow.MIN_WINDOW || window_ > RepayWindow.MAX_WINDOW) revert BadWindow(window_);
        address asset_ = pool_.asset();
        address registry_ = pool_.registry();
        if (asset_ == address(0) || registry_ == address(0)) revert ZeroAddress();
        pool = pool_;
        usdg = IERC20(asset_);
        registry = IMiraiAgentRegistry(registry_);
        window = window_;
    }

    // ---------------------------------------------------------------------------------------------
    // Plans
    // ---------------------------------------------------------------------------------------------

    /// @notice The agent's registry owner pays the loans of `agentId` it marks with `cover`, each owing at most
    ///         `capPerLoan`, up to `budget` in all; with `late`, also in the pool's grace period. Replaces the
    ///         owner's earlier plan for the agent (and restarts its spending). Approve this contract for the budget.
    function setOwnerPlan(uint256 agentId, uint256 capPerLoan, uint256 budget, bool late) external nonReentrant {
        _checkAmounts(capPerLoan, budget);
        Seen memory s = _observe(agentId);
        if (s.owner != msg.sender) revert NotAgentOwner(agentId, msg.sender);
        _plans[agentId][Source.Owner] = Plan({
            funder: msg.sender,
            capPerLoan: capPerLoan.toUint64(),
            late: late,
            on: true,
            owner: msg.sender,
            epoch: s.ownerEpoch,
            budget: budget.toUint64(),
            spent: 0
        });
        emit PlanSet(agentId, Source.Owner, msg.sender, msg.sender, capPerLoan, budget, late, s.ownerEpoch);
    }

    /// @notice The agent's declared wallet pays the agent's loans taken under its current owner, each owing at most
    ///         `capPerLoan`, up to `budget` in all; with `late`, also in the grace period. Called by the wallet the
    ///         registry declares for the agent, which must not be the owner's own address. Approve this contract.
    function setWalletPlan(uint256 agentId, uint256 capPerLoan, uint256 budget, bool late) external nonReentrant {
        _checkAmounts(capPerLoan, budget);
        Seen memory s = _observe(agentId);
        if (s.wallet != msg.sender || msg.sender == address(0)) revert NotAgentWallet(agentId, msg.sender);
        if (s.wallet == s.owner) revert WalletIsOwner(agentId, s.wallet);
        _plans[agentId][Source.Wallet] = Plan({
            funder: msg.sender,
            capPerLoan: capPerLoan.toUint64(),
            late: late,
            on: true,
            owner: s.owner,
            epoch: s.pairEpoch,
            budget: budget.toUint64(),
            spent: 0
        });
        emit PlanSet(agentId, Source.Wallet, msg.sender, s.owner, capPerLoan, budget, late, s.pairEpoch);
    }

    /// @notice The plan's funder ends it. Reads nothing else and is never halted.
    function revoke(uint256 agentId, Source source) external nonReentrant {
        Plan storage p = _plans[agentId][source];
        if (p.funder != msg.sender || !p.on) revert NoPlanToRevoke(agentId, source, msg.sender);
        delete _plans[agentId][source];
        emit PlanRevoked(agentId, source, msg.sender);
    }

    /// @notice Mark an open loan as the owner's own, so its owner plan may pay it. Only the owner the loan was taken
    ///         under, while it still holds the agent. A loan marked before the agent changed hands is never paid by a
    ///         later epoch's plan.
    function cover(uint256 loanId) external nonReentrant {
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) revert LoanNotOpen(loanId);
        if (ln.borrowerOwner != msg.sender) revert NotLoanOwner(loanId, msg.sender);
        Seen memory s = _observe(ln.agentId);
        if (s.owner != msg.sender) revert NotAgentOwner(ln.agentId, msg.sender);
        coveredIn[loanId] = s.ownerEpoch;
        emit LoanCovered(loanId, ln.agentId, msg.sender, s.ownerEpoch);
    }

    /// @notice Take a mark back. The loan's borrower-owner only.
    function uncover(uint256 loanId) external nonReentrant {
        Loan memory ln = pool.loans(loanId);
        if (ln.borrowerOwner != msg.sender) revert NotLoanOwner(loanId, msg.sender);
        delete coveredIn[loanId];
        emit LoanUncovered(loanId, ln.agentId, msg.sender);
    }

    /// @notice Record the agent's owner and wallet now; a change starts a new epoch and stops the earlier plans.
    ///         Anyone may call (a keeper does on every registry Transfer or wallet change).
    function sync(uint256 agentId) external nonReentrant returns (uint256 ownerEpoch, uint256 pairEpoch) {
        Seen memory s = _observe(agentId);
        return (s.ownerEpoch, s.pairEpoch);
    }

    // ---------------------------------------------------------------------------------------------
    // Run
    // ---------------------------------------------------------------------------------------------

    /// @notice Repay loan `loanId` in full from its plans, inside its window. Anyone may call.
    /// @return due what was pulled and repaid (principal + fee + premium)
    function run(uint256 loanId) external nonReentrant whenNotHalted returns (uint256 due) {
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) revert LoanNotOpen(loanId);
        Seen memory s = _observe(ln.agentId);
        Quote memory q = _quote(loanId, ln, s);
        if (q.status == Status.Short) revert Shortfall(loanId, q.due, q.fromWallet + q.fromOwner);
        if (q.status != Status.Ready) revert NotReady(loanId, q.status);
        due = q.due;

        if (q.fromWallet != 0) {
            _plans[ln.agentId][Source.Wallet].spent += q.fromWallet.toUint64();
            usdg.safeTransferFrom(q.wallet, address(this), q.fromWallet);
        }
        if (q.fromOwner != 0) {
            _plans[ln.agentId][Source.Owner].spent += q.fromOwner.toUint64();
            usdg.safeTransferFrom(q.owner, address(this), q.fromOwner);
        }
        usdg.forceApprove(address(pool), due);
        pool.repay(loanId, ln.agentId, due);
        emit AutoRepaid(loanId, ln.agentId, msg.sender, q.wallet, q.fromWallet, q.owner, q.fromOwner);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice What `run(loanId)` would do now. Never reverts on an unknown loan or a registry that fails.
    function check(uint256 loanId) external view returns (Quote memory q) {
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) {
            q.status = Status.NotOpen;
            return q;
        }
        (bool ok, Seen memory s) = _peek(ln.agentId);
        if (!ok) {
            q.agentId = ln.agentId;
            q.due = _due(ln);
            q.status = Status.RegistryDown;
            return q;
        }
        return _quote(loanId, ln, s);
    }

    /// @notice A plan as stored (it may no longer count: see `check`).
    function planOf(uint256 agentId, Source source) external view returns (Plan memory) {
        return _plans[agentId][source];
    }

    /// @notice The epochs the agent is in now (the next ones when the registry changed since the last write).
    function epochsOf(uint256 agentId) external view returns (uint32 ownerEpoch, uint32 pairEpoch, bool stale) {
        (bool ok, Seen memory s) = _peek(agentId);
        if (!ok) return (0, 0, false);
        Seen memory stored = seen[agentId];
        stale = stored.owner != s.owner || stored.wallet != s.wallet;
        return (s.ownerEpoch, s.pairEpoch, stale);
    }

    /// @notice When loan `loanId`'s window opens (0 for a loan that is not open).
    function opensAt(uint256 loanId) external view returns (uint256) {
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) return 0;
        return RepayWindow.opensAt(ln.startAt, ln.dueAt, window, pool.getParams().minScoreTerm);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    /// @dev The quote of an open loan given the agent's pair now (already observed or peeked).
    function _quote(uint256 loanId, Loan memory ln, Seen memory s) internal view returns (Quote memory q) {
        q.agentId = ln.agentId;
        q.due = _due(ln);
        q.opens = RepayWindow.opensAt(ln.startAt, ln.dueAt, window, pool.getParams().minScoreTerm);
        if (isHalted()) {
            q.status = Status.Halted;
            return q;
        }
        if (block.timestamp < q.opens) {
            q.status = Status.TooEarly;
            return q;
        }

        Plan memory w = _plans[ln.agentId][Source.Wallet];
        Plan memory o = _plans[ln.agentId][Source.Owner];
        (bool walletPlan, bool walletOpen) = _walletCounts(w, s, ln, q.due);
        (bool ownerPlan, bool ownerOpen) = _ownerCounts(o, s, ln, loanId, q.due);
        if (walletPlan) q.closes = _closes(ln, w.late);
        if (ownerPlan) {
            uint256 c = _closes(ln, o.late);
            if (c > q.closes) q.closes = c;
        }
        if (!walletPlan && !ownerPlan) {
            q.status = Status.NoPlan;
            return q;
        }
        if (!walletOpen && !ownerOpen) {
            q.status = Status.WindowClosed;
            return q;
        }

        uint256 missing = q.due;
        if (walletOpen) {
            q.fromWallet = _min3(missing, w.budget - w.spent, _cash(w.funder));
            missing -= q.fromWallet;
            if (q.fromWallet != 0) q.wallet = w.funder;
        }
        if (ownerOpen && missing != 0) {
            q.fromOwner = _min3(missing, o.budget - o.spent, _cash(o.funder));
            missing -= q.fromOwner;
            if (q.fromOwner != 0) q.owner = o.funder;
        }
        q.status = missing == 0 ? Status.Ready : Status.Short;
    }

    /// @dev A wallet plan counts for this loan when: on; the registry still names its owner and wallet, in its epoch;
    ///      the loan was taken under that owner; the wallet is not the owner; the loan owes no more than its cap and
    ///      the plan has budget. `open`: the plan's window has not closed.
    function _walletCounts(Plan memory p, Seen memory s, Loan memory ln, uint256 due)
        internal
        view
        returns (bool counts, bool open)
    {
        counts = p.on && p.funder == s.wallet && p.owner == s.owner && p.epoch == s.pairEpoch
            && ln.borrowerOwner == p.owner && p.funder != ln.borrowerOwner && due <= p.capPerLoan && p.spent < p.budget;
        open = counts && block.timestamp <= _closes(ln, p.late);
    }

    /// @dev An owner plan counts for this loan when: on; its funder still owns the agent, in its epoch; the loan was
    ///      taken under that owner and marked by it in this same epoch; within cap and budget.
    function _ownerCounts(Plan memory p, Seen memory s, Loan memory ln, uint256 loanId, uint256 due)
        internal
        view
        returns (bool counts, bool open)
    {
        uint32 marked = coveredIn[loanId];
        counts = p.on && p.funder == s.owner && p.epoch == s.ownerEpoch && ln.borrowerOwner == p.funder
            && marked != 0 && marked == s.ownerEpoch && due <= p.capPerLoan && p.spent < p.budget;
        open = counts && block.timestamp <= _closes(ln, p.late);
    }

    function _closes(Loan memory ln, bool late) internal pure returns (uint256) {
        return late ? ln.defaultableAt : ln.dueAt;
    }

    function _due(Loan memory ln) internal pure returns (uint256) {
        return uint256(ln.principal) + ln.fee + ln.premium;
    }

    /// @dev Record the agent's pair now; a change moves the epochs. Reverts when the registry fails.
    function _observe(uint256 agentId) internal returns (Seen memory s) {
        address o = registry.ownerOf(agentId);
        address w = registry.getAgentWallet(agentId);
        s = seen[agentId];
        if (s.owner != o || s.wallet != w) {
            if (s.owner != o) s.ownerEpoch += 1;
            s.pairEpoch += 1;
            s.owner = o;
            s.wallet = w;
            seen[agentId] = s;
            emit AgentSeen(agentId, o, w, s.ownerEpoch, s.pairEpoch);
        }
    }

    /// @dev The pair now as `_observe` would record it, without writing. `ok` false when the registry fails.
    function _peek(uint256 agentId) internal view returns (bool ok, Seen memory s) {
        address o;
        address w;
        try registry.ownerOf(agentId) returns (address o_) {
            o = o_;
        } catch {
            return (false, s);
        }
        try registry.getAgentWallet(agentId) returns (address w_) {
            w = w_;
        } catch {
            return (false, s);
        }
        s = seen[agentId];
        if (s.owner != o || s.wallet != w) {
            if (s.owner != o) s.ownerEpoch += 1;
            s.pairEpoch += 1;
            s.owner = o;
            s.wallet = w;
        }
        ok = true;
    }

    /// @dev USDG this contract can pull from `who` now.
    function _cash(address who) internal view returns (uint256) {
        uint256 bal = usdg.balanceOf(who);
        uint256 allowed = usdg.allowance(who, address(this));
        return bal < allowed ? bal : allowed;
    }

    function _checkAmounts(uint256 capPerLoan, uint256 budget) internal pure {
        if (capPerLoan == 0 || capPerLoan > MAX_AMOUNT || budget < capPerLoan || budget > MAX_AMOUNT) {
            revert BadAmounts(capPerLoan, budget);
        }
    }

    function _min3(uint256 a, uint256 b, uint256 c) internal pure returns (uint256 m) {
        m = a < b ? a : b;
        if (c < m) m = c;
    }
}
