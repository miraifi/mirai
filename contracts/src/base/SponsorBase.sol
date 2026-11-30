// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

import {Line} from "../MiraiTypes.sol";
import {IMiraiPool} from "../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../interfaces/IIdentityRegistry.sol";

/// @title SponsorBase
/// @notice Shared plumbing for contracts that act as a MIRAI root sponsor: a sponsor identity the
///         contract owns (or operates), staking its USDG into the pool and unlocking free stake.
abstract contract SponsorBase is Ownable2Step, ReentrancyGuard, IERC721Receiver {
    using SafeERC20 for IERC20;

    IMiraiPool public immutable pool;
    IERC20 public immutable usdg;
    IIdentityRegistry public immutable registry;

    /// @notice The sponsor identity this contract vouches from.
    uint256 public sponsorId;
    /// @notice True once sponsorId is set (identity ids start at 0).
    bool public hasSponsorId;

    /// @notice The only address unlocked stake can go to. Set once with setPayout, then fixed forever.
    address public payout;

    event SponsorIdSet(uint256 indexed sponsorId);
    event PayoutSet(address indexed payout);
    event StakeFunded(address indexed from, uint256 assets, uint256 shares);
    event StakeUnlocked(address indexed to, uint256 shares, uint256 assets);

    error ZeroAddress();
    error ZeroAmount();
    error NoSponsorId();
    error SponsorNotAuthorized();
    error NotAgentOwner();
    error NotOurLine();
    error LoanOpen();
    error NotPool();
    error PayoutLocked();
    error PayoutNotSet();
    error NotPayout();

    constructor(IMiraiPool pool_, IERC20 usdg_, IIdentityRegistry registry_, address owner_) Ownable(owner_) {
        if (address(pool_) == address(0) || address(usdg_) == address(0) || address(registry_) == address(0)) {
            revert ZeroAddress();
        }
        pool = pool_;
        usdg = usdg_;
        registry = registry_;
    }

    // ---------------------------------------------------------------------------------------------
    // Identity
    // ---------------------------------------------------------------------------------------------

    /// @notice Use `id` as this contract's sponsor identity. The contract must own it, or be an
    ///         operator its owner approved in the pool.
    function setSponsorId(uint256 id) external onlyOwner {
        if (!pool.isAuthorized(id, address(this))) revert SponsorNotAuthorized();
        sponsorId = id;
        hasSponsorId = true;
        _afterSponsorIdSet(id);
        emit SponsorIdSet(id);
    }

    /// @notice Register a fresh identity owned by this contract and use it as the sponsor identity.
    function registerIdentity() external onlyOwner returns (uint256 id) {
        id = registry.register();
        sponsorId = id;
        hasSponsorId = true;
        _afterSponsorIdSet(id);
        emit SponsorIdSet(id);
    }

    /// @dev Hook for subclasses (e.g. to set a term cap or a default hook in the pool).
    function _afterSponsorIdSet(uint256 id) internal virtual {}

    // ---------------------------------------------------------------------------------------------
    // Stake
    // ---------------------------------------------------------------------------------------------

    /// @notice Set, once, the only wallet unlocked stake can ever be sent to (the protocol owner's own wallet).
    ///         After that nobody can change it, so even a leaked admin key cannot pull the capital elsewhere.
    function setPayout(address payout_) external onlyOwner {
        if (payout_ == address(0)) revert ZeroAddress();
        if (payout != address(0)) revert PayoutLocked();
        payout = payout_;
        emit PayoutSet(payout_);
    }

    /// @notice Unlock free stake from the pool and send the USDG to the payout wallet (`to` must be it).
    ///         Only idle capital comes out: the pool refuses to unlock what still backs a line or a locked fee,
    ///         or more than it holds in cash (money out on loan stays out until it is repaid).
    function unstake(uint256 shares, address to) external onlyOwner nonReentrant returns (uint256 assets) {
        _requirePayout(to);
        _requireSponsorId();
        assets = pool.removeStake(sponsorId, shares);
        usdg.safeTransfer(to, assets);
        emit StakeUnlocked(to, shares, assets);
    }

    /// @dev Stake `assets` of this contract's USDG under its sponsor identity (enrolling if needed).
    function _stake(uint256 assets) internal returns (uint256 shares) {
        _requireSponsorId();
        if (assets == 0) revert ZeroAmount();
        usdg.forceApprove(address(pool), assets);
        if (pool.sponsorInfo(sponsorId).enrolled) {
            shares = pool.addStake(sponsorId, assets);
        } else {
            shares = pool.enrollRoot(sponsorId, assets);
        }
        emit StakeFunded(msg.sender, assets, shares);
    }

    /// @dev Pull this sponsor's unclaimed fees from the pool into this contract.
    function _pullSponsorFees() internal returns (uint256 amount) {
        if (!hasSponsorId) return 0;
        if (pool.sponsorInfo(sponsorId).unclaimedFees == 0) return 0;
        amount = pool.claimSponsorFees(sponsorId, address(this));
    }

    /// @dev True when the agent's pool line is vouched by this contract's identity.
    function _isOurLine(Line memory l) internal view returns (bool) {
        return hasSponsorId && l.active && l.sponsorId == sponsorId;
    }

    /// @dev Money leaving a sponsor contract on the owner's order may only go to the locked payout wallet.
    function _requirePayout(address to) internal view {
        if (to == address(0)) revert ZeroAddress();
        if (payout == address(0)) revert PayoutNotSet();
        if (to != payout) revert NotPayout();
    }

    function _requireSponsorId() internal view {
        if (!hasSponsorId) revert NoSponsorId();
    }

    /// @inheritdoc IERC721Receiver
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
