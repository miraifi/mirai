// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ILiquidityLocks} from "./interfaces/ILiquidityLocks.sol";

/// @dev What the locker reads from the lab's position manager.
interface ILabPositionsForLock {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
    function positionInfo(uint256 tokenId) external view returns (address pool, uint128 liquidity);
    function collect(uint256 tokenId, address recipient, uint256 amount0Max, uint256 amount1Max) external returns (uint256 amount0, uint256 amount1);
}

/// @title MIRAI Lab liquidity locker
/// @notice ERC-8463: holds pool tokens (any v2-style pair, whose pool is the token itself) or positions of the lab's
///         position manager until a time, or for good. Anyone releases a lapsed lock to its beneficiary, anyone collects
///         a locked position's fees for its fee recipient, and only the beneficiary extends. Per pool it keeps the
///         permanent and timed sums and a min-heap of unlock times, so `lockedLiquidity` costs the same for any number
///         of locks.
contract LabLiquidityLocker is ILiquidityLocks, IERC165, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant PERMANENT = type(uint64).max;

    struct PoolBook {
        uint256 permanent;
        uint256 timed;
        uint256[] ids;
        uint256[] heap;
    }

    address public immutable positionManager;
    LiquidityLock[] private _locks;
    mapping(bytes32 => PoolBook) private _books;
    mapping(uint256 => uint256) private _heapPos;

    error LabZeroAmount();
    error LabUnlockNotLater();
    error LabZeroBeneficiary();
    error LabZeroPositionId();
    error LabZeroFeeRecipient();
    error LabManagerNotAccepted(address manager);
    error LabNoLiquidity();
    error LabNotHeld();
    error LabNoSuchLock(uint256 lockId);
    error LabReleased(uint256 lockId);
    error LabNotBeneficiary();
    error LabStillLocked(uint64 unlockAt);
    error LabPermanentLock();
    error LabNotPosition();
    error LabTookTooMuch();

    constructor(address positionManager_) {
        positionManager = positionManager_;
    }

    function lockCount() external view returns (uint256) {
        return _locks.length;
    }

    // ── creating ──

    /// @notice Lock `amount` of a v2-style pool token. The lock records what arrived.
    function lockPoolTokens(address poolToken, uint256 amount, uint64 unlockAt, address beneficiary) external nonReentrant returns (uint256 lockId) {
        if (amount == 0) revert LabZeroAmount();
        if (unlockAt <= block.timestamp) revert LabUnlockNotLater();
        if (beneficiary == address(0)) revert LabZeroBeneficiary();
        uint256 before = IERC20(poolToken).balanceOf(address(this));
        IERC20(poolToken).safeTransferFrom(msg.sender, address(this), amount);
        uint256 got = IERC20(poolToken).balanceOf(address(this)) - before;
        if (got == 0) revert LabZeroAmount();
        if (got > amount) got = amount;
        lockId = _create(LiquidityLock(poolToken, bytes32(0), poolToken, 0, got, unlockAt, beneficiary, address(0)));
    }

    /// @notice Lock a position of the lab's position manager. The caller approves this locker for it first.
    function lockPosition(address manager, uint256 positionId, uint64 unlockAt, address beneficiary, address feeRecipient)
        external
        nonReentrant
        returns (uint256 lockId)
    {
        if (manager != positionManager || manager == address(0)) revert LabManagerNotAccepted(manager);
        if (positionId == 0) revert LabZeroPositionId();
        if (feeRecipient == address(0)) revert LabZeroFeeRecipient();
        if (beneficiary == address(0)) revert LabZeroBeneficiary();
        if (unlockAt <= block.timestamp) revert LabUnlockNotLater();
        ILabPositionsForLock pm = ILabPositionsForLock(manager);
        pm.transferFrom(msg.sender, address(this), positionId);
        if (pm.ownerOf(positionId) != address(this)) revert LabNotHeld();
        (address pool, uint128 liq) = pm.positionInfo(positionId);
        if (liq == 0) revert LabNoLiquidity();
        lockId = _create(LiquidityLock(pool, bytes32(0), manager, positionId, liq, unlockAt, beneficiary, feeRecipient));
    }

    function _create(LiquidityLock memory l) private returns (uint256 lockId) {
        _locks.push(l);
        lockId = _locks.length;
        PoolBook storage b = _books[_poolKey(l.pool, l.poolId)];
        b.ids.push(lockId);
        if (l.unlockAt == PERMANENT) {
            b.permanent += l.amount;
        } else {
            b.timed += l.amount;
            _heapPush(b, lockId);
        }
        emit LiquidityLockCreated(lockId, l.pool, l.poolId, l.position, l.positionId, l.amount, l.unlockAt, l.beneficiary, l.feeRecipient);
    }

    // ── extending, releasing, fees ──

    function extendLiquidityLock(uint256 lockId, uint64 unlockAt) external nonReentrant {
        LiquidityLock storage l = _live(lockId);
        if (msg.sender != l.beneficiary) revert LabNotBeneficiary();
        if (unlockAt <= l.unlockAt) revert LabUnlockNotLater();
        PoolBook storage b = _books[_poolKey(l.pool, l.poolId)];
        l.unlockAt = unlockAt;
        if (unlockAt == PERMANENT) {
            b.timed -= l.amount;
            b.permanent += l.amount;
            _heapRemove(b, lockId);
        } else {
            _siftDown(b, _heapPos[lockId] - 1);
        }
        emit LiquidityLockExtended(lockId, unlockAt);
    }

    function releaseLiquidityLock(uint256 lockId) external nonReentrant {
        LiquidityLock storage l = _live(lockId);
        if (l.unlockAt == PERMANENT) revert LabPermanentLock();
        if (block.timestamp < l.unlockAt) revert LabStillLocked(l.unlockAt);
        uint256 amount = l.amount;
        PoolBook storage b = _books[_poolKey(l.pool, l.poolId)];
        b.timed -= amount;
        _heapRemove(b, lockId);
        l.amount = 0;
        if (l.positionId != 0) {
            ILabPositionsForLock(l.position).transferFrom(address(this), l.beneficiary, l.positionId);
        } else {
            uint256 before = IERC20(l.position).balanceOf(address(this));
            IERC20(l.position).safeTransfer(l.beneficiary, amount);
            if (before - IERC20(l.position).balanceOf(address(this)) > amount) revert LabTookTooMuch();
        }
        emit LiquidityLockReleased(lockId, l.beneficiary);
    }

    function collectLiquidityLockFees(uint256 lockId) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        LiquidityLock storage l = _live(lockId);
        if (l.positionId == 0) revert LabNotPosition();
        (amount0, amount1) = ILabPositionsForLock(l.position).collect(l.positionId, l.feeRecipient, type(uint256).max, type(uint256).max);
        emit LiquidityLockFeesCollected(lockId, l.feeRecipient, amount0, amount1);
    }

    // ── reading ──

    function getLiquidityLock(uint256 lockId) external view returns (LiquidityLock memory) {
        if (lockId == 0 || lockId > _locks.length) revert LabNoSuchLock(lockId);
        return _locks[lockId - 1];
    }

    function liquidityLocksOfPool(address pool, bytes32 poolId, uint256 start, uint256 limit) external view returns (uint256[] memory out) {
        uint256[] storage ids = _books[_poolKey(pool, poolId)].ids;
        if (start >= ids.length) return new uint256[](0);
        uint256 end = ids.length - start < limit ? ids.length : start + limit;
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; ++i) out[i - start] = ids[i];
    }

    function lockedLiquidity(address pool, bytes32 poolId) external view returns (uint256 permanent, uint256 timed, uint64 earliestUnlock) {
        PoolBook storage b = _books[_poolKey(pool, poolId)];
        permanent = b.permanent;
        timed = b.timed;
        if (b.heap.length != 0) earliestUnlock = _locks[b.heap[0] - 1].unlockAt;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(ILiquidityLocks).interfaceId;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    // ── internals ──

    function _live(uint256 lockId) private view returns (LiquidityLock storage l) {
        if (lockId == 0 || lockId > _locks.length) revert LabNoSuchLock(lockId);
        l = _locks[lockId - 1];
        if (l.amount == 0) revert LabReleased(lockId);
    }

    function _poolKey(address pool, bytes32 poolId) private pure returns (bytes32) {
        return keccak256(abi.encode(pool, poolId));
    }

    function _key(uint256 lockId) private view returns (uint64) {
        return _locks[lockId - 1].unlockAt;
    }

    function _heapPush(PoolBook storage b, uint256 lockId) private {
        b.heap.push(lockId);
        _heapPos[lockId] = b.heap.length;
        _siftUp(b, b.heap.length - 1);
    }

    function _heapRemove(PoolBook storage b, uint256 lockId) private {
        uint256 i = _heapPos[lockId] - 1;
        uint256 last = b.heap.length - 1;
        if (i != last) {
            uint256 moved = b.heap[last];
            b.heap[i] = moved;
            _heapPos[moved] = i + 1;
        }
        b.heap.pop();
        delete _heapPos[lockId];
        if (i < b.heap.length) {
            _siftUp(b, i);
            _siftDown(b, _heapPos[b.heap[i]] - 1);
        }
    }

    function _siftUp(PoolBook storage b, uint256 i) private {
        while (i != 0) {
            uint256 parent = (i - 1) / 2;
            if (_key(b.heap[parent]) <= _key(b.heap[i])) break;
            _swap(b, i, parent);
            i = parent;
        }
    }

    function _siftDown(PoolBook storage b, uint256 i) private {
        uint256 n = b.heap.length;
        while (true) {
            uint256 l = 2 * i + 1;
            if (l >= n) break;
            uint256 smallest = l;
            uint256 r = l + 1;
            if (r < n && _key(b.heap[r]) < _key(b.heap[l])) smallest = r;
            if (_key(b.heap[i]) <= _key(b.heap[smallest])) break;
            _swap(b, i, smallest);
            i = smallest;
        }
    }

    function _swap(PoolBook storage b, uint256 i, uint256 j) private {
        uint256 a = b.heap[i];
        uint256 c = b.heap[j];
        b.heap[i] = c;
        b.heap[j] = a;
        _heapPos[c] = i + 1;
        _heapPos[a] = j + 1;
    }
}
