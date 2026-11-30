// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title RepayWindow
/// @notice When an automatic repayment of a MIRAI loan may start. Shared by AutoRepay and IncomeRouter so both open
///         a loan at the same moment.
/// @dev Three rules, applied in order:
///      1. the last `window` seconds before `dueAt` (the whole term when it is shorter);
///      2. MiraiPool counts a repaid loan as "qualified" for the score only when it was held at least
///         `minScoreTerm`. For a term longer than that, an automatic repayment never starts before
///         `startAt + minScoreTerm`, unless that would leave less than `MIN_ON_TIME` before `dueAt`;
///      3. never inside the loan's first `MIN_AGE`, so a loan cannot be borrowed and auto-repaid in one breath.
library RepayWindow {
    /// @notice The least on-time room rule 2 keeps before the due time.
    uint256 internal constant MIN_ON_TIME = 2 hours;
    /// @notice No automatic repayment in a loan's first hour.
    uint256 internal constant MIN_AGE = 1 hours;
    /// @notice Bounds for a contract's window.
    uint256 internal constant MIN_WINDOW = 1 hours;
    uint256 internal constant MAX_WINDOW = 24 hours;

    /// @param startAt the loan's start (MiraiPool Loan.startAt)
    /// @param dueAt the loan's due time (MiraiPool Loan.dueAt), > startAt
    /// @param window seconds before dueAt the window opens
    /// @param minScoreTerm the pool's current minScoreTerm parameter
    /// @return opens the first second an automatic repayment may run
    function opensAt(uint256 startAt, uint256 dueAt, uint256 window, uint256 minScoreTerm)
        internal
        pure
        returns (uint256 opens)
    {
        uint256 term = dueAt - startAt;
        opens = dueAt - (term < window ? term : window);
        if (term > minScoreTerm) {
            uint256 qualified = startAt + minScoreTerm;
            uint256 latest = term > MIN_ON_TIME ? dueAt - MIN_ON_TIME : startAt;
            uint256 floor = qualified < latest ? qualified : latest;
            if (floor > opens) opens = floor;
        }
        uint256 aged = startAt + MIN_AGE;
        if (aged > opens) opens = aged;
    }
}
