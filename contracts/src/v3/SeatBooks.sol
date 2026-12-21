// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {LoanStatus, Loan, Line} from "../MiraiTypes.sol";
import {Book, Rules, SeatEnv, SeatState, ISeatErrors, ISeatEvents} from "./SeatTypes.sol";
import {SeatChecks} from "./SeatChecks.sol";

/// @title SeatBooks
/// @notice The bookkeeping of the second seat vault: lines that grow and shrink, loans that are recorded, tiers,
///         defaults and closing. A library: it runs inside the vault and holds neither money nor state of its own.
library SeatBooks {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant EPOCH = 7 days;
    uint256 internal constant LINE_STEP = 5e6;
    uint8 internal constant MAX_TIER = 5;

    // ---------------------------------------------------------------------------------------------
    // Lines
    // ---------------------------------------------------------------------------------------------

    /// @notice Grow the line to what stake, tier, vault stake and the week's room allow. False when unchanged.
    function grow(SeatState storage s, SeatEnv memory e, uint256 agentId) external returns (bool) {
        return _grow(s, e, agentId);
    }

    /// @notice See SeatVault2.trim.
    function trim(SeatState storage s, SeatEnv memory e, uint256 agentId) external {
        Book storage b = s.books[agentId];
        if (!b.open) revert ISeatErrors.NoBook();
        if (block.timestamp < uint256(b.raisedAt) + 1 hours) revert ISeatErrors.TooEarly();
        Line memory l = e.pool.lines(agentId);
        if (!_ours(e, l)) revert ISeatErrors.NothingToDo();
        uint256 target;
        if (block.timestamp < uint256(b.usedAt) + s.rules.idleAfter || l.principalOut != 0) {
            target = SeatChecks.coversSteady(s, e.unit, b.staked - b.pendingRelease);
        }
        if (!_cutTo(e, agentId, l, target)) revert ISeatErrors.NothingToDo();
    }

    /// @notice See SeatVault2.release. Returns who gets how much.
    function release(SeatState storage s, SeatEnv memory e, uint256 agentId) external {
        Book storage b = s.books[agentId];
        if (b.pendingRelease == 0) revert ISeatErrors.NothingToDo();
        if (block.timestamp < b.releaseAt) revert ISeatErrors.TooEarly();
        if (e.pool.defaultsUnder(agentId, e.sponsorId) != b.settledDefaults) revert ISeatErrors.DefaultPending();
        _sync(s, e, agentId);
        uint256 amount = Math.min(b.pendingRelease, b.staked);
        uint256 remaining = b.staked - amount;
        Line memory l = e.pool.lines(agentId);
        if (_ours(e, l)) {
            if (remaining == 0) {
                if (l.principalOut != 0) revert ISeatErrors.NotCovered();
                e.pool.unvouch(agentId, l.delegatedIn);
            } else {
                (uint256 supported,) = SeatChecks.covers(s, e.unit, remaining);
                if (l.principalOut > supported) revert ISeatErrors.NotCovered();
                _cutTo(e, agentId, l, supported);
            }
        }
        address to = b.owner;
        b.staked = remaining;
        b.pendingRelease = 0;
        b.releaseAt = 0;
        s.totals.staked -= amount;
        if (remaining == 0) _close(s, e, agentId);
        e.token.safeTransfer(to, amount);
        emit ISeatEvents.Released(agentId, to, amount, remaining);
    }

    // ---------------------------------------------------------------------------------------------
    // Loans
    // ---------------------------------------------------------------------------------------------

    /// @notice Record the agent's repaid loans and drop every closed loan from its list.
    function sync(SeatState storage s, SeatEnv memory e, uint256 agentId) external {
        _sync(s, e, agentId);
    }

    /// @notice See SeatVault2.recordLoan.
    function recordLoan(SeatState storage s, SeatEnv memory e, uint256 loanId, bool rescued) external {
        if (s.loanRecorded[loanId]) revert ISeatErrors.AlreadyRecorded();
        Loan memory ln = e.pool.loans(loanId);
        if (ln.sponsorId != e.sponsorId) revert ISeatErrors.NotOurLoan();
        if (ln.status != LoanStatus.Repaid) revert ISeatErrors.NotRepaid();
        _record(s, e, loanId, ln, rescued);
        _forget(s, ln.agentId, loanId, ln.principal);
    }

    /// @notice See SeatVault2.promote.
    function promote(SeatState storage s, SeatEnv memory e, uint256 agentId) external returns (bool) {
        return s.books[agentId].open && _tryPromote(s, e, agentId);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @notice Take the stake a defaulted loan costs its book, and close the book when nothing else is open.
    function processDefault(SeatState storage s, SeatEnv memory e, uint256 loanId) external {
        if (s.defaultProcessed[loanId]) return;
        Loan memory ln = e.pool.loans(loanId);
        if (ln.sponsorId != e.sponsorId || ln.status != LoanStatus.Defaulted) revert ISeatErrors.NotOurLoan();
        s.defaultProcessed[loanId] = true;
        uint256 agentId = ln.agentId;
        _forget(s, agentId, loanId, ln.principal);
        s.defaultedInWeek[block.timestamp / EPOCH] += ln.principal;
        uint256 loss = uint256(ln.principal) + ln.fee;
        s.totals.lossToRecover += loss;
        Book storage b = s.books[agentId];
        if (!b.open) return;
        b.settledDefaults += 1;
        b.lost += loss;
        if (!b.defaulted) {
            b.defaulted = true;
            b.pendingRelease = 0;
            b.releaseAt = 0;
            b.calledAt = 0;
            // fees credited to a defaulted book go to the buffer
            s.totals.buffer += b.fees;
            s.totals.bookFees -= b.fees;
            b.fees = 0;
        }
        uint256 take = SeatChecks.toSeize(s, e.unit, agentId);
        b.staked -= take;
        b.seized += take;
        s.totals.staked -= take;
        s.totals.seized += take;
        emit ISeatEvents.StakeSeized(agentId, loanId, take, loss);
        _finalizeIfClear(s, e, agentId);
    }

    /// @notice Once no loan of a defaulted book is open: take the rest of the line back, return the rest of the
    ///         stake to the book's owner and close the book.
    function finalizeIfClear(SeatState storage s, SeatEnv memory e, uint256 agentId) external returns (bool) {
        Book storage b = s.books[agentId];
        if (!b.open || !b.defaulted) revert ISeatErrors.NoBook();
        if (e.pool.defaultsUnder(agentId, e.sponsorId) != b.settledDefaults) revert ISeatErrors.DefaultPending();
        return _finalizeIfClear(s, e, agentId);
    }

    /// @notice Bring the sponsor fees waiting in the pool to the vault.
    function pullFees(SeatEnv memory e) external {
        _pullFees(e);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _ours(SeatEnv memory e, Line memory l) private pure returns (bool) {
        return l.active && l.sponsorId == e.sponsorId;
    }

    function _grow(SeatState storage s, SeatEnv memory e, uint256 agentId) private returns (bool) {
        Book storage b = s.books[agentId];
        Line memory l = e.pool.lines(agentId);
        if (!_ours(e, l) || SeatChecks.breakerTripped(s)) return false;
        uint256 add;
        {
            (uint256 supported, bool live) = SeatChecks.covers(s, e.unit, b.staked - b.pendingRelease);
            uint256 target = Math.min(SeatChecks.ceiling(b.tier), supported);
            if (!live || target <= l.delegatedIn) return false;
            add = Math.min(target - l.delegatedIn, e.pool.free(e.sponsorId));
        }
        uint256 week = block.timestamp / EPOCH;
        uint256 used = s.raisedInWeek[week];
        uint256 most = s.rules.weekRaise;
        add = Math.min(add, most > used ? most - used : 0);
        add -= add % LINE_STEP;
        if (add == 0) return false;
        s.raisedInWeek[week] = used + add;
        b.raisedAt = SafeCast.toUint40(block.timestamp);
        e.pool.vouch(e.sponsorId, agentId, add);
        emit ISeatEvents.LineRaised(agentId, l.delegatedIn + add);
        return true;
    }

    /// @dev Cut the unused part of a line down to `target`, in whole steps and never under one step: a line of
    ///      zero would need the owner's signature again. False when there was nothing to cut.
    function _cutTo(SeatEnv memory e, uint256 agentId, Line memory l, uint256 target) private returns (bool) {
        target = Math.max(Math.max(target - target % LINE_STEP, l.principalOut), LINE_STEP);
        if (l.delegatedIn <= target) return false;
        e.pool.unvouch(agentId, l.delegatedIn - target);
        emit ISeatEvents.LineTrimmed(agentId, target);
        return true;
    }

    function _sync(SeatState storage s, SeatEnv memory e, uint256 agentId) private {
        uint256[] storage list = s.openLoans[agentId];
        uint256 i = list.length;
        while (i != 0) {
            uint256 loanId = list[--i];
            Loan memory ln = e.pool.loans(loanId);
            if (ln.status == LoanStatus.Open) continue;
            if (ln.status == LoanStatus.Repaid && !s.loanRecorded[loanId]) _record(s, e, loanId, ln, false);
            _forget(s, agentId, loanId, ln.principal);
        }
    }

    /// @dev Take a loan off the agent's list, once.
    function _forget(SeatState storage s, uint256 agentId, uint256 loanId, uint256 principal) private {
        uint256[] storage list = s.openLoans[agentId];
        uint256 n = list.length;
        for (uint256 i; i < n; ++i) {
            if (list[i] != loanId) continue;
            list[i] = list[n - 1];
            list.pop();
            s.totals.principalOut -= principal;
            return;
        }
    }

    function _record(SeatState storage s, SeatEnv memory e, uint256 loanId, Loan memory ln, bool rescued) private {
        s.loanRecorded[loanId] = true;
        s.totals.repaid += ln.principal;
        uint256 agentId = ln.agentId;
        Book storage b = s.books[agentId];
        bool ofThisBook = b.open && ln.startAt >= b.openedAt;
        uint256 bookFee = ofThisBook ? uint256(ln.sponsorPaid) * s.rules.bookFeeBps / BPS : 0;
        s.totals.buffer += ln.sponsorPaid - bookFee;
        bool late = ln.repaidAt > ln.dueAt;
        bool counted;
        if (ofThisBook) {
            b.fees += bookFee;
            s.totals.bookFees += bookFee;
            if (late || rescued) {
                _dropTier(s, e, agentId);
            } else if (_counts(s.rules, ln, b)) {
                b.counted += 1;
                counted = true;
                _tryPromote(s, e, agentId);
            }
        }
        emit ISeatEvents.LoanRecorded(loanId, agentId, counted, late, bookFee);
    }

    function _counts(Rules storage r, Loan memory ln, Book storage b) private view returns (bool) {
        return ln.startAt >= b.tierSince && ln.term >= r.minCountedTerm && ln.term <= r.maxCountedTerm
            && ln.repaidAt - ln.startAt >= r.minHeld && uint256(ln.principal) * 2 >= SeatChecks.ceiling(b.tier);
    }

    function _tryPromote(SeatState storage s, SeatEnv memory e, uint256 agentId) private returns (bool) {
        Book storage b = s.books[agentId];
        if (
            b.defaulted || b.tier >= MAX_TIER || b.counted < s.rules.loansPerTier
                || block.timestamp < uint256(b.tierSince) + s.rules.tierWait
        ) return false;
        _setTier(agentId, b, b.tier + 1);
        _grow(s, e, agentId);
        return true;
    }

    function _dropTier(SeatState storage s, SeatEnv memory e, uint256 agentId) private {
        Book storage b = s.books[agentId];
        _setTier(agentId, b, b.tier > 1 ? b.tier - 1 : 1);
        Line memory l = e.pool.lines(agentId);
        if (_ours(e, l)) _cutTo(e, agentId, l, SeatChecks.ceiling(b.tier));
    }

    function _setTier(uint256 agentId, Book storage b, uint8 tier) private {
        emit ISeatEvents.TierChanged(agentId, b.tier, tier);
        b.tier = tier;
        b.counted = 0;
        b.tierSince = SafeCast.toUint40(block.timestamp);
    }

    function _finalizeIfClear(SeatState storage s, SeatEnv memory e, uint256 agentId) private returns (bool) {
        Line memory l = e.pool.lines(agentId);
        if (_ours(e, l)) {
            if (l.principalOut != 0) return false;
            e.pool.unvouch(agentId, l.delegatedIn);
        }
        Book storage b = s.books[agentId];
        address to = b.owner;
        uint256 rest = b.staked;
        s.totals.staked -= rest;
        _close(s, e, agentId);
        if (rest != 0) e.token.safeTransfer(to, rest);
        emit ISeatEvents.Released(agentId, to, rest, 0);
        return true;
    }

    /// @dev Close a book; USDG still credited is paid to its owner.
    function _close(SeatState storage s, SeatEnv memory e, uint256 agentId) private {
        Book storage b = s.books[agentId];
        address to = b.owner;
        uint256 fees = b.fees;
        delete s.books[agentId];
        s.lastCloseAt[to] = block.timestamp;
        if (fees != 0) {
            _pullFees(e);
            s.totals.bookFees -= fees;
            e.usdg.safeTransfer(to, fees);
            emit ISeatEvents.FeesClaimed(agentId, to, fees);
        }
    }

    function _pullFees(SeatEnv memory e) private {
        if (e.pool.sponsorInfo(e.sponsorId).unclaimedFees != 0) e.pool.claimSponsorFees(e.sponsorId, address(this));
    }
}
