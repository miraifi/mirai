// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {FullMath} from "./lib/FullMath.sol";

/// @notice The launchpad's fee ledger: creator fees are credited here and claimed by the recipient.
interface IFeeEscrow {
    function balanceOf(address recipient) external view returns (uint256);
    function claim() external returns (uint256 amount);
}

/// @notice The launchpad factory: only the current creator fee recipient may move the role.
interface ILaunchFactory {
    function transferCreatorFeeRecipient(address token, address newRecipient) external;
}

/// @notice The pool hook's launch record and the fees it holds for a pool until they are swept.
/// @dev Returned as one struct: all fields are static, so it decodes the same as the hook's 13 values.
struct HookLaunch {
    bool registered;
    bool memecoinIsCurrency0;
    address memecoin;
    address quoteToken;
    address creator;
    address buybackCreatorRecipient;
    uint16 creatorTaxBps;
    uint16 protocolFeeShareBps;
    uint16 buybackBurnBps;
    uint16 hookFeeBps;
    uint16 maxInternalPriceImpactBps;
    bool buybackEnabled;
    uint64 buybackVestingSeconds;
}

interface IPoolHook {
    function launches(bytes32 poolId) external view returns (HookLaunch memory);
    function pendingFees(bytes32 poolId, address token) external view returns (uint256);
    function pendingCreatorTax(bytes32 poolId, address token) external view returns (uint256);
    function pendingBuyback(bytes32 poolId, address token) external view returns (uint256);
}

/// @notice The pool's reference price (MiraiPoolPrice provides it): a sqrt price, token per ETH, Q64.96.
/// @dev source 1 = the hook's time-weighted mean, 2 = the standing price after a quiet window, 0 = none.
interface IPriceRef {
    function referencePrice() external view returns (uint256 sqrtPriceX96, uint8 source);
}

/// @title MiraiFeeSplitter
/// @notice Receives the token's creator fees and splits every claim on fixed rules: `baseBps` goes to
///         the staking side (the seat funder, which turns it into USDG for the seat vault that backs the
///         credit lines of $MIRAI stakers) and the rest to the team, and once the token's market cap
///         reaches `milestoneEth` the staking share rises to `boostedBps` for good. Anyone may claim and split.
///         The rules cannot be changed. The only way out is moving the creator fee role to another
///         address, which the owner must announce on chain `EXIT_DELAY` (30 days) ahead.
///         Fees earned before this contract became the creator fee recipient stay the team's: the launchpad
///         pays unswept fees to whoever holds the role when they are swept, so `activate` records what was
///         still owed for earlier trades (unswept in the hook plus already credited here) and the first
///         splits pay that amount to the team in full before any share is taken.
/// @dev The milestone stands for the launchpad's graduation. Tokens on its bonding-curve launches graduate
///      at 4.2 ETH raised over a 1.68 ETH virtual reserve: a market cap of (1.68 + 4.2)^2 / 1.68 = 20.58 ETH.
///      This token launched straight into its pool with no curve, so the same market cap is used. It is
///      measured in ETH: total supply divided by the pool's tokens per ETH at the reference price, which is
///      the hook's time-weighted mean (or the standing price after a quiet window). The milestone only
///      ever raises the staking share.
contract MiraiFeeSplitter is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    /// @notice How long a move of the creator fee role must wait after it is announced.
    uint256 public constant EXIT_DELAY = 30 days;

    IERC20 public immutable token;
    ILaunchFactory public immutable factory;
    IFeeEscrow public immutable escrow;
    IPoolHook public immutable hook;
    /// @notice The token's pool, keyed as the hook keys it.
    bytes32 public immutable poolId;
    address payable public immutable staking;
    address payable public immutable team;
    IPriceRef public immutable priceRef;
    /// @notice The market cap, in wei of ETH, that raises the staking share.
    uint256 public immutable milestoneEth;
    /// @notice The staking share before the milestone, in basis points.
    uint256 public immutable baseBps;
    /// @notice The staking share from the milestone on, in basis points.
    uint256 public immutable boostedBps;

    /// @notice True once `activate` has run; nothing is split before.
    bool public activated;
    uint256 public activatedAt;
    /// @notice Fees from before activation that are still to be paid to the team ahead of any split.
    uint256 public owedToTeam;
    /// @notice What `activate` recorded as earned before activation.
    uint256 public preActivationFees;

    bool public boosted;
    uint256 public boostedAt;
    uint256 public totalSplit;
    uint256 public totalToStaking;
    uint256 public totalToTeam;
    /// @notice Fees from before activation paid to the team so far.
    uint256 public totalEarlierPaid;

    address public exitTo;
    uint256 public exitReadyAt;

    event Received(address indexed from, uint256 amount);
    event Activated(uint256 preActivationFees, uint256 at);
    event PaidEarlierFees(uint256 amount, uint256 stillOwed);
    event Claimed(uint256 amount);
    event Split(uint256 amount, uint256 toStaking, uint256 toTeam, uint256 shareBps);
    event Boosted(uint256 marketCapEth, uint256 at);
    event ExitAnnounced(address indexed to, uint256 readyAt);
    event ExitCancelled(address indexed to);
    event ExitDone(address indexed to);
    event TokenSwept(address indexed token, uint256 amount);

    error ZeroAddress();
    error BadParams();
    error SendFailed();
    error NoExit();
    error ExitNotReady();
    error NotRecipient();
    error AlreadyActive();
    error NotActive();

    struct Config {
        address token;
        address factory;
        address escrow;
        address hook;
        bytes32 poolId;
        address staking;
        address team;
        address priceRef;
        uint256 milestoneEth;
        uint256 baseBps;
        uint256 boostedBps;
    }

    constructor(Config memory c, address owner_) Ownable(owner_) {
        if (
            c.token == address(0) || c.factory == address(0) || c.escrow == address(0) || c.hook == address(0) || c.staking == address(0)
                || c.team == address(0) || c.priceRef == address(0)
        ) revert ZeroAddress();
        if (c.baseBps > c.boostedBps || c.boostedBps > BPS || c.milestoneEth == 0) {
            revert BadParams();
        }
        token = IERC20(c.token);
        factory = ILaunchFactory(c.factory);
        escrow = IFeeEscrow(c.escrow);
        hook = IPoolHook(c.hook);
        poolId = c.poolId;
        staking = payable(c.staking);
        team = payable(c.team);
        priceRef = IPriceRef(c.priceRef);
        milestoneEth = c.milestoneEth;
        baseBps = c.baseBps;
        boostedBps = c.boostedBps;
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    /// @notice The staking share that applies now, in basis points.
    function shareBps() public view returns (uint256) {
        return boosted ? boostedBps : baseBps;
    }

    /// @notice The market cap in wei of ETH at the pool's reference price, and whether there was one.
    function marketCapEth() public view returns (uint256 cap, bool ok) {
        (uint256 sp, uint8 source) = priceRef.referencePrice();
        if (source == 0 || sp == 0) return (0, false);
        // ETH per token = 2^192 / sqrtP^2, so cap = supply * 2^96 / sqrtP * 2^96 / sqrtP
        cap = FullMath.mulDiv(FullMath.mulDiv(token.totalSupply(), 1 << 96, sp), 1 << 96, sp);
        ok = true;
    }

    /// @notice Fees credited to this contract and not yet claimed.
    function claimable() external view returns (uint256) {
        return escrow.balanceOf(address(this));
    }

    /// @notice The creator's part of the fees the hook still holds for the pool, as its next sweep would
    ///         pay it: the fee minus the protocol share and any buyback earmark, plus the creator tax.
    function hookCreatorPending() public view returns (uint256) {
        HookLaunch memory l = hook.launches(poolId);
        address quote = l.quoteToken;
        uint256 total = hook.pendingFees(poolId, quote);
        uint256 bucket = total - (total * l.protocolFeeShareBps) / BPS;
        uint256 earmark = hook.pendingBuyback(poolId, quote);
        if (earmark > bucket) earmark = bucket;
        return bucket - earmark + hook.pendingCreatorTax(poolId, quote);
    }

    /// @notice Start the rules. Callable by anyone once, after this contract holds the creator fee role.
    ///         Records the fees earned before now (still in the hook or already credited here) as owed to
    ///         the team.
    function activate() external nonReentrant {
        if (activated) revert AlreadyActive();
        if (hook.launches(poolId).creator != address(this)) revert NotRecipient();
        uint256 earlier = hookCreatorPending() + escrow.balanceOf(address(this));
        activated = true;
        activatedAt = block.timestamp;
        preActivationFees = earlier;
        owedToTeam = earlier;
        emit Activated(earlier, block.timestamp);
    }

    /// @notice Latch the boosted share once the market cap reaches the milestone. Anyone may call.
    function checkMilestone() public returns (bool) {
        if (!boosted) {
            (uint256 cap, bool ok) = marketCapEth();
            if (ok && cap >= milestoneEth) {
                boosted = true;
                boostedAt = block.timestamp;
                emit Boosted(cap, block.timestamp);
            }
        }
        return boosted;
    }

    /// @notice Claim this contract's fees from the escrow, then split everything it holds. Anyone may call.
    function claimAndSplit() external nonReentrant returns (uint256 toStaking, uint256 toTeam) {
        if (escrow.balanceOf(address(this)) != 0) {
            uint256 got = escrow.claim();
            emit Claimed(got);
        }
        return _split();
    }

    /// @notice Split the ETH this contract holds. Anyone may call.
    function split() external nonReentrant returns (uint256 toStaking, uint256 toTeam) {
        return _split();
    }

    function _split() internal returns (uint256 toStaking, uint256 toTeam) {
        if (!activated) revert NotActive();
        checkMilestone();
        uint256 amount = address(this).balance;
        if (amount == 0) return (0, 0);
        // fees from before activation go to the team first, in full
        uint256 owed = owedToTeam;
        uint256 earlier = owed < amount ? owed : amount;
        if (earlier != 0) {
            owedToTeam = owed - earlier;
            totalEarlierPaid += earlier;
            amount -= earlier;
            emit PaidEarlierFees(earlier, owed - earlier);
        }
        uint256 share = shareBps();
        toStaking = (amount * share) / BPS;
        uint256 teamShare = amount - toStaking;
        if (amount != 0) {
            totalSplit += amount;
            totalToStaking += toStaking;
            totalToTeam += teamShare;
            emit Split(amount, toStaking, teamShare, share);
        }
        toTeam = teamShare + earlier;
        _send(staking, toStaking);
        _send(team, toTeam);
    }

    /// @notice Send any ERC20 that lands here to the team. The fee stream itself is ETH.
    function sweepToken(address erc20) external nonReentrant {
        uint256 bal = IERC20(erc20).balanceOf(address(this));
        if (bal != 0) {
            IERC20(erc20).safeTransfer(team, bal);
            emit TokenSwept(erc20, bal);
        }
    }

    /// @notice Announce a move of the creator fee role to `to`, possible `EXIT_DELAY` from now.
    function announceExit(address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        exitTo = to;
        exitReadyAt = block.timestamp + EXIT_DELAY;
        emit ExitAnnounced(to, exitReadyAt);
    }

    /// @notice Drop an announced move.
    function cancelExit() external onlyOwner {
        address to = exitTo;
        if (to == address(0)) revert NoExit();
        exitTo = address(0);
        exitReadyAt = 0;
        emit ExitCancelled(to);
    }

    /// @notice Move the creator fee role once the announced wait is over. Fees already credited here stay
    ///         claimable and are still split by `claimAndSplit`.
    function executeExit() external onlyOwner nonReentrant {
        address to = exitTo;
        if (to == address(0)) revert NoExit();
        if (block.timestamp < exitReadyAt) revert ExitNotReady();
        exitTo = address(0);
        exitReadyAt = 0;
        factory.transferCreatorFeeRecipient(address(token), to);
        emit ExitDone(to);
    }

    function _send(address payable to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
    }
}
