// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ICreatorFeeRights} from "./interfaces/ICreatorFeeRights.sol";
import {ILaunchDeclarations} from "./interfaces/ILaunchDeclarations.sol";
import {LabLaunchKit, LabPair} from "./LabLaunchKit.sol";
import {LabLiquidityLocker} from "./LabLiquidityLocker.sol";
import {LabLaunchDirectory} from "./LabLaunchDirectory.sol";

/// @title MIRAI Lab launchpad
/// @notice Launches a token with a pool against the quote token, locks the pool's liquidity in the lab locker
///         (ERC-8463), lists the launch in the lab directory and declares it (ERC-8462), and keeps each token's creator
///         fee stream (ERC-8459): every buy or sell through this launchpad charges 1% in the quote token, credited to
///         the token's stream in the same transaction, which anyone can claim to the recipient. Only the recipient
///         names a new recipient; there is no admin. Quote amounts are capped at 5 tokens (6 decimals: 5e6) a step.
contract LabLaunchpad is ICreatorFeeRights, IERC165, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct LaunchParams {
        string name;
        string symbol;
        uint256 quoteIn;
        uint64 lockSeconds;
        address feeRecipient;
        address identityRegistry;
        uint256 agentId;
        uint256 deadline;
        bytes creatorSignature;
    }

    struct Launch {
        address creator;
        address pair;
        uint256 lockId;
        bytes32 launchId;
        uint64 launchedAt;
    }

    uint256 public constant SUPPLY = 1_000_000e18;
    uint256 public constant CREATOR_ALLOCATION_BPS = 200;
    uint256 public constant CREATOR_FEE_BPS = 100;
    uint256 public constant FEE_RATE_PPM = 10_000;
    uint64 public constant MIN_LOCK = 60;
    uint64 public constant MAX_LOCK = 365 days;
    uint64 public constant PERMANENT = type(uint64).max;

    IERC20 public immutable quote;
    uint256 public immutable stepCap;
    LabLaunchKit public immutable kit;
    LabLiquidityLocker public immutable locker;
    LabLaunchDirectory public immutable directory;
    ILaunchDeclarations public immutable declarations;

    mapping(address => Launch) private _launches;
    address[] private _tokens;
    mapping(address => uint256) public launchCount;
    mapping(address => bool) public isLabPair;
    mapping(address => address) private _recipient;
    mapping(address => mapping(address => uint256)) private _accrued;
    mapping(address => mapping(address => uint256)) private _claimed;

    event Launched(address indexed token, address indexed creator, address indexed pair, uint256 lockId, bytes32 launchId, uint256 quoteIn);
    event Traded(address indexed token, address indexed trader, bool buy, uint256 quoteAmount, uint256 tokenAmount, uint256 fee);

    error LabZeroAmount();
    error LabAboveStepCap(uint256 amount, uint256 cap);
    error LabBadLock();
    error LabNotLaunched(address token);
    error LabSlippage(uint256 out, uint256 minOut);
    error LabNotRecipient();
    error LabZeroAddress();

    constructor(address quote_, address kit_, address locker_, address directory_, address declarations_) {
        quote = IERC20(quote_);
        stepCap = 5 * 10 ** IERC20Metadata(quote_).decimals();
        kit = LabLaunchKit(kit_);
        locker = LabLiquidityLocker(locker_);
        directory = LabLaunchDirectory(directory_);
        declarations = ILaunchDeclarations(declarations_);
    }

    // ── launching ──

    function launch(LaunchParams calldata p) external nonReentrant returns (address token, address pair, uint256 lockId, bytes32 launchId) {
        _cap(p.quoteIn);
        if (p.lockSeconds != PERMANENT && (p.lockSeconds < MIN_LOCK || p.lockSeconds > MAX_LOCK)) revert LabBadLock();
        address creator = msg.sender;
        address recipient = p.feeRecipient == address(0) ? creator : p.feeRecipient;

        token = kit.deployToken(_salt(creator, launchCount[creator]++), p.name, p.symbol, SUPPLY, address(this));
        pair = kit.deployPair(token, address(quote));
        isLabPair[pair] = true;

        uint256 alloc = (SUPPLY * CREATOR_ALLOCATION_BPS) / 10_000;
        IERC20(token).safeTransfer(creator, alloc);
        IERC20(token).safeTransfer(pair, SUPPLY - alloc);
        quote.safeTransferFrom(creator, pair, p.quoteIn);
        uint256 liquidity = LabPair(pair).mint(address(this));

        IERC20(pair).forceApprove(address(locker), liquidity);
        uint64 unlockAt = p.lockSeconds == PERMANENT ? PERMANENT : uint64(block.timestamp) + p.lockSeconds;
        lockId = locker.lockPoolTokens(pair, liquidity, unlockAt, creator);

        _recipient[token] = recipient;
        emit FeeRecipientChanged(token, address(0), recipient);

        launchId = directory.list(token, creator, address(this));
        declarations.declareListedCreator(launchId, p.identityRegistry, p.agentId, p.deadline, p.creatorSignature);
        declarations.declareAllocation(launchId, creator, alloc, 0, 0);
        declarations.declareLiquidity(launchId, address(locker), lockId, address(0), address(0), 0, 0);
        declarations.declareFeeRecipient(launchId, address(this), recipient);

        _launches[token] = Launch(creator, pair, lockId, launchId, uint64(block.timestamp));
        _tokens.push(token);
        emit Launched(token, creator, pair, lockId, launchId, p.quoteIn);
    }

    /// @notice Where the next launch of `creator` named `name`/`symbol` will land, and its launch id, so a creator can
    ///         sign the ERC-8462 authorization for an identity before launching.
    function predictLaunch(address creator, string calldata name, string calldata symbol) external view returns (address token, address pair, bytes32 launchId) {
        token = kit.predictToken(address(this), _salt(creator, launchCount[creator]), name, symbol, SUPPLY, address(this));
        pair = kit.predictPair(address(this), token, address(quote));
        launchId = _nextLaunchId(token, creator);
    }

    function _nextLaunchId(address token, address creator) private view returns (bytes32) {
        uint256 n = directory.nextNonce(address(this), token, creator);
        return directory.launchIdFor(address(this), token, creator, n);
    }

    // ── trading ──

    function buy(address token, uint256 quoteIn, uint256 minOut, address to) external nonReentrant returns (uint256 out) {
        address pair = _pairOf(token);
        _cap(quoteIn);
        uint256 fee = (quoteIn * CREATOR_FEE_BPS) / 10_000;
        quote.safeTransferFrom(msg.sender, address(this), fee);
        quote.safeTransferFrom(msg.sender, pair, quoteIn - fee);
        _accrue(token, fee);
        out = LabPair(pair).getAmountOut(quoteIn - fee, false);
        if (out < minOut || out == 0) revert LabSlippage(out, minOut);
        LabPair(pair).swap(out, 0, to);
        emit Traded(token, msg.sender, true, quoteIn, out, fee);
    }

    function sell(address token, uint256 amountIn, uint256 minQuoteOut, address to) external nonReentrant returns (uint256 net) {
        address pair = _pairOf(token);
        if (amountIn == 0) revert LabZeroAmount();
        IERC20(token).safeTransferFrom(msg.sender, pair, amountIn);
        uint256 gross = LabPair(pair).getAmountOut(amountIn, true);
        if (gross == 0) revert LabSlippage(0, minQuoteOut);
        LabPair(pair).swap(0, gross, address(this));
        uint256 fee = (gross * CREATOR_FEE_BPS) / 10_000;
        net = gross - fee;
        if (net < minQuoteOut) revert LabSlippage(net, minQuoteOut);
        _accrue(token, fee);
        quote.safeTransfer(to, net);
        emit Traded(token, msg.sender, false, net, amountIn, fee);
    }

    function quoteBuy(address token, uint256 quoteIn) external view returns (uint256 out, uint256 fee) {
        fee = (quoteIn * CREATOR_FEE_BPS) / 10_000;
        out = LabPair(_pairOf(token)).getAmountOut(quoteIn - fee, false);
    }

    function quoteSell(address token, uint256 amountIn) external view returns (uint256 net, uint256 fee) {
        uint256 gross = LabPair(_pairOf(token)).getAmountOut(amountIn, true);
        fee = (gross * CREATOR_FEE_BPS) / 10_000;
        net = gross - fee;
    }

    // ── ERC-8459 ──

    function feeRecipient(address token) external view returns (address) {
        return _recipient[token];
    }

    function accruedTotal(address token, address asset) external view returns (uint256) {
        return _accrued[token][asset];
    }

    function claimable(address token, address asset) public view returns (uint256) {
        return _accrued[token][asset] - _claimed[token][asset];
    }

    function claim(address token, address asset) external nonReentrant returns (uint256 amount) {
        amount = claimable(token, asset);
        if (amount == 0) return 0;
        address to = _recipient[token];
        _claimed[token][asset] += amount;
        IERC20(asset).safeTransfer(to, amount);
        emit CreatorFeesClaimed(token, to, asset, amount);
    }

    function setFeeRecipient(address token, address newRecipient) external {
        address cur = _recipient[token];
        if (msg.sender != cur || cur == address(0)) revert LabNotRecipient();
        if (newRecipient == address(0)) revert LabZeroAddress();
        _recipient[token] = newRecipient;
        emit FeeRecipientChanged(token, cur, newRecipient);
    }

    // ── reading ──

    function launchOf(address token) external view returns (Launch memory) {
        return _launches[token];
    }

    function launchedCount() external view returns (uint256) {
        return _tokens.length;
    }

    function launchedTokens(uint256 start, uint256 limit) external view returns (address[] memory out) {
        if (start >= _tokens.length) return new address[](0);
        uint256 end = _tokens.length - start < limit ? _tokens.length : start + limit;
        out = new address[](end - start);
        for (uint256 i = start; i < end; ++i) out[i - start] = _tokens[i];
    }

    /// @notice True for a token this launchpad launched or a pair it made.
    function madeHere(address a) external view returns (bool) {
        return _launches[a].pair != address(0) || isLabPair[a];
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(ICreatorFeeRights).interfaceId;
    }

    // ── internals ──

    function _accrue(address token, uint256 fee) private {
        if (fee == 0) return;
        _accrued[token][address(quote)] += fee;
        emit CreatorFeesAccrued(token, address(quote), fee);
    }

    function _pairOf(address token) private view returns (address pair) {
        pair = _launches[token].pair;
        if (pair == address(0)) revert LabNotLaunched(token);
    }

    function _cap(uint256 amount) private view {
        if (amount == 0) revert LabZeroAmount();
        if (amount > stepCap) revert LabAboveStepCap(amount, stepCap);
    }

    function _salt(address creator, uint256 n) private pure returns (bytes32) {
        return keccak256(abi.encode(creator, n));
    }
}
