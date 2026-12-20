// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IAcceptOwnership {
    function acceptOwnership() external;
}

interface IPoolPause {
    function pause() external;
}

interface IDeskPause {
    function setPaused(bool paused_) external;
}

/// @title MiraiGuard
/// @notice The owner of MIRAI's live contracts (pool, sponsor vaults, invite bond, seat oracle, compute desk, creator
///         fee splitter and seat funder).
///
///         Two roles, never the same powers:
///         - The timelock (an OpenZeppelin TimelockController with a 48-hour delay) is the only caller of `execute`.
///           Every setting, every payout and every change of owner therefore sits public on chain for the full delay
///           before it can happen, and anyone watching has two days to see it coming.
///         - The guardian is a fast key that can only stop new risk at once: pause the lending pool (new deposits,
///           stakes and borrows; repaying and withdrawing keep working) and pause new GPU hour buys and sessions
///           (open sessions still settle). It cannot unpause, change a setting, move a token or replace itself.
///
///         `accept` lets anyone finish a two-step ownership handover that a current owner started towards this
///         contract; it can never start one.
contract MiraiGuard {
    /// @notice The TimelockController that alone can call `execute` and `setGuardian`.
    address public immutable timelock;
    /// @notice The lending pool the guardian may pause.
    address public immutable pool;
    /// @notice The compute desk the guardian may pause.
    address public immutable computeDesk;
    /// @notice The fast key allowed to pause (0 = none).
    address public guardian;

    event GuardianSet(address indexed guardian);
    event Executed(address indexed target, uint256 value, bytes data);
    event PoolPaused(address indexed by);
    event ComputePaused(address indexed by);
    event Accepted(address indexed target);

    error ZeroAddress();
    error NotTimelock();
    error NotGuardian();

    constructor(address timelock_, address pool_, address computeDesk_, address guardian_) {
        if (timelock_ == address(0) || pool_ == address(0) || computeDesk_ == address(0)) revert ZeroAddress();
        timelock = timelock_;
        pool = pool_;
        computeDesk = computeDesk_;
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    modifier onlyTimelock() {
        if (msg.sender != timelock) revert NotTimelock();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian && msg.sender != timelock) revert NotGuardian();
        _;
    }

    /// @notice Make one owner call on a MIRAI contract. Only the timelock, so only after its delay.
    function execute(address target, uint256 value, bytes calldata data)
        external
        payable
        onlyTimelock
        returns (bytes memory result)
    {
        bool ok;
        (ok, result) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
        emit Executed(target, value, data);
    }

    /// @notice Name a new guardian, or 0 for none. Only the timelock.
    function setGuardian(address guardian_) external onlyTimelock {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Pause the lending pool now: new deposits, stakes and borrows stop; repay and withdraw keep working.
    function pausePool() external onlyGuardian {
        IPoolPause(pool).pause();
        emit PoolPaused(msg.sender);
    }

    /// @notice Pause new GPU hour buys and sessions now; open sessions still settle, cancel and reclaim.
    function pauseCompute() external onlyGuardian {
        IDeskPause(computeDesk).setPaused(true);
        emit ComputePaused(msg.sender);
    }

    /// @notice Finish a two-step ownership handover that `target`'s owner started towards this contract.
    function accept(address target) external {
        IAcceptOwnership(target).acceptOwnership();
        emit Accepted(target);
    }

    receive() external payable {}
}
