// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Params, Consent, LoanStatus, Loan, Line, AgentRecord, Sponsor, SponsorView} from "./MiraiTypes.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "./interfaces/ISponsorHook.sol";

/// @title MiraiPool
/// @notice One USDG pool that lends to ERC-8004 AI agents. Every agent line is vouched by one root
///         sponsor out of that sponsor's own locked pool shares, so a default is paid by the sponsor
///         who vouched it and the lender share price never falls.
/// @dev Accounting:
///      backing(r)   = value of r's locked shares
///      free(r)      = backing(r) - delegatedOut(r) - feeLocked(r)
///      available(a) = delegatedIn(a) - principalOut(a)
///      totalAssets  = liquid + totalPrincipalOut   (reserve and unclaimed sponsor fees are excluded)
///      Shares use a virtual offset of 1e6 shares / 1 asset (shares have 12 decimals).
contract MiraiPool is Ownable2Step, ReentrancyGuard, Pausable, EIP712 {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    // ---------------------------------------------------------------------------------------------
    // Constants
    // ---------------------------------------------------------------------------------------------

    /// @notice Virtual shares added to totalShares in conversions (inflation-attack guard).
    uint256 public constant VIRTUAL_SHARES = 1e6;
    /// @notice Virtual assets added to totalAssets in conversions.
    uint256 public constant VIRTUAL_ASSETS = 1;
    /// @notice One whole share (shares have 12 decimals).
    uint256 public constant ONE_SHARE = 1e12;
    uint256 public constant BPS = 10_000;
    /// @notice The fee period: feeBps is charged per this many seconds of term.
    uint256 public constant FEE_PERIOD = 30 days;
    /// @notice The most premium a sponsor may charge (2% per 30 days).
    uint256 public constant MAX_PREMIUM_BPS = 200;
    /// @notice Gas forwarded to a sponsor's onDefault hook.
    uint256 public constant HOOK_GAS = 800_000;

    /// @notice EIP-712 typehash of {Consent}.
    bytes32 public constant CONSENT_TYPEHASH = keccak256(
        "Consent(uint256 agentId,uint256 sponsorId,address owner,uint256 maxPremiumBps,uint256 nonce,uint256 deadline)"
    );

    // ---------------------------------------------------------------------------------------------
    // Immutable configuration
    // ---------------------------------------------------------------------------------------------

    /// @notice The pool asset (USDG, 6 decimals).
    IERC20 public immutable asset;
    /// @notice The ERC-8004 identity registry.
    IIdentityRegistry public immutable registry;

    // ---------------------------------------------------------------------------------------------
    // State
    // ---------------------------------------------------------------------------------------------

    Params internal _params;

    /// @notice All pool shares: lender shares plus sponsors' locked shares.
    uint256 public totalShares;
    /// @notice USDG held for shareholders (excludes the reserve and unclaimed sponsor fees).
    uint256 public liquid;
    /// @notice Sum of outstanding principal over all open loans.
    uint256 public totalPrincipalOut;
    /// @notice Protocol reserve (not part of lender assets).
    uint256 public reserve;
    /// @notice Sum of unclaimed sponsor fees (not part of lender assets).
    uint256 public totalSponsorFees;
    /// @notice Loss that reached shareholders. Stays 0 by construction; tracked for the invariant suite.
    uint256 public totalBadDebt;

    uint256 public loanCount;
    uint256 public defaultCount;
    uint256 public repaidCount;
    /// @notice Sum of principal repaid.
    uint256 public totalRepaid;
    /// @notice Sum of principal lent.
    uint256 public totalLent;

    /// @notice Free (lender) shares per address.
    mapping(address => uint256) public sharesOf;
    /// @notice Timestamp of the address's last deposit as receiver (early-exit fee window).
    mapping(address => uint256) public lastDepositAt;
    /// @notice Number of defaults by agents owned (at borrow) by this address.
    mapping(address => uint256) public ownerDefaults;
    /// @notice Custodian addresses whose agents can still borrow after an owner default.
    mapping(address => bool) public isCustodian;
    /// @notice Used or cancelled consent nonces per agent owner.
    mapping(address => mapping(uint256 => bool)) public consentNonceUsed;
    /// @notice Number of defaults of an agent while vouched by a given sponsor.
    mapping(uint256 => mapping(uint256 => uint256)) public defaultsUnder;

    mapping(uint256 => Sponsor) internal _sponsors;
    mapping(uint256 => Line) internal _lines;
    mapping(uint256 => AgentRecord) internal _records;
    mapping(uint256 => Loan) internal _loans;
    /// identityId => identity owner => operator => allowed
    mapping(uint256 => mapping(address => mapping(address => bool))) internal _operators;

    // ---------------------------------------------------------------------------------------------
    // Events (names and arguments are relied on by the indexer)
    // ---------------------------------------------------------------------------------------------

    event Deposited(address indexed lender, address indexed receiver, uint256 assets, uint256 shares);
    event Withdrawn(address indexed owner, address indexed receiver, uint256 assets, uint256 shares, uint256 fee);
    event RootEnrolled(uint256 indexed sponsorId, address indexed owner, uint256 assets, uint256 shares);
    event StakeAdded(uint256 indexed sponsorId, uint256 assets, uint256 shares);
    event StakeRemoved(uint256 indexed sponsorId, uint256 assets, uint256 shares);
    event Vouched(
        uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 premiumBps, uint256 newLine
    );
    event Unvouched(uint256 indexed sponsorId, uint256 indexed agentId, uint256 amount, uint256 newLine);
    event Borrowed(
        uint256 indexed loanId,
        uint256 indexed agentId,
        uint256 indexed sponsorId,
        uint256 principal,
        uint256 fee,
        uint256 term,
        uint256 dueAt,
        address to
    );
    event Repaid(
        uint256 indexed loanId,
        uint256 indexed agentId,
        uint256 indexed sponsorId,
        uint256 principal,
        uint256 fee,
        address payer,
        bool late
    );
    event Defaulted(
        uint256 indexed loanId, uint256 indexed agentId, uint256 indexed sponsorId, uint256 owed, uint256 sharesBurned
    );
    event Left(uint256 indexed agentId, uint256 indexed sponsorId);
    event SponsorFeesClaimed(uint256 indexed sponsorId, address indexed to, uint256 amount);
    event ParamsUpdated();
    event OperatorSet(uint256 indexed identityId, address indexed operator, bool allowed);

    // auxiliary events
    event CustodianSet(address indexed account, bool allowed);
    event ReserveFunded(address indexed from, uint256 amount);
    event ReserveWithdrawn(address indexed to, uint256 amount);
    event KeeperBountyPaid(uint256 indexed loanId, address indexed keeper, uint256 amount);
    event SponsorHookSet(uint256 indexed sponsorId, address hook);
    event SponsorMaxTermSet(uint256 indexed sponsorId, uint256 maxTerm);
    event SponsorHookCalled(uint256 indexed loanId, address indexed hook, bool success);
    event ConsentNonceCancelled(address indexed owner, uint256 nonce);

    // ---------------------------------------------------------------------------------------------
    // Errors
    // ---------------------------------------------------------------------------------------------

    error ZeroAmount();
    error ZeroAddress();
    error ZeroShares();
    error Slippage();
    error InsufficientShares();
    error InsufficientLiquidity();
    error NotAuthorized();
    error AlreadyEnrolled();
    error NotEnrolled();
    error BelowMinStake();
    error InsufficientFree();
    error PremiumTooHigh();
    error ConsentMismatch();
    error ConsentExpired();
    error ConsentOwnerChanged();
    error ConsentReplayed();
    error PremiumNotConsented();
    error BadSignature();
    error AgentHasOtherSponsor();
    error NotLineSponsor();
    error NoLine();
    error AgentDefaulted();
    error OwnerDefaulted();
    error ExceedsUnused();
    error LoanOpen();
    error LoanOutOfBounds();
    error TermOutOfBounds();
    error ExceedsAvailable();
    error UtilizationCap();
    error FeeTooHigh();
    error LoanNotOpen();
    error AgentMismatch();
    error DueTooHigh();
    error NotDefaultable();
    error InvalidParams();
    error BelowReserveFloor();
    error InsufficientGasForHook();

    // ---------------------------------------------------------------------------------------------
    // Construction
    // ---------------------------------------------------------------------------------------------

    /// @param asset_ USDG
    /// @param registry_ ERC-8004 identity registry
    /// @param owner_ pool owner (a Safe or a timelock)
    constructor(IERC20 asset_, IIdentityRegistry registry_, address owner_) Ownable(owner_) EIP712("MiraiPool", "1") {
        if (address(asset_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        asset = asset_;
        registry = registry_;
        Params memory p = Params({
            minLoan: 5e6,
            maxLoan: 500e6,
            minTerm: 1 days,
            maxTerm: 30 days,
            grace: 3 days,
            feeBps: 100,
            sponsorFeeBps: 2500,
            protocolFeeBps: 2500,
            minStake: 10e6,
            maxUtilizationBps: 10_000,
            keeperBounty: 0,
            minScoreTerm: 7 days,
            earlyExitBps: 50,
            earlyExitWindow: 7 days,
            reserveFloor: 25e6
        });
        _validateParams(p);
        _params = p;
    }

    // ---------------------------------------------------------------------------------------------
    // Lenders
    // ---------------------------------------------------------------------------------------------

    /// @notice Deposit USDG and receive pool shares.
    /// @param assets USDG to deposit
    /// @param receiver who receives the shares (its early-exit window restarts)
    /// @param minShares revert if fewer shares would be minted
    function deposit(uint256 assets, address receiver, uint256 minShares)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 shares)
    {
        if (assets == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        shares = convertToShares(assets);
        if (shares == 0) revert ZeroShares();
        if (shares < minShares) revert Slippage();

        asset.safeTransferFrom(msg.sender, address(this), assets);
        liquid += assets;
        totalShares += shares;
        sharesOf[receiver] += shares;
        lastDepositAt[receiver] = block.timestamp;
        emit Deposited(msg.sender, receiver, assets, shares);
    }

    /// @notice Burn shares and receive USDG. Within earlyExitWindow of the caller's last deposit a fee
    ///         of earlyExitBps stays in the pool.
    /// @param shares shares to burn from msg.sender
    /// @param receiver who receives the USDG
    /// @param minAssets revert if less USDG would be paid out
    function withdraw(uint256 shares, address receiver, uint256 minAssets)
        external
        nonReentrant
        returns (uint256 assets)
    {
        if (shares == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        if (sharesOf[msg.sender] < shares) revert InsufficientShares();
        uint256 gross = convertToAssets(shares);
        uint256 fee = _exitFee(gross, lastDepositAt[msg.sender]);
        assets = gross - fee;
        if (assets == 0) revert ZeroAmount();
        if (assets < minAssets) revert Slippage();
        if (assets > liquid) revert InsufficientLiquidity();

        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        liquid -= assets;
        asset.safeTransfer(receiver, assets);
        emit Withdrawn(msg.sender, receiver, assets, shares, fee);
    }

    // ---------------------------------------------------------------------------------------------
    // Root sponsors
    // ---------------------------------------------------------------------------------------------

    /// @notice Enroll an identity as a root sponsor by staking at least minStake.
    /// @dev Caller must own the sponsor identity or be an operator its owner approved.
    function enrollRoot(uint256 sponsorId, uint256 assets)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 shares)
    {
        _requireAuthorized(sponsorId);
        Sponsor storage s = _sponsors[sponsorId];
        if (s.enrolled) revert AlreadyEnrolled();
        if (assets == 0) revert ZeroAmount();
        if (assets < _params.minStake) revert BelowMinStake();
        s.enrolled = true;
        s.enrolledAt = block.timestamp.toUint64();
        shares = _mintStake(s, assets);
        emit RootEnrolled(sponsorId, registry.ownerOf(sponsorId), assets, shares);
    }

    /// @notice Add stake to an enrolled sponsor.
    function addStake(uint256 sponsorId, uint256 assets) external nonReentrant whenNotPaused returns (uint256 shares) {
        _requireAuthorized(sponsorId);
        Sponsor storage s = _sponsors[sponsorId];
        if (!s.enrolled) revert NotEnrolled();
        if (assets == 0) revert ZeroAmount();
        shares = _mintStake(s, assets);
        emit StakeAdded(sponsorId, assets, shares);
    }

    /// @notice Unlock free stake and receive USDG (paid to msg.sender). The early-exit fee applies within
    ///         earlyExitWindow of the sponsor's last stake.
    function removeStake(uint256 sponsorId, uint256 shares) external nonReentrant returns (uint256 assets) {
        _requireAuthorized(sponsorId);
        Sponsor storage s = _sponsors[sponsorId];
        if (shares == 0) revert ZeroAmount();
        if (s.shares < shares) revert InsufficientShares();
        // what stays locked must still cover every line and every locked fee
        if (convertToAssets(s.shares - shares) < s.delegatedOut + s.feeLocked) revert InsufficientFree();
        uint256 gross = convertToAssets(shares);
        uint256 fee = _exitFee(gross, s.lastStakeAt);
        assets = gross - fee;
        if (assets == 0) revert ZeroAmount();
        if (assets > liquid) revert InsufficientLiquidity();

        s.shares -= shares;
        totalShares -= shares;
        liquid -= assets;
        asset.safeTransfer(msg.sender, assets);
        emit StakeRemoved(sponsorId, assets, shares);
    }

    /// @notice Vouch a line for an agent with the agent owner's EIP-712 consent.
    /// @dev The sponsor must be the agent's current sponsor or the agent must have none.
    /// @param premiumBps premium per 30 days on new loans (<= c.maxPremiumBps, <= 2%)
    function vouchWithConsent(
        uint256 sponsorId,
        uint256 agentId,
        uint256 amount,
        uint256 premiumBps,
        Consent calldata c,
        bytes calldata sig
    ) external {
        _requireAuthorized(sponsorId);
        if (premiumBps > MAX_PREMIUM_BPS) revert PremiumTooHigh();
        _useConsent(sponsorId, agentId, premiumBps, c, sig);
        Line storage l = _lines[agentId];
        if (l.active && l.sponsorId != sponsorId) revert AgentHasOtherSponsor();
        if (!l.active) {
            l.active = true;
            l.sponsorId = sponsorId;
        }
        l.premiumBps = premiumBps.toUint16();
        _addToLine(sponsorId, agentId, amount);
    }

    /// @notice Grow the line of an agent this sponsor already vouches (no new consent needed).
    function vouch(uint256 sponsorId, uint256 agentId, uint256 amount) external {
        _requireAuthorized(sponsorId);
        Line storage l = _lines[agentId];
        if (!l.active || l.sponsorId != sponsorId) revert NotLineSponsor();
        _addToLine(sponsorId, agentId, amount);
    }

    /// @notice Take back the unused part of a line. Called by the line's sponsor.
    function unvouch(uint256 agentId, uint256 amount) external {
        Line storage l = _lines[agentId];
        if (!l.active) revert NoLine();
        uint256 sponsorId = l.sponsorId;
        _requireAuthorized(sponsorId);
        if (amount == 0) revert ZeroAmount();
        if (amount > l.delegatedIn - l.principalOut) revert ExceedsUnused();
        l.delegatedIn -= amount;
        _sponsors[sponsorId].delegatedOut -= amount;
        uint256 newLine = l.delegatedIn;
        if (newLine == 0) _clearLine(l);
        emit Unvouched(sponsorId, agentId, amount, newLine);
    }

    /// @notice Claim a sponsor's accumulated fees (its fee share plus premiums).
    function claimSponsorFees(uint256 sponsorId, address to) external nonReentrant returns (uint256 amount) {
        _requireAuthorized(sponsorId);
        if (to == address(0)) revert ZeroAddress();
        Sponsor storage s = _sponsors[sponsorId];
        amount = s.fees;
        if (amount == 0) revert ZeroAmount();
        s.fees = 0;
        totalSponsorFees -= amount;
        asset.safeTransfer(to, amount);
        emit SponsorFeesClaimed(sponsorId, to, amount);
    }

    /// @notice Set an explicit default-hook target for a sponsor (0 = call the identity owner if it is
    ///         a contract).
    function setSponsorHook(uint256 sponsorId, address hook) external {
        _requireAuthorized(sponsorId);
        _sponsors[sponsorId].hook = hook;
        emit SponsorHookSet(sponsorId, hook);
    }

    /// @notice Cap the term of loans on this sponsor's lines (0 = pool maxTerm).
    function setSponsorMaxTerm(uint256 sponsorId, uint32 maxTerm) external {
        _requireAuthorized(sponsorId);
        _sponsors[sponsorId].maxTerm = maxTerm;
        emit SponsorMaxTermSet(sponsorId, maxTerm);
    }

    // ---------------------------------------------------------------------------------------------
    // Identity operators and consent nonces
    // ---------------------------------------------------------------------------------------------

    /// @notice Let `operator` act for an identity (as sponsor or agent) while msg.sender owns it.
    /// @dev Approvals are bound to the current owner, so they lapse when the NFT changes hands.
    function setOperator(uint256 identityId, address operator, bool allowed) external {
        if (registry.ownerOf(identityId) != msg.sender) revert NotAuthorized();
        if (operator == address(0)) revert ZeroAddress();
        _operators[identityId][msg.sender][operator] = allowed;
        emit OperatorSet(identityId, operator, allowed);
    }

    /// @notice Cancel an unused consent nonce of msg.sender.
    function cancelConsentNonce(uint256 nonce) external {
        consentNonceUsed[msg.sender][nonce] = true;
        emit ConsentNonceCancelled(msg.sender, nonce);
    }

    // ---------------------------------------------------------------------------------------------
    // Agents
    // ---------------------------------------------------------------------------------------------

    /// @notice Borrow from the agent's line. The fee is fixed now and due in full even on early repay.
    /// @dev Caller is the agent NFT owner, its registry agent wallet, or an operator the owner set here.
    /// @param term loan term in seconds
    /// @param to receiver of the principal
    /// @param maxFee revert if fee + premium would exceed this
    function borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 loanId)
    {
        address agentOwner = _requireAgentActor(agentId);
        if (to == address(0)) revert ZeroAddress();
        (uint256 sponsorId, uint256 fee, uint256 premium) = _checkBorrow(agentId, agentOwner, amount, term);
        if (fee + premium > maxFee) revert FeeTooHigh();
        uint256 dueAt;
        (loanId, dueAt) = _openLoan(agentId, sponsorId, agentOwner, amount, term, fee, premium);
        asset.safeTransfer(to, amount);
        emit Borrowed(loanId, agentId, sponsorId, amount, fee + premium, term, dueAt, to);
    }

    /// @notice Repay a loan in full (principal + fee + premium). Anyone can repay.
    /// @param expectedAgentId guards against repaying the wrong loan id
    /// @param maxDue revert if the amount due exceeds this
    function repay(uint256 loanId, uint256 expectedAgentId, uint256 maxDue) external nonReentrant {
        Loan storage ln = _loans[loanId];
        if (ln.status != LoanStatus.Open) revert LoanNotOpen();
        if (ln.agentId != expectedAgentId) revert AgentMismatch();
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        if (due > maxDue) revert DueTooHigh();

        asset.safeTransferFrom(msg.sender, address(this), due);
        bool late = block.timestamp > ln.dueAt;
        _settleRepayment(ln, late);
        repaidCount += 1;
        totalRepaid += ln.principal;
        emit Repaid(loanId, ln.agentId, ln.sponsorId, ln.principal, uint256(ln.fee) + ln.premium, msg.sender, late);
    }

    /// @notice Return the whole line to its sponsor. Only with no loan open.
    function leave(uint256 agentId) external {
        _requireAgentActor(agentId);
        Line storage l = _lines[agentId];
        if (!l.active) revert NoLine();
        if (l.principalOut != 0) revert LoanOpen();
        uint256 sponsorId = l.sponsorId;
        _sponsors[sponsorId].delegatedOut -= l.delegatedIn;
        l.delegatedIn = 0;
        _clearLine(l);
        emit Left(agentId, sponsorId);
    }

    // ---------------------------------------------------------------------------------------------
    // Default
    // ---------------------------------------------------------------------------------------------

    /// @notice Mark an overdue loan defaulted (after dueAt + grace). Anyone can call.
    /// @dev Burns ceil((principal + fee) * totalShares / totalAssets) of the sponsor's locked shares,
    ///      so the share price never falls. Then calls the sponsor hook (gas-capped, failure tolerated).
    function markDefault(uint256 loanId) external nonReentrant {
        Loan storage ln = _loans[loanId];
        if (ln.status != LoanStatus.Open) revert LoanNotOpen();
        if (block.timestamp <= ln.defaultableAt) revert NotDefaultable();

        uint256 agentId = ln.agentId;
        uint256 sponsorId = ln.sponsorId;
        uint256 principal = ln.principal;
        uint256 fee = ln.fee;
        uint256 covered = principal + fee;
        uint256 owed = covered + ln.premium;
        Sponsor storage s = _sponsors[sponsorId];

        // price the burn before the principal leaves totalAssets
        uint256 sharesBurned =
            Math.mulDiv(covered, totalShares + VIRTUAL_SHARES, totalAssets() + VIRTUAL_ASSETS, Math.Rounding.Ceil);
        if (sharesBurned > s.shares) {
            uint256 value = convertToAssets(s.shares);
            totalBadDebt += covered > value ? covered - value : 0;
            sharesBurned = s.shares;
        }
        s.shares -= sharesBurned;
        totalShares -= sharesBurned;

        Line storage l = _lines[agentId];
        l.principalOut -= principal;
        l.delegatedIn -= principal;
        s.delegatedOut -= principal;
        s.feeLocked -= fee;
        s.childrenDefaulted += 1;
        totalPrincipalOut -= principal;
        if (l.delegatedIn == 0) _clearLine(l);

        AgentRecord storage r = _records[agentId];
        r.defaulted = true;
        r.openLoans -= 1;
        ownerDefaults[ln.borrowerOwner] += 1;
        defaultsUnder[agentId][sponsorId] += 1;
        ln.status = LoanStatus.Defaulted;
        defaultCount += 1;

        uint256 bounty = Math.min(_params.keeperBounty, reserve);
        if (bounty != 0) {
            reserve -= bounty;
            asset.safeTransfer(msg.sender, bounty);
            emit KeeperBountyPaid(loanId, msg.sender, bounty);
        }
        emit Defaulted(loanId, agentId, sponsorId, owed, sharesBurned);

        _callHook(s.hook, sponsorId, loanId, agentId, owed);
    }

    // ---------------------------------------------------------------------------------------------
    // Reserve and admin
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to the reserve. Anyone can call.
    function fundReserve(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        asset.safeTransferFrom(msg.sender, address(this), amount);
        reserve += amount;
        emit ReserveFunded(msg.sender, amount);
    }

    /// @notice Owner withdraws reserve above the reserve floor.
    function withdrawReserve(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > reserve || reserve - amount < _params.reserveFloor) revert BelowReserveFloor();
        reserve -= amount;
        asset.safeTransfer(to, amount);
        emit ReserveWithdrawn(to, amount);
    }

    /// @notice Update all parameters, within hard bounds.
    function setParams(Params calldata p) external onlyOwner {
        _validateParams(p);
        _params = p;
        emit ParamsUpdated();
    }

    /// @notice List or unlist a custodian (its agents can still borrow after an owner default).
    function setCustodian(address account, bool allowed) external onlyOwner {
        isCustodian[account] = allowed;
        emit CustodianSet(account, allowed);
    }

    /// @notice Pause new deposits, stakes and borrows. Repay, withdraw and markDefault always work.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function getParams() external view returns (Params memory) {
        return _params;
    }

    /// @notice USDG owned by shareholders: liquid USDG plus outstanding principal.
    function totalAssets() public view returns (uint256) {
        return liquid + totalPrincipalOut;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return Math.mulDiv(assets, totalShares + VIRTUAL_SHARES, totalAssets() + VIRTUAL_ASSETS);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, totalAssets() + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES);
    }

    /// @notice USDG (6 decimals) per whole share (1e12 shares). Starts at 1e6 and never falls.
    function sharePrice() external view returns (uint256) {
        return convertToAssets(ONE_SHARE);
    }

    function loans(uint256 loanId) external view returns (Loan memory) {
        return _loans[loanId];
    }

    function lines(uint256 agentId) external view returns (Line memory) {
        return _lines[agentId];
    }

    /// @notice An agent's line. All zero when it has none.
    function lineOf(uint256 agentId)
        external
        view
        returns (uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available)
    {
        Line storage l = _lines[agentId];
        if (!l.active) return (0, 0, 0, 0);
        return (l.sponsorId, l.delegatedIn, l.principalOut, l.delegatedIn - l.principalOut);
    }

    function agentRecord(uint256 agentId) external view returns (AgentRecord memory) {
        return _records[agentId];
    }

    function sponsorInfo(uint256 sponsorId) external view returns (SponsorView memory v) {
        Sponsor storage s = _sponsors[sponsorId];
        v.enrolled = s.enrolled;
        try registry.ownerOf(sponsorId) returns (address o) {
            v.owner = o;
        } catch {}
        v.shares = s.shares;
        v.backing = convertToAssets(s.shares);
        v.delegatedOut = s.delegatedOut;
        v.feeLocked = s.feeLocked;
        v.free = _free(s);
        v.childrenDefaulted = s.childrenDefaulted;
        v.unclaimedFees = s.fees;
        v.enrolledAt = s.enrolledAt;
        v.lastStakeAt = s.lastStakeAt;
        v.maxTerm = s.maxTerm;
        v.hook = s.hook;
    }

    /// @notice Stake a sponsor can still vouch or unlock.
    function free(uint256 sponsorId) external view returns (uint256) {
        return _free(_sponsors[sponsorId]);
    }

    /// @notice True if the agent can never borrow again (it defaulted, or its owner did and is no custodian).
    function isBlocked(uint256 agentId) external view returns (bool) {
        if (_records[agentId].defaulted) return true;
        address o = registry.ownerOf(agentId);
        return ownerDefaults[o] != 0 && !isCustodian[o];
    }

    /// @notice True if `account` may act for the identity as owner or approved operator.
    function isAuthorized(uint256 identityId, address account) public view returns (bool) {
        address o = registry.ownerOf(identityId);
        return account == o || _operators[identityId][o][account];
    }

    function isOperator(uint256 identityId, address owner_, address operator) external view returns (bool) {
        return _operators[identityId][owner_][operator];
    }

    /// @notice EIP-712 digest of a consent, for wallets and tests.
    function hashConsent(Consent calldata c) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(CONSENT_TYPEHASH, c.agentId, c.sponsorId, c.owner, c.maxPremiumBps, c.nonce, c.deadline)
            )
        );
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    /// @dev Every borrow check. Returns the line's sponsor, the base fee and the premium.
    function _checkBorrow(uint256 agentId, address agentOwner, uint256 amount, uint256 term)
        internal
        view
        returns (uint256 sponsorId, uint256 fee, uint256 premium)
    {
        if (_records[agentId].defaulted) revert AgentDefaulted();
        if (ownerDefaults[agentOwner] != 0 && !isCustodian[agentOwner]) revert OwnerDefaulted();
        Params memory p = _params;
        if (amount < p.minLoan || amount > p.maxLoan) revert LoanOutOfBounds();
        Line storage l = _lines[agentId];
        if (!l.active) revert NoLine();
        sponsorId = l.sponsorId;
        Sponsor storage s = _sponsors[sponsorId];
        if (term < p.minTerm || term > p.maxTerm || (s.maxTerm != 0 && term > s.maxTerm)) revert TermOutOfBounds();
        if (amount > l.delegatedIn - l.principalOut) revert ExceedsAvailable();
        if ((totalPrincipalOut + amount) * BPS > totalAssets() * p.maxUtilizationBps) revert UtilizationCap();
        if (amount > liquid) revert InsufficientLiquidity();
        (fee, premium) = _fees(amount, term, p.feeBps, l.premiumBps);
        // the base fee is held in the sponsor's stake until repaid
        if (fee > _free(s)) revert InsufficientFree();
    }

    function _openLoan(
        uint256 agentId,
        uint256 sponsorId,
        address agentOwner,
        uint256 amount,
        uint256 term,
        uint256 fee,
        uint256 premium
    ) internal returns (uint256 loanId, uint256 dueAt) {
        loanId = ++loanCount;
        dueAt = block.timestamp + term;
        _loans[loanId] = Loan({
            agentId: agentId,
            sponsorId: sponsorId,
            borrowerOwner: agentOwner,
            startAt: block.timestamp.toUint40(),
            dueAt: dueAt.toUint40(),
            status: LoanStatus.Open,
            principal: amount.toUint64(),
            fee: fee.toUint64(),
            premium: premium.toUint64(),
            term: term.toUint32(),
            defaultableAt: (dueAt + _params.grace).toUint40(),
            repaidAt: 0,
            sponsorPaid: 0
        });
        _lines[agentId].principalOut += amount;
        _sponsors[sponsorId].feeLocked += fee;
        totalPrincipalOut += amount;
        liquid -= amount;
        AgentRecord storage r = _records[agentId];
        r.openLoans += 1;
        r.totalBorrowed += amount;
        totalLent += amount;
    }

    function _fees(uint256 amount, uint256 term, uint256 feeBps, uint256 premiumBps)
        internal
        pure
        returns (uint256 fee, uint256 premium)
    {
        fee = Math.mulDiv(amount, feeBps * term, BPS * FEE_PERIOD, Math.Rounding.Ceil);
        premium = premiumBps == 0 ? 0 : Math.mulDiv(amount, premiumBps * term, BPS * FEE_PERIOD, Math.Rounding.Ceil);
    }

    function _mintStake(Sponsor storage s, uint256 assets) internal returns (uint256 shares) {
        shares = convertToShares(assets);
        if (shares == 0) revert ZeroShares();
        asset.safeTransferFrom(msg.sender, address(this), assets);
        liquid += assets;
        totalShares += shares;
        s.shares += shares;
        s.lastStakeAt = block.timestamp.toUint64();
    }

    function _addToLine(uint256 sponsorId, uint256 agentId, uint256 amount) internal {
        if (amount == 0) revert ZeroAmount();
        Sponsor storage s = _sponsors[sponsorId];
        if (!s.enrolled) revert NotEnrolled();
        AgentRecord storage r = _records[agentId];
        if (r.defaulted) revert AgentDefaulted();
        if (amount > _free(s)) revert InsufficientFree();
        Line storage l = _lines[agentId];
        s.delegatedOut += amount;
        l.delegatedIn += amount;
        if (r.firstLineAt == 0) r.firstLineAt = block.timestamp.toUint64();
        emit Vouched(sponsorId, agentId, amount, l.premiumBps, l.delegatedIn);
    }

    function _clearLine(Line storage l) internal {
        l.active = false;
        l.sponsorId = 0;
        l.premiumBps = 0;
    }

    function _useConsent(uint256 sponsorId, uint256 agentId, uint256 premiumBps, Consent calldata c, bytes calldata sig)
        internal
    {
        if (c.agentId != agentId || c.sponsorId != sponsorId) revert ConsentMismatch();
        if (block.timestamp > c.deadline) revert ConsentExpired();
        if (premiumBps > c.maxPremiumBps) revert PremiumNotConsented();
        if (registry.ownerOf(agentId) != c.owner) revert ConsentOwnerChanged();
        if (consentNonceUsed[c.owner][c.nonce]) revert ConsentReplayed();
        if (!SignatureChecker.isValidSignatureNow(c.owner, hashConsent(c), sig)) revert BadSignature();
        consentNonceUsed[c.owner][c.nonce] = true;
    }

    /// @dev Split the base fee (lenders / sponsor / reserve), credit the premium to the sponsor, release
    ///      the line and update the agent's record.
    function _settleRepayment(Loan storage ln, bool late) internal {
        uint256 principal = ln.principal;
        uint256 fee = ln.fee;
        uint256 sponsorCut = fee * _params.sponsorFeeBps / BPS;
        uint256 reserveCut = fee * _params.protocolFeeBps / BPS;
        uint256 sponsorPaid = sponsorCut + ln.premium;

        Sponsor storage s = _sponsors[ln.sponsorId];
        s.feeLocked -= fee;
        s.fees += sponsorPaid;
        totalSponsorFees += sponsorPaid;
        reserve += reserveCut;
        // the lenders' part stays in the pool and lifts the share price
        liquid += principal + fee - sponsorCut - reserveCut;
        totalPrincipalOut -= principal;
        _lines[ln.agentId].principalOut -= principal;

        uint256 held = block.timestamp - ln.startAt;
        AgentRecord storage r = _records[ln.agentId];
        r.repaidCount += 1;
        if (held >= _params.minScoreTerm) r.qualifiedRepaid += 1;
        r.dollarDaysRepaid += principal * Math.min(held, ln.term) / 1 days;
        if (late) r.lateCount += 1;
        r.lastRepaidAt = block.timestamp.toUint64();
        r.openLoans -= 1;
        r.totalRepaid += principal;

        ln.status = LoanStatus.Repaid;
        ln.repaidAt = block.timestamp.toUint40();
        ln.sponsorPaid = sponsorPaid.toUint64();
    }

    function _callHook(address hook, uint256 sponsorId, uint256 loanId, uint256 agentId, uint256 owed) internal {
        if (hook == address(0)) {
            try registry.ownerOf(sponsorId) returns (address o) {
                if (o.code.length != 0) hook = o;
            } catch {}
        }
        if (hook == address(0)) return;
        // a keeper must not be able to starve the hook of gas
        if (gasleft() < HOOK_GAS + HOOK_GAS / 63 + 20_000) revert InsufficientGasForHook();
        bytes memory data = abi.encodeCall(ISponsorHook.onDefault, (loanId, agentId, owed));
        bool ok;
        uint256 g = HOOK_GAS;
        assembly ("memory-safe") {
            // no return data is copied, so a hook cannot grief with a large revert payload
            ok := call(g, hook, 0, add(data, 0x20), mload(data), 0, 0)
        }
        emit SponsorHookCalled(loanId, hook, ok);
    }

    function _free(Sponsor storage s) internal view returns (uint256) {
        uint256 b = convertToAssets(s.shares);
        uint256 locked = s.delegatedOut + s.feeLocked;
        return b > locked ? b - locked : 0;
    }

    function _exitFee(uint256 gross, uint256 since) internal view returns (uint256) {
        if (since == 0 || block.timestamp >= since + _params.earlyExitWindow) return 0;
        return Math.mulDiv(gross, _params.earlyExitBps, BPS, Math.Rounding.Ceil);
    }

    function _requireAuthorized(uint256 identityId) internal view {
        if (!isAuthorized(identityId, msg.sender)) revert NotAuthorized();
    }

    /// @return agentOwner the current agent NFT owner
    function _requireAgentActor(uint256 agentId) internal view returns (address agentOwner) {
        agentOwner = registry.ownerOf(agentId);
        if (msg.sender == agentOwner || _operators[agentId][agentOwner][msg.sender]) return agentOwner;
        if (registry.getAgentWallet(agentId) == msg.sender) return agentOwner;
        revert NotAuthorized();
    }

    function _validateParams(Params memory p) internal pure {
        if (
            p.minLoan == 0 || p.minLoan > p.maxLoan || p.maxLoan > 100_000e6 || p.minTerm < 1 hours
                || p.minTerm > p.maxTerm || p.maxTerm > 365 days || p.grace < 1 days || p.grace > 30 days
                || p.feeBps == 0 || p.feeBps > 500 || uint256(p.sponsorFeeBps) + p.protocolFeeBps > 7500
                || p.minStake > 1_000_000e6 || p.maxUtilizationBps > BPS || p.keeperBounty > 100e6
                || p.minScoreTerm > 30 days || p.earlyExitBps > 200 || p.earlyExitWindow > 30 days
        ) revert InvalidParams();
    }
}
