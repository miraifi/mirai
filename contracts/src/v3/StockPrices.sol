// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {TokenStatus, TokenConfig, Watch, VaultRules} from "./StockTypes.sol";

/// @title StockPrices
/// @notice What a stock token counts for, and when it counts for nothing. A library of the third stock vault: it
///         runs inside the vault and holds neither money nor state of its own.
library StockPrices {
    uint256 internal constant BPS = 10_000;
    /// @dev Dividends move a token's share multiplier by a little; over 2% it is a split or something like it.
    uint256 internal constant SPLIT_BPS = 200;

    /// @notice The price new money goes out at: the lower of the feed's last two rounds, and only while everything
    ///         about the token looks ordinary.
    function lending(TokenConfig storage cfg, Watch storage w, VaultRules storage r, address token)
        external
        view
        returns (bool, uint256)
    {
        if (!cfg.listed || cfg.status != TokenStatus.Open) return (false, 0);
        // the token's transfers, or its issuer's own price, can be paused around a corporate action
        if (_flag(token, "paused()") || _flag(token, "oraclePaused()")) return (false, 0);
        if (_split(multiplierOf(token), cfg.multiplier)) return (false, 0);
        (bool ok, uint256 last, uint80 roundId) = _read(cfg, r.maxAge);
        if (!ok || roundId == 0) return (false, 0);
        try cfg.feed.getRoundData(roundId - 1) returns (uint80, int256 prev, uint256, uint256, uint80) {
            if (prev <= 0) return (false, 0);
            uint256 before = SafeCast.toUint256(prev);
            if (_movedOver(last, before, r.maxMoveBps)) return (false, 0);
            if (w.at != 0 && block.timestamp < uint256(w.at) + r.watchFor && _movedOver(last, w.price, r.maxJumpBps)) {
                return (false, 0);
            }
            return (true, Math.min(last, before));
        } catch {
            return (false, 0);
        }
    }

    /// @notice The feed's price for valuing tokens already held: positive and fresh.
    function usable(TokenConfig storage cfg, uint256 maxAge) external view returns (bool ok, uint256 price) {
        (ok, price,) = _read(cfg, maxAge);
    }

    /// @notice Tokens to keep for a defaulted loan: what was owed times `seizeBps`, never more than `held`. With no
    ///         price to go by, all of them.
    function unitsFor(TokenConfig storage cfg, VaultRules storage r, uint256 owed, uint256 held)
        external
        view
        returns (uint256)
    {
        (bool ok, uint256 price,) = _read(cfg, r.maxAge);
        if (!ok) return held;
        uint256 keep = Math.mulDiv(owed, r.seizeBps, BPS, Math.Rounding.Ceil);
        return Math.min(Math.mulDiv(keep, _scale(cfg), price * 1e6, Math.Rounding.Ceil), held);
    }

    /// @notice USDG value of `amount` at `price`.
    function value(TokenConfig storage cfg, uint256 amount, uint256 price) external view returns (uint256) {
        return Math.mulDiv(amount, price * 1e6, _scale(cfg));
    }

    /// @notice The token's share multiplier, 0 when it has none.
    function multiplierOf(address token) public view returns (uint256) {
        (bool ok, bytes memory out) = token.staticcall(abi.encodeWithSignature("uiMultiplier()"));
        return ok && out.length >= 32 ? abi.decode(out, (uint256)) : 0;
    }

    function _scale(TokenConfig storage cfg) private view returns (uint256) {
        return 10 ** (uint256(cfg.tokenDecimals) + cfg.feedDecimals);
    }

    /// @dev A token without the function simply never raises the flag.
    function _flag(address token, string memory signature) private view returns (bool) {
        (bool ok, bytes memory out) = token.staticcall(abi.encodeWithSignature(signature));
        return ok && out.length >= 32 && abi.decode(out, (uint256)) != 0;
    }

    function _split(uint256 current, uint256 listed) private pure returns (bool) {
        if (listed == 0 || current == 0) return current != listed;
        return _movedOver(current, listed, SPLIT_BPS);
    }

    function _movedOver(uint256 a, uint256 b, uint256 bps) private pure returns (bool) {
        uint256 diff = a > b ? a - b : b - a;
        return diff * BPS > b * bps;
    }

    function _read(TokenConfig storage cfg, uint256 maxAge) private view returns (bool, uint256, uint80) {
        if (!cfg.listed) return (false, 0, 0);
        try cfg.feed.latestRoundData() returns (uint80 rid, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) return (false, 0, rid);
            return (true, SafeCast.toUint256(answer), rid);
        } catch {
            return (false, 0, 0);
        }
    }
}
