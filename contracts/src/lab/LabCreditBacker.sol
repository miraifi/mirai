// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ICreditBacker, IBackedCreditLine} from "./interfaces/IBackedCreditLine.sol";

/// @title MIRAI Lab credit backer
/// @notice An ERC-8467 backer made for one person through the lab factory. Its owner funds it, gives a lender an
///         exact allowance, and stands it behind an agent's line with the agent owner's signed consent. It lets a draw
///         through when the amount and term are within the owner's rules, and keeps its own account of what it stands
///         behind from the lender's notifications.
contract LabCreditBacker is ICreditBacker, IERC165 {
    using SafeERC20 for IERC20;

    bool private _initialized;
    address public owner;
    address public asset;
    uint256 public maxLoan;
    uint64 public maxTerm;
    bool public paused;

    /// @notice What this backer stands behind per lender and agent, by its own account.
    mapping(address => mapping(uint256 => uint256)) public standing;
    /// @notice What this backer paid toward defaults per lender and agent.
    mapping(address => mapping(uint256 => uint256)) public lossesPaid;

    event BackerInitialized(address indexed owner, address indexed asset, uint256 maxLoan, uint64 maxTerm);
    event RulesSet(uint256 maxLoan, uint64 maxTerm, bool paused);
    event LenderAllowance(address indexed lender, uint256 amount);
    event StoodBehind(address indexed lender, uint256 indexed agentId, uint256 line);
    event DrawTold(address indexed lender, uint256 indexed agentId, uint256 indexed loanId);
    event DefaultTold(address indexed lender, uint256 indexed agentId, uint256 indexed loanId, uint256 principal, uint256 paid);
    event ReleaseTold(address indexed lender, uint256 indexed agentId, uint256 amount, uint8 reason);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error LabAlreadyInitialized();
    error LabNotOwner();
    error LabNotLender();
    error LabZeroAddress();

    constructor() {
        _initialized = true;
    }

    function initialize(address owner_, address asset_, uint256 maxLoan_, uint64 maxTerm_) external {
        if (_initialized) revert LabAlreadyInitialized();
        if (owner_ == address(0) || asset_ == address(0)) revert LabZeroAddress();
        _initialized = true;
        owner = owner_;
        asset = asset_;
        maxLoan = maxLoan_;
        maxTerm = maxTerm_;
        emit BackerInitialized(owner_, asset_, maxLoan_, maxTerm_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert LabNotOwner();
        _;
    }

    // ── ICreditBacker ──

    /// @notice Does not read msg.sender, so anyone can ask whether a draw would pass.
    function canBorrow(address lender, uint256 agentId, uint256 amount, uint64 term, uint256, address, address, address) external view returns (bool) {
        return !paused && amount <= maxLoan && term <= maxTerm && standing[lender][agentId] != 0;
    }

    function onBorrow(address lender, uint256 agentId, uint256 loanId) external {
        if (msg.sender != lender) revert LabNotLender();
        emit DrawTold(lender, agentId, loanId);
    }

    function onDefault(address lender, uint256 agentId, uint256 loanId, uint256 principal, uint256 paid) external {
        if (msg.sender != lender) revert LabNotLender();
        uint256 s = standing[lender][agentId];
        standing[lender][agentId] = principal < s ? s - principal : 0;
        lossesPaid[lender][agentId] += paid;
        emit DefaultTold(lender, agentId, loanId, principal, paid);
    }

    function onRelease(address lender, uint256 agentId, uint256 amount, uint8 reason) external {
        if (msg.sender != lender) revert LabNotLender();
        uint256 s = standing[lender][agentId];
        standing[lender][agentId] = amount < s ? s - amount : 0;
        emit ReleaseTold(lender, agentId, amount, reason);
    }

    // ── owner ──

    function setRules(uint256 maxLoan_, uint64 maxTerm_, bool paused_) external onlyOwner {
        maxLoan = maxLoan_;
        maxTerm = maxTerm_;
        paused = paused_;
        emit RulesSet(maxLoan_, maxTerm_, paused_);
    }

    /// @notice Exact allowance to a lender, so a default can charge this backer no more than that.
    function approveLender(address lender, uint256 amount) external onlyOwner {
        IERC20(asset).forceApprove(lender, amount);
        emit LenderAllowance(lender, amount);
    }

    /// @notice Stand behind `agentId`'s line at `lender` (or change its size) with the agent owner's consent.
    function back(address lender, uint256 agentId, uint256 line, uint256 deadline, bytes calldata ownerConsent) external onlyOwner {
        IBackedCreditLine(lender).setBacker(agentId, address(this), line, deadline, ownerConsent);
        standing[lender][agentId] = line;
        emit StoodBehind(lender, agentId, line);
    }

    function unback(address lender, uint256 agentId) external onlyOwner {
        IBackedCreditLine(lender).removeBacker(agentId);
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert LabZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(ICreditBacker).interfaceId;
    }
}
