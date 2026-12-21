// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Test stand-in for the v4 PoolManager's raw storage: sqrt price and liquidity per pool id.
contract MockV4Manager {
    mapping(bytes32 => bytes32) internal _slots;

    function extsload(bytes32 slot) external view returns (bytes32) {
        return _slots[slot];
    }

    function setSqrt(bytes32 poolId, uint160 sqrtPriceX96) public {
        _slots[_state(poolId)] = bytes32(uint256(sqrtPriceX96));
    }

    function setLiquidity(bytes32 poolId, uint128 l) external {
        _slots[bytes32(uint256(_state(poolId)) + 3)] = bytes32(uint256(l));
    }

    /// @notice Price of currency1 per currency0 as num/den in base units.
    function setPrice(bytes32 poolId, uint256 num, uint256 den) external {
        // sqrt(num/den) * 2^96
        setSqrt(poolId, uint160(Math.sqrt(Math.mulDiv(num, 2 ** 192, den))));
    }

    function _state(bytes32 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, uint256(6)));
    }
}
