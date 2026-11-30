// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title AgentPausable
/// @notice A bounded emergency brake for the agent-side v2 contracts. One fixed guardian (the protocol Safe) may stop
///         the actions a contract marks with `whenNotHalted` until a time at most `MAX_HALT` ahead. The brake lifts by
///         itself; the guardian can renew it, shorten it or lift it (`halt(0)`). There is no other admin power, and
///         the actions that return money (revoke, end, withdraw, release) are never marked.
abstract contract AgentPausable {
    /// @notice The longest single halt.
    uint256 public constant MAX_HALT = 14 days;

    /// @notice The only address that may halt.
    address public immutable guardian;
    /// @notice Marked actions revert while block.timestamp < haltedUntil.
    uint64 public haltedUntil;

    event Halted(address indexed by, uint64 until);

    error NotGuardian(address caller);
    error HaltTooLong(uint256 until, uint256 latest);
    error IsHalted(uint64 until);
    error ZeroGuardian();

    constructor(address guardian_) {
        if (guardian_ == address(0)) revert ZeroGuardian();
        guardian = guardian_;
    }

    modifier whenNotHalted() {
        if (block.timestamp < haltedUntil) revert IsHalted(haltedUntil);
        _;
    }

    /// @notice Halt the marked actions until `until` (unix seconds, at most MAX_HALT ahead). `halt(0)` lifts it.
    function halt(uint64 until) external {
        if (msg.sender != guardian) revert NotGuardian(msg.sender);
        if (until > block.timestamp + MAX_HALT) revert HaltTooLong(until, block.timestamp + MAX_HALT);
        haltedUntil = until;
        emit Halted(msg.sender, until);
    }

    /// @notice True while the marked actions are halted.
    function isHalted() public view returns (bool) {
        return block.timestamp < haltedUntil;
    }
}
