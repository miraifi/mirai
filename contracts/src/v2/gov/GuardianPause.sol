// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @title GuardianPause
/// @notice The emergency brake every MIRAI v2 governance contract carries.
///
///         Two roles, never the same powers:
///         - The owner is the protocol's TimelockController (which the Safe proposes to and executes on). It holds
///           every setting, can halt the contract with no expiry (`setHalted`), can lift a running guardian pause
///           early (`liftPause`) and can name or remove the guardian.
///         - The guardian is a fast key. Its only power is `pause(duration)`: at most MAX_PAUSE long, never while a
///           pause is running (so it cannot extend one), and never within PAUSE_COOLDOWN of the end of the previous
///           one. It cannot unpause, lift, halt, unhalt, change a setting or move a token.
///
///         A stolen guardian key therefore stops new risk for at most MAX_PAUSE out of every
///         MAX_PAUSE + PAUSE_COOLDOWN, and the owner replaces it with one timelocked call.
///
///         Each inheriting contract decides which of its functions `whenNotPaused` guards. Exits (repaying, closing a
///         position, getting collateral back, settling a default) are never guarded.
/// @dev Ownership is two-step (Ownable2Step) and cannot be renounced, so nothing can strand a contract without owner.
abstract contract GuardianPause is Ownable2Step {
    /// @notice The longest one guardian pause can last.
    uint64 public constant MAX_PAUSE = 7 days;
    /// @notice After a guardian pause ends (or is lifted), the next one is refused for this long.
    uint64 public constant PAUSE_COOLDOWN = 7 days;

    /// @notice The address allowed to start a pause (0 = no guardian).
    address public guardian;
    /// @notice End of the running guardian pause, or of the last one (0 = never paused).
    uint64 public pausedUntil;
    /// @notice True while the owner has halted the contract. Only the owner clears it.
    bool public halted;

    /// @notice The owner named a new guardian.
    event GuardianSet(address indexed guardian);
    /// @notice The guardian paused the contract until `until`.
    event GuardianPaused(address indexed guardian, uint64 until);
    /// @notice The owner ended a running guardian pause early.
    event GuardianPauseLifted(uint64 at);
    /// @notice The owner halted (true) or resumed (false) the contract.
    event HaltSet(bool halted);

    error NotGuardian();
    error PauseRunning(uint64 until);
    error PauseCoolingDown(uint64 nextAllowed);
    error BadPauseDuration(uint256 duration);
    error ContractPaused();
    error RenounceDisabled();

    /// @param guardian_ the first guardian (may be 0: none)
    constructor(address guardian_) {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @dev Stops a call while the guardian pause runs or the owner has halted the contract.
    modifier whenNotPaused() {
        if (paused()) revert ContractPaused();
        _;
    }

    // ---------------------------------------------------------------------------------------------
    // Guardian
    // ---------------------------------------------------------------------------------------------

    /// @notice Start a pause of `duration` seconds (1 second to MAX_PAUSE). Guardian only.
    /// @dev Refused while a pause runs and until PAUSE_COOLDOWN after the last one ended.
    function pause(uint256 duration) external {
        address g = guardian;
        // with no guardian named (0), nobody may pause
        if (g == address(0) || msg.sender != g) revert NotGuardian();
        if (duration == 0 || duration > MAX_PAUSE) revert BadPauseDuration(duration);
        uint64 last = pausedUntil;
        if (block.timestamp < last) revert PauseRunning(last);
        if (last != 0 && block.timestamp < uint256(last) + PAUSE_COOLDOWN) {
            revert PauseCoolingDown(last + PAUSE_COOLDOWN);
        }
        uint64 until = SafeCast.toUint64(block.timestamp + duration);
        pausedUntil = until;
        emit GuardianPaused(msg.sender, until);
        _afterPauseChange();
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (the timelock)
    // ---------------------------------------------------------------------------------------------

    /// @notice Name a new guardian (0 removes it). Owner only.
    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice End a running guardian pause now. The cooldown counts from now. Owner only.
    function liftPause() external onlyOwner {
        if (block.timestamp < pausedUntil) {
            pausedUntil = uint64(block.timestamp);
            emit GuardianPauseLifted(uint64(block.timestamp));
            _afterPauseChange();
        }
    }

    /// @notice Halt (true) or resume (false) the contract, with no expiry. Owner only.
    function setHalted(bool on) external onlyOwner {
        _setHalted(on);
    }

    /// @notice Ownership cannot be renounced: a contract without owner could never be resumed or reconfigured.
    function renounceOwnership() public view virtual override onlyOwner {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice True while the guardian pause runs or the owner has halted the contract.
    function paused() public view returns (bool) {
        return halted || block.timestamp < pausedUntil;
    }

    /// @notice True while a guardian pause runs (ignores the owner's halt).
    function guardianPauseActive() public view returns (bool) {
        return block.timestamp < pausedUntil;
    }

    /// @notice First time the guardian may pause again (0 = now).
    function nextPauseAllowedAt() external view returns (uint256) {
        uint64 last = pausedUntil;
        if (last == 0) return 0;
        uint256 next = uint256(last) + PAUSE_COOLDOWN;
        return block.timestamp >= next ? 0 : next;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _setHalted(bool on) internal {
        if (halted == on) return;
        halted = on;
        emit HaltSet(on);
        _afterPauseChange();
    }

    /// @dev Called after every change of the pause state (guardian pause, lift, halt). The steward uses it to
    ///      mirror the state onto the pool.
    function _afterPauseChange() internal virtual {}
}
