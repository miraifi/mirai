// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title DefaultBreaker
/// @notice A loss counter for sponsor roots that open lines on their own rules. Every default a root's line takes is
///         added to the current window; once the window's loss reaches the limit, the breaker trips and the root opens
///         and grows no line until its owner clears it. Lines already vouched keep working (repayments and exits
///         never stop).
/// @dev Windows are fixed, not sliding: a window starts at the first loss after the previous one ended.
abstract contract DefaultBreaker {
    /// @notice Start of the current loss window.
    uint64 public breakerWindowStart;
    /// @notice Loss (principal + fee) recorded in the current window.
    uint256 public breakerWindowLoss;
    /// @notice True once the window's loss reached the limit; only the owner clears it.
    bool public breakerTripped;

    event BreakerLoss(uint256 loss, uint256 windowLoss);
    event BreakerTripped(uint256 windowLoss, uint256 limit);
    event BreakerCleared();

    error BreakerIsTripped();

    /// @dev Add `loss` to the window (rolling it first if `window` has passed) and trip at `limit`.
    function _recordLoss(uint256 loss, uint256 window, uint256 limit) internal {
        if (block.timestamp >= uint256(breakerWindowStart) + window) {
            breakerWindowStart = uint64(block.timestamp);
            breakerWindowLoss = 0;
        }
        uint256 w = breakerWindowLoss + loss;
        breakerWindowLoss = w;
        emit BreakerLoss(loss, w);
        if (!breakerTripped && w >= limit) {
            breakerTripped = true;
            emit BreakerTripped(w, limit);
        }
    }

    /// @dev Reset the breaker and start a fresh window.
    function _clearBreaker() internal {
        breakerTripped = false;
        breakerWindowLoss = 0;
        breakerWindowStart = uint64(block.timestamp);
        emit BreakerCleared();
    }

    function _requireBreakerOk() internal view {
        if (breakerTripped) revert BreakerIsTripped();
    }
}
