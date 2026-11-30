// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {GuardianPause} from "./GuardianPause.sol";
import {ITreasuryStake, IReserveFunder} from "./interfaces/IGovDeps.sol";

/// @title RevenueRouter
/// @notice Where MIRAI's protocol revenue in USDG lands: the PoolSteward's reserve sweep, the vaults' and lanes'
///         collected sponsor fees, and $MIRAI creator fees once converted to USDG, all by plain transfer.
///
///         `distribute()` (anyone) splits what arrived since the last split into three legs and pays them:
///         - treasury: sent to the TreasurySponsor, then its `sweep()` stakes it under the treasury's root;
///         - buy: sent to BuyAndBack, which buys $MIRAI in small price-bounded chunks;
///         - reserve: added to the pool's protocol reserve (`fundReserve`).
///         Every arrival is split once, at the split of the moment it is distributed. A leg that cannot be paid (a
///         frozen address, an unset destination) keeps its share earmarked and is retried next time; it never holds
///         back the other legs and its share is never re-split.
///
///         USDG leaves only through those three legs. Any other token sent here by mistake can be rescued by the
///         owner (the timelock).
contract RevenueRouter is GuardianPause, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    /// @notice The buy leg's share never exceeds this.
    uint256 public constant MAX_BUY_BPS = 8_000;
    /// @notice The reserve leg's share never exceeds this.
    uint256 public constant MAX_RESERVE_BPS = 5_000;
    /// @notice A split smaller than this waits (dust arrivals add up).
    uint256 public constant MIN_SPLIT = 1e6;
    /// @notice Gas given to a leg's USDG transfer or reserve deposit; a caller must leave at least this for each leg
    ///         it pays, so it cannot make a leg fail on purpose by starving it.
    uint256 public constant TRANSFER_GAS = 150_000;
    /// @notice Gas given to the treasury's `sweep()` (best effort: the USDG is delivered before it runs).
    uint256 public constant STAKE_GAS = 400_000;

    /// @notice USDG.
    IERC20 public immutable usdg;
    /// @notice The pool, whose `fundReserve` the reserve leg calls.
    IReserveFunder public immutable pool;

    /// @notice The TreasurySponsor (treasury leg).
    address public treasury;
    /// @notice BuyAndBack (buy leg).
    address public buyAndBack;

    uint16 public treasuryBps;
    uint16 public buyBps;
    uint16 public reserveBps;

    /// @notice Split but not yet paid, per leg.
    uint256 public owedTreasury;
    uint256 public owedBuy;
    uint256 public owedReserve;

    /// @notice USDG split since deployment, and paid out, per leg.
    uint256 public totalSplit;
    uint256 public paidTreasury;
    uint256 public paidBuy;
    uint256 public paidReserve;

    event Split(uint256 arrived, uint256 toTreasury, uint256 toBuy, uint256 toReserve);
    event Distributed(uint256 sentTreasury, uint256 sentBuy, uint256 sentReserve);
    event LegFailed(uint8 indexed leg, uint256 amount);
    event SplitSet(uint256 treasuryBps, uint256 buyBps, uint256 reserveBps);
    event TreasurySet(address indexed treasury);
    event BuyAndBackSet(address indexed buyAndBack);
    event Rescued(address indexed token, address indexed to, uint256 amount);

    error ZeroAddress();
    error BadSplit();
    error NothingToDistribute();
    error NotEnoughGas();
    error CannotRescueUsdg();

    /// @notice Leg ids in `LegFailed`.
    uint8 public constant LEG_TREASURY = 1;
    uint8 public constant LEG_BUY = 2;
    uint8 public constant LEG_RESERVE = 3;

    /// @param usdg_ USDG
    /// @param pool_ the deployed MiraiPool (reserve leg)
    /// @param treasury_ the TreasurySponsor (may be 0 until set; its share waits)
    /// @param buyAndBack_ BuyAndBack (may be 0 until set; its share waits)
    /// @param owner_ the TimelockController
    /// @param guardian_ the guardian (pause of `distribute` only)
    constructor(
        IERC20 usdg_,
        IReserveFunder pool_,
        address treasury_,
        address buyAndBack_,
        address owner_,
        address guardian_
    ) Ownable(owner_) GuardianPause(guardian_) {
        if (address(usdg_) == address(0) || address(pool_) == address(0)) revert ZeroAddress();
        usdg = usdg_;
        pool = pool_;
        treasury = treasury_;
        buyAndBack = buyAndBack_;
        (treasuryBps, buyBps, reserveBps) = (5_000, 3_000, 2_000);
        emit TreasurySet(treasury_);
        emit BuyAndBackSet(buyAndBack_);
        emit SplitSet(5_000, 3_000, 2_000);
    }

    // ---------------------------------------------------------------------------------------------
    // Anyone
    // ---------------------------------------------------------------------------------------------

    /// @notice Split what arrived since the last split and pay every leg that can be paid.
    /// @return sentTreasury USDG paid to the treasury leg
    /// @return sentBuy USDG paid to the buy leg
    /// @return sentReserve USDG paid to the reserve leg
    function distribute()
        external
        nonReentrant
        whenNotPaused
        returns (uint256 sentTreasury, uint256 sentBuy, uint256 sentReserve)
    {
        _split();
        if (owedTreasury + owedBuy + owedReserve == 0) revert NothingToDistribute();

        sentTreasury = _payTreasury();
        sentBuy = _payBuy();
        sentReserve = _payReserve();
        emit Distributed(sentTreasury, sentBuy, sentReserve);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (timelock)
    // ---------------------------------------------------------------------------------------------

    /// @notice Set the split for future arrivals. Shares add to 10,000; buy <= 8,000; reserve <= 5,000. Amounts
    ///         already split keep the split of their time.
    function setSplit(uint256 treasuryBps_, uint256 buyBps_, uint256 reserveBps_) external onlyOwner {
        if (treasuryBps_ + buyBps_ + reserveBps_ != BPS || buyBps_ > MAX_BUY_BPS || reserveBps_ > MAX_RESERVE_BPS) {
            revert BadSplit();
        }
        treasuryBps = SafeCast.toUint16(treasuryBps_);
        buyBps = SafeCast.toUint16(buyBps_);
        reserveBps = SafeCast.toUint16(reserveBps_);
        emit SplitSet(treasuryBps_, buyBps_, reserveBps_);
    }

    /// @notice Name the treasury leg's destination (what it is owed follows the new address).
    function setTreasury(address treasury_) external onlyOwner {
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice Name the buy leg's destination (what it is owed follows the new address).
    function setBuyAndBack(address buyAndBack_) external onlyOwner {
        buyAndBack = buyAndBack_;
        emit BuyAndBackSet(buyAndBack_);
    }

    /// @notice Send a token other than USDG that reached this contract by mistake.
    function rescue(IERC20 token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (address(token) == address(usdg)) revert CannotRescueUsdg();
        if (to == address(0)) revert ZeroAddress();
        token.safeTransfer(to, amount);
        emit Rescued(address(token), to, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice USDG that arrived and was not split yet.
    function unsplit() public view returns (uint256) {
        uint256 bal = usdg.balanceOf(address(this));
        uint256 owed = owedTreasury + owedBuy + owedReserve;
        return bal > owed ? bal - owed : 0;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _split() internal {
        uint256 arrived = unsplit();
        if (arrived < MIN_SPLIT) return;
        uint256 t = arrived * treasuryBps / BPS;
        uint256 b = arrived * buyBps / BPS;
        uint256 r = arrived - t - b;
        owedTreasury += t;
        owedBuy += b;
        owedReserve += r;
        totalSplit += arrived;
        emit Split(arrived, t, b, r);
    }

    function _payTreasury() internal returns (uint256 sent) {
        uint256 amount = owedTreasury;
        address to = treasury;
        if (amount == 0 || to == address(0)) return 0;
        if (!_tryTransfer(to, amount)) {
            emit LegFailed(LEG_TREASURY, amount);
            return 0;
        }
        owedTreasury = 0;
        paidTreasury += amount;
        // the USDG is the treasury's now; staking it is a convenience anyone can repeat with treasury.sweep()
        // (a call to an address without code would revert outside the try, so it is skipped)
        if (to.code.length != 0) {
            try ITreasuryStake(to).sweep{gas: STAKE_GAS}() {} catch {}
        }
        return amount;
    }

    function _payBuy() internal returns (uint256 sent) {
        uint256 amount = owedBuy;
        address to = buyAndBack;
        if (amount == 0 || to == address(0)) return 0;
        if (!_tryTransfer(to, amount)) {
            emit LegFailed(LEG_BUY, amount);
            return 0;
        }
        owedBuy = 0;
        paidBuy += amount;
        return amount;
    }

    function _payReserve() internal returns (uint256 sent) {
        uint256 amount = owedReserve;
        if (amount == 0) return 0;
        _requireLegGas();
        usdg.forceApprove(address(pool), amount);
        try pool.fundReserve{gas: TRANSFER_GAS}(amount) {
            owedReserve = 0;
            paidReserve += amount;
            sent = amount;
        } catch {
            emit LegFailed(LEG_RESERVE, amount);
        }
        usdg.forceApprove(address(pool), 0);
    }

    /// @dev A failed leg only waits for the next call, but a caller must not be able to cause that on purpose.
    function _requireLegGas() internal view {
        if (gasleft() < TRANSFER_GAS + TRANSFER_GAS / 63 + 20_000) revert NotEnoughGas();
    }

    /// @dev A USDG transfer that reports failure instead of reverting: gas-capped, at most one word of reply read.
    function _tryTransfer(address to, uint256 amount) internal returns (bool ok) {
        bytes memory data = abi.encodeCall(IERC20.transfer, (to, amount));
        address token = address(usdg);
        _requireLegGas();
        uint256 g = TRANSFER_GAS;
        bool success;
        uint256 replySize;
        uint256 word;
        assembly ("memory-safe") {
            success := call(g, token, 0, add(data, 0x20), mload(data), 0, 0x20)
            replySize := returndatasize()
            word := mload(0)
        }
        // a token that returns nothing counts as success only if the call succeeded and it is a contract
        if (!success) return false;
        if (replySize == 0) return token.code.length != 0;
        return replySize >= 32 && word == 1;
    }
}
