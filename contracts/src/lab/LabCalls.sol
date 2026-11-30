// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Calls with a fixed gas allowance that never copy more than one word back.
/// @notice Used where a draft says a call must not be able to break the caller: hooks to backers, reads of an
///         asset at a default, creditors swept by a payee.
library LabCalls {
    error LabNotEnoughGasForCall(uint256 needed);

    /// @dev Reverts unless the callee can be given `limit` gas (63/64 rule plus a margin for the call itself).
    function _ensure(uint256 limit) private view {
        uint256 needed = (limit * 64) / 63 + 3_000;
        if (gasleft() < needed) revert LabNotEnoughGasForCall(needed);
    }

    /// @notice Call `target` with `data` and exactly `limit` gas. Returns success and the first word returned
    ///         (zero when fewer than 32 bytes came back), and whether exactly 0 or 32 bytes came back.
    function callLimited(address target, bytes memory data, uint256 limit) internal returns (bool ok, uint256 word, uint256 size) {
        _ensure(limit);
        assembly ("memory-safe") {
            mstore(0x00, 0)
            ok := call(limit, target, 0, add(data, 0x20), mload(data), 0x00, 0x20)
            size := returndatasize()
            word := mload(0x00)
        }
        if (size < 32) word = 0;
    }

    /// @notice Static version of callLimited.
    function staticLimited(address target, bytes memory data, uint256 limit) internal view returns (bool ok, uint256 word, uint256 size) {
        _ensure(limit);
        assembly ("memory-safe") {
            mstore(0x00, 0)
            ok := staticcall(limit, target, add(data, 0x20), mload(data), 0x00, 0x20)
            size := returndatasize()
            word := mload(0x00)
        }
        if (size < 32) word = 0;
    }

    /// @notice Static call with exactly `limit` gas, copying at most `maxOut` bytes back (fewer when fewer came).
    function staticCopy(address target, bytes memory data, uint256 limit, uint256 maxOut) internal view returns (bool ok, bytes memory out) {
        _ensure(limit);
        out = new bytes(maxOut);
        uint256 size;
        assembly ("memory-safe") {
            ok := staticcall(limit, target, add(data, 0x20), mload(data), add(out, 0x20), maxOut)
            size := returndatasize()
        }
        if (size < maxOut) {
            assembly ("memory-safe") {
                mstore(out, size)
            }
        }
    }

    /// @notice A read with all remaining gas that copies one word back; zero when it reverts or does not return
    ///         exactly 32 bytes. For reads no draft bounds (token decimals and balances).
    function readUintAll(address target, bytes memory data) internal view returns (uint256 word) {
        bool ok;
        uint256 size;
        assembly ("memory-safe") {
            mstore(0x00, 0)
            ok := staticcall(gas(), target, add(data, 0x20), mload(data), 0x00, 0x20)
            size := returndatasize()
            word := mload(0x00)
        }
        if (!ok || size != 32) word = 0;
    }

    /// @notice A uint read that counts as zero when it reverts or does not return exactly 32 bytes.
    function readUint(address target, bytes memory data, uint256 limit) internal view returns (uint256) {
        (bool ok, uint256 word, uint256 size) = staticLimited(target, data, limit);
        return ok && size == 32 ? word : 0;
    }
}
