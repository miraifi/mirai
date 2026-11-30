// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Line, AgentRecord} from "./MiraiTypes.sol";
import {IMiraiPool} from "./interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";

/// @title InviteBond
/// @notice An agent's owner locks a small USDG bond so the treasury can give the agent its first line.
///         The bond comes back once the agent has no line and no open loan and at least `minHold`
///         has passed since it was posted. If the agent defaults, anyone can send the bond to the safe.
contract InviteBond is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Bond {
        address poster;
        uint64 postedAt;
        uint128 amount;
    }

    IMiraiPool public immutable pool;
    IERC20 public immutable usdg;
    IIdentityRegistry public immutable registry;

    /// @notice Where slashed bonds go.
    address public safe;
    /// @notice Bond size (5 USDG).
    uint256 public bondAmount = 5e6;
    /// @notice Minimum time between posting and withdrawing (4 days).
    uint256 public minHold = 4 days;

    mapping(uint256 => Bond) internal _bonds;

    event BondPosted(uint256 indexed agentId, address indexed poster, uint256 amount);
    event BondWithdrawn(uint256 indexed agentId, address indexed to, uint256 amount);
    event BondSlashed(uint256 indexed agentId, address indexed to, uint256 amount);
    event BondParamsUpdated(uint256 bondAmount, uint256 minHold);
    event SafeUpdated(address safe);

    error ZeroAddress();
    error NotAgentOwner();
    error NotPoster();
    error BondExists();
    error NoBond();
    error AgentDefaulted();
    error NotDefaulted();
    error LineActive();
    error TooEarly();
    error InvalidParams();

    constructor(IMiraiPool pool_, IERC20 usdg_, IIdentityRegistry registry_, address safe_, address owner_)
        Ownable(owner_)
    {
        if (address(pool_) == address(0) || address(usdg_) == address(0) || address(registry_) == address(0)) {
            revert ZeroAddress();
        }
        if (safe_ == address(0)) revert ZeroAddress();
        pool = pool_;
        usdg = usdg_;
        registry = registry_;
        safe = safe_;
    }

    /// @notice Post the bond for an agent you own.
    function postBond(uint256 agentId) external nonReentrant {
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (_bonds[agentId].amount != 0) revert BondExists();
        if (pool.agentRecord(agentId).defaulted) revert AgentDefaulted();
        uint256 amount = bondAmount;
        _bonds[agentId] = Bond({
            poster: msg.sender, postedAt: SafeCast.toUint64(block.timestamp), amount: SafeCast.toUint128(amount)
        });
        usdg.safeTransferFrom(msg.sender, address(this), amount);
        emit BondPosted(agentId, msg.sender, amount);
    }

    /// @notice Withdraw the bond to its poster: no line, no open loan, no default, after minHold.
    function withdrawBond(uint256 agentId) external nonReentrant {
        Bond memory b = _bonds[agentId];
        if (b.amount == 0) revert NoBond();
        if (msg.sender != b.poster) revert NotPoster();
        if (block.timestamp < uint256(b.postedAt) + minHold) revert TooEarly();
        AgentRecord memory r = pool.agentRecord(agentId);
        if (r.defaulted) revert AgentDefaulted();
        Line memory l = pool.lines(agentId);
        if (l.active || r.openLoans != 0) revert LineActive();
        delete _bonds[agentId];
        usdg.safeTransfer(b.poster, b.amount);
        emit BondWithdrawn(agentId, b.poster, b.amount);
    }

    /// @notice Send a defaulted agent's bond to the safe. Anyone can call.
    function slash(uint256 agentId) external nonReentrant {
        Bond memory b = _bonds[agentId];
        if (b.amount == 0) revert NoBond();
        if (!pool.agentRecord(agentId).defaulted) revert NotDefaulted();
        delete _bonds[agentId];
        usdg.safeTransfer(safe, b.amount);
        emit BondSlashed(agentId, safe, b.amount);
    }

    /// @notice True if a bond is posted for the agent.
    function hasBond(uint256 agentId) external view returns (bool) {
        return _bonds[agentId].amount != 0;
    }

    function bondOf(uint256 agentId) external view returns (Bond memory) {
        return _bonds[agentId];
    }

    function setParams(uint256 bondAmount_, uint256 minHold_) external onlyOwner {
        if (bondAmount_ == 0 || bondAmount_ > 1_000e6 || minHold_ > 90 days) revert InvalidParams();
        bondAmount = bondAmount_;
        minHold = minHold_;
        emit BondParamsUpdated(bondAmount_, minHold_);
    }

    function setSafe(address safe_) external onlyOwner {
        if (safe_ == address(0)) revert ZeroAddress();
        safe = safe_;
        emit SafeUpdated(safe_);
    }
}
