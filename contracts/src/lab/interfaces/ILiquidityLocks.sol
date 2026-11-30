// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8463 (draft) Liquidity Locks: the interface as published in the draft.
interface ILiquidityLocks {
    struct LiquidityLock {
        address pool;
        bytes32 poolId;
        address position;
        uint256 positionId;
        uint256 amount;
        uint64 unlockAt;
        address beneficiary;
        address feeRecipient;
    }

    event LiquidityLockCreated(
        uint256 indexed lockId,
        address indexed pool,
        bytes32 indexed poolId,
        address position,
        uint256 positionId,
        uint256 amount,
        uint64 unlockAt,
        address beneficiary,
        address feeRecipient
    );
    event LiquidityLockExtended(uint256 indexed lockId, uint64 unlockAt);
    event LiquidityLockReleased(uint256 indexed lockId, address to);
    event LiquidityLockFeesCollected(uint256 indexed lockId, address to, uint256 amount0, uint256 amount1);

    function getLiquidityLock(uint256 lockId) external view returns (LiquidityLock memory);
    function liquidityLocksOfPool(address pool, bytes32 poolId, uint256 start, uint256 limit) external view returns (uint256[] memory);
    function lockedLiquidity(address pool, bytes32 poolId) external view returns (uint256 permanent, uint256 timed, uint64 earliestUnlock);
    function extendLiquidityLock(uint256 lockId, uint64 unlockAt) external;
    function releaseLiquidityLock(uint256 lockId) external;
    function collectLiquidityLockFees(uint256 lockId) external returns (uint256 amount0, uint256 amount1);
}
