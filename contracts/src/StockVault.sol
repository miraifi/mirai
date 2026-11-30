// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Consent, LoanStatus, Loan, Line} from "./MiraiTypes.sol";
import {IMiraiPool} from "./interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "./interfaces/ISponsorHook.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {SponsorBase} from "./base/SponsorBase.sol";

/// @title StockVault
/// @notice A root sponsor that vouches lines against stock tokens. An agent's owner deposits listed
///         stock tokens; the vault vouches min(value * ltv, maxLine, vault free stake) from its own USDG
///         stake. Closing returns the tokens once no loan is open. On a default the vault keeps tokens
///         worth what was owed plus 20% (all of them if the price is unusable) and returns the rest.
contract StockVault is SponsorBase, ISponsorHook {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant EPOCH = 7 days;
    uint16 public constant MIN_LTV_BPS = 2500;
    uint16 public constant MAX_LTV_BPS = 7000;

    enum TokenStatus {
        Open, // new lines and top-ups allowed
        Hold, // no new lines on this token, existing lines unaffected
        Closed // no new lines, token delisted for new deposits
    }

    struct TokenConfig {
        IAggregatorV3 feed;
        uint16 ltvBps;
        TokenStatus status;
        uint8 tokenDecimals;
        uint8 feedDecimals;
        bool listed;
    }

    struct Position {
        address depositor;
        address token;
        uint256 amount;
        uint256 settledDefaults;
        bool open;
    }

    struct VaultParams {
        uint64 maxLine; // $500
        uint32 maxAge; // a price older than this is stale (2 days)
        uint16 maxMoveBps; // a move larger than this between the last two rounds holds new lines (10%)
        uint16 seizeBps; // kept on default, as a share of what was owed (12000 = 120%)
        uint64 epochCap; // new line volume per 7-day epoch, 1,000 USDG
    }

    /// @notice Where seized tokens go.
    address public treasury;
    VaultParams internal _vp;

    mapping(address => TokenConfig) public tokens;
    mapping(uint256 => Position) internal _positions;
    mapping(uint256 => bool) public defaultProcessed;
    mapping(uint256 => uint256) public epochUsed;

    event StockDeposited(uint256 indexed agentId, address indexed depositor, address indexed token, uint256 amount);
    event StockLineOpened(uint256 indexed agentId, address indexed token, uint256 line, uint256 value);
    event StockReturned(uint256 indexed agentId, address indexed to, address indexed token, uint256 amount);
    event StockSeized(
        uint256 indexed agentId, uint256 indexed loanId, address indexed token, uint256 amount, uint256 owed
    );
    event TokenListed(address indexed token, address feed, uint256 ltvBps, TokenStatus status);
    event TokenStatusSet(address indexed token, TokenStatus status);
    event VaultParamsUpdated();
    event TreasurySet(address treasury);

    error TokenNotOpen();
    error WrongToken();
    error NotDepositor();
    error NoPosition();
    error AgentBlocked();
    error LineTooSmall();
    error EpochCapReached();
    error DefaultPending();
    error NoDefault();
    error InvalidParams();
    error NotOurLoan();

    constructor(IMiraiPool pool_, IERC20 usdg_, IIdentityRegistry registry_, address treasury_, address owner_)
        SponsorBase(pool_, usdg_, registry_, owner_)
    {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        _vp = VaultParams({maxLine: 500e6, maxAge: 2 days, maxMoveBps: 1000, seizeBps: 12_000, epochCap: 1_000e6});
    }

    // ---------------------------------------------------------------------------------------------
    // Users
    // ---------------------------------------------------------------------------------------------

    /// @notice Deposit stock tokens for an agent you own and open (or grow) its line.
    /// @param c consent naming this vault's sponsor id (ignored when the vault already vouches the agent)
    function deposit(uint256 agentId, address token, uint256 amount, Consent calldata c, bytes calldata sig)
        external
        nonReentrant
    {
        _requireSponsorId();
        if (amount == 0) revert ZeroAmount();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (pool.isBlocked(agentId)) revert AgentBlocked();
        (bool ok, uint256 price, TokenConfig memory cfg) = _openPrice(token);
        if (!ok) revert TokenNotOpen();
        uint256 total = _receive(agentId, token, amount);
        uint256 value = _value(total, price, cfg);
        _growStockLine(agentId, token, value, Math.min(value * cfg.ltvBps / BPS, _vp.maxLine), c, sig);
    }

    /// @notice Close the position: unvouch the vault's line (no loan may be open) and return the
    ///         tokens to the depositor. Callable by the depositor or the agent's owner.
    function close(uint256 agentId) external nonReentrant {
        Position storage p = _positions[agentId];
        if (!p.open) revert NoPosition();
        if (msg.sender != p.depositor && msg.sender != registry.ownerOf(agentId)) revert NotDepositor();
        if (pool.defaultsUnder(agentId, sponsorId) != p.settledDefaults) revert DefaultPending();
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) revert LoanOpen();
            pool.unvouch(agentId, l.delegatedIn);
        }
        _returnAll(agentId, p);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsorHook
    function onDefault(uint256 loanId, uint256, uint256) external nonReentrant {
        if (msg.sender != address(pool)) revert NotPool();
        _processDefault(loanId);
    }

    /// @notice Settle a defaulted loan of this vault if the hook did not run. Anyone can call.
    function processDefault(uint256 loanId) external nonReentrant {
        _processDefault(loanId);
    }

    /// @notice Return what is left of a defaulted position once no loan of it is open. Anyone can call.
    function finalize(uint256 agentId) external nonReentrant {
        Position storage p = _positions[agentId];
        if (!p.open) revert NoPosition();
        if (pool.defaultsUnder(agentId, sponsorId) != p.settledDefaults) revert DefaultPending();
        if (p.settledDefaults == 0) revert NoDefault();
        if (!_finalizeIfClear(agentId, p)) revert LoanOpen();
    }

    // ---------------------------------------------------------------------------------------------
    // Vault owner
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to the vault's stake. Anyone can fund.
    function fund(uint256 assets) external nonReentrant {
        usdg.safeTransferFrom(msg.sender, address(this), assets);
        _stake(assets);
    }

    /// @notice Claim the vault's sponsor fees to the payout wallet (`to` must be it).
    function collectFees(address to) external onlyOwner nonReentrant returns (uint256 amount) {
        _requirePayout(to);
        amount = _pullSponsorFees();
        if (amount != 0) usdg.safeTransfer(to, amount);
    }

    /// @notice List (or relist) a stock token with its Chainlink feed, loan-to-value and status.
    function listToken(address token, IAggregatorV3 feed, uint16 ltvBps, TokenStatus status) external onlyOwner {
        if (token == address(0) || address(feed) == address(0)) revert ZeroAddress();
        if (ltvBps < MIN_LTV_BPS || ltvBps > MAX_LTV_BPS) revert InvalidParams();
        tokens[token] = TokenConfig({
            feed: feed,
            ltvBps: ltvBps,
            status: status,
            tokenDecimals: IERC20Metadata(token).decimals(),
            feedDecimals: feed.decimals(),
            listed: true
        });
        emit TokenListed(token, address(feed), ltvBps, status);
    }

    function setTokenStatus(address token, TokenStatus status) external onlyOwner {
        if (!tokens[token].listed) revert TokenNotOpen();
        tokens[token].status = status;
        emit TokenStatusSet(token, status);
    }

    function setVaultParams(VaultParams calldata vp) external onlyOwner {
        if (vp.maxLine == 0 || vp.maxAge == 0 || vp.seizeBps < BPS || vp.seizeBps > 20_000 || vp.maxMoveBps == 0) {
            revert InvalidParams();
        }
        _vp = vp;
        emit VaultParamsUpdated();
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function positions(uint256 agentId) external view returns (Position memory) {
        return _positions[agentId];
    }

    function vaultParams() external view returns (VaultParams memory) {
        return _vp;
    }

    /// @notice True if the token takes new lines now (listed, open, fresh price, no sharp move).
    function canOpen(address token) external view returns (bool ok) {
        (ok,,) = _openPrice(token);
    }

    /// @notice USDG value of `amount` of `token` at the feed price (0 if the price is unusable).
    function valueOf(address token, uint256 amount) external view returns (uint256) {
        TokenConfig memory cfg = tokens[token];
        if (!cfg.listed) return 0;
        (bool ok, uint256 price) = _usablePrice(cfg);
        return ok ? _value(amount, price, cfg) : 0;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    /// @dev Pull the tokens into the agent's position (opening it if needed). Returns the new total.
    function _receive(uint256 agentId, address token, uint256 amount) internal returns (uint256 total) {
        Position storage p = _positions[agentId];
        if (p.open) {
            if (p.token != token) revert WrongToken();
            if (p.depositor != msg.sender) revert NotDepositor();
        } else {
            p.open = true;
            p.depositor = msg.sender;
            p.token = token;
        }
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        total = p.amount + received;
        p.amount = total;
        emit StockDeposited(agentId, msg.sender, token, received);
    }

    /// @dev Vouch the line up to `target`, capped by the vault's free stake and the epoch cap.
    function _growStockLine(
        uint256 agentId,
        address token,
        uint256 value,
        uint256 target,
        Consent calldata c,
        bytes calldata sig
    ) internal {
        Line memory l = pool.lines(agentId);
        bool ours = _isOurLine(l);
        uint256 current = ours ? l.delegatedIn : 0;
        uint256 add = target > current ? Math.min(target - current, pool.free(sponsorId)) : 0;
        if (!ours && add < pool.getParams().minLoan) revert LineTooSmall();
        if (add == 0) return;
        uint256 epoch = block.timestamp / EPOCH;
        if (epochUsed[epoch] + add > _vp.epochCap) revert EpochCapReached();
        epochUsed[epoch] += add;
        if (ours) pool.vouch(sponsorId, agentId, add);
        else pool.vouchWithConsent(sponsorId, agentId, add, 0, c, sig);
        emit StockLineOpened(agentId, token, current + add, value);
    }

    function _afterSponsorIdSet(uint256 id) internal override {
        // the vault receives onDefault even when it only operates the identity
        pool.setSponsorHook(id, address(this));
    }

    function _processDefault(uint256 loanId) internal {
        if (defaultProcessed[loanId]) return;
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Defaulted) revert NotOurLoan();
        defaultProcessed[loanId] = true;
        uint256 agentId = ln.agentId;
        Position storage p = _positions[agentId];
        if (!p.open) return;
        p.settledDefaults += 1;

        uint256 owed = uint256(ln.principal) + ln.fee + ln.premium;
        TokenConfig memory cfg = tokens[p.token];
        (bool ok, uint256 price) = _usablePrice(cfg);
        uint256 seize = p.amount;
        if (ok) {
            uint256 keepValue = Math.mulDiv(owed, _vp.seizeBps, BPS, Math.Rounding.Ceil);
            uint256 units = Math.mulDiv(
                keepValue, 10 ** (uint256(cfg.tokenDecimals) + cfg.feedDecimals), price * 1e6, Math.Rounding.Ceil
            );
            seize = Math.min(units, p.amount);
        }
        p.amount -= seize;
        address token = p.token;
        if (seize != 0) IERC20(token).safeTransfer(treasury, seize);
        emit StockSeized(agentId, loanId, token, seize, owed);
        _finalizeIfClear(agentId, p);
    }

    /// @dev Once no loan of the agent is open: unvouch what is left of the vault's line and return
    ///      the remaining tokens. Returns false if a loan is still open.
    function _finalizeIfClear(uint256 agentId, Position storage p) internal returns (bool) {
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) return false;
            pool.unvouch(agentId, l.delegatedIn);
        }
        _returnAll(agentId, p);
        return true;
    }

    function _returnAll(uint256 agentId, Position storage p) internal {
        address to = p.depositor;
        address token = p.token;
        uint256 amount = p.amount;
        delete _positions[agentId];
        if (amount != 0) IERC20(token).safeTransfer(to, amount);
        emit StockReturned(agentId, to, token, amount);
    }

    /// @dev Price for opening or growing a line: listed, status Open, fresh and no sharp move.
    function _openPrice(address token) internal view returns (bool ok, uint256 price, TokenConfig memory cfg) {
        cfg = tokens[token];
        if (!cfg.listed || cfg.status != TokenStatus.Open) return (false, 0, cfg);
        (bool usable, uint256 p, uint80 roundId) = _readFeed(cfg);
        if (!usable) return (false, 0, cfg);
        if (roundId == 0) return (false, 0, cfg);
        try cfg.feed.getRoundData(roundId - 1) returns (uint80, int256 prev, uint256, uint256, uint80) {
            if (prev <= 0) return (false, 0, cfg);
            uint256 prevU = SafeCast.toUint256(prev);
            uint256 diff = p > prevU ? p - prevU : prevU - p;
            if (diff * BPS > prevU * _vp.maxMoveBps) return (false, 0, cfg);
        } catch {
            return (false, 0, cfg);
        }
        return (true, p, cfg);
    }

    /// @dev Price for valuing collateral: positive and fresh.
    function _usablePrice(TokenConfig memory cfg) internal view returns (bool ok, uint256 price) {
        if (!cfg.listed) return (false, 0);
        (ok, price,) = _readFeed(cfg);
    }

    function _readFeed(TokenConfig memory cfg) internal view returns (bool ok, uint256 price, uint80 roundId) {
        try cfg.feed.latestRoundData() returns (uint80 rid, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > _vp.maxAge) {
                return (false, 0, rid);
            }
            return (true, SafeCast.toUint256(answer), rid);
        } catch {
            return (false, 0, 0);
        }
    }

    function _value(uint256 amount, uint256 price, TokenConfig memory cfg) internal pure returns (uint256) {
        return Math.mulDiv(amount, price * 1e6, 10 ** (uint256(cfg.tokenDecimals) + cfg.feedDecimals));
    }
}
