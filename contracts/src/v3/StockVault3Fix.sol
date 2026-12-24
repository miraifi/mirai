// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Consent, LoanStatus, Loan, Line} from "../MiraiTypes.sol";
import {IMiraiPool} from "../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "../interfaces/ISponsorHook.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {SponsorBase} from "../base/SponsorBase.sol";
import {TokenStatus, TokenConfig, Watch, Position, VaultRules, StockStop} from "./StockTypes.sol";
import {StockPrices} from "./StockPrices.sol";

/// @title StockVault3Fix (StockVault3 with the stock F1 fix of the 22 Dec 2026 review: see _processDefault)
/// @notice Lines against stock tokens. An agent's owner locks listed stock tokens; the vault's USDG in the pool
///         backs the line; the tokens go back once nothing is owed.
///         What the second version checked once, when the tokens came in, this one checks at every loan:
///           - money only leaves through `draw`. The vault keeps its lines locked in the pool (a one-second term
///             cap, under the pool's shortest term), so a borrow that goes around the vault always fails;
///           - at every draw the tokens are priced again, at the lower of the feed's last two rounds, and
///             everything owed must stay within the token's loan-to-value;
///           - no draw while the price is old or jumping, while the token or its price is paused by its issuer, or
///             after its share multiplier changed (a split) until it is looked at;
///           - each token has a cap on what may be out against it, and each week a cap on new lines.
///         On a default the vault keeps tokens worth what was owed plus 20% and returns the rest.
/// @dev The agent's owner approves this vault once as the agent's operator in the pool, so that `draw` can borrow.
contract StockVault3Fix is SponsorBase, ISponsorHook {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant EPOCH = 7 days;
    uint256 public constant LINE_STEP = 5e6;
    uint16 public constant MIN_LTV_BPS = 2500;
    uint16 public constant MAX_LTV_BPS = 7000;
    /// @dev Under the pool's shortest possible term, so no loan fits: the lock on every line of this vault.
    uint32 internal constant LOCKED = 1;

    /// @notice Where seized tokens go to be sold for the vault.
    address public treasury;
    VaultRules internal _vr;

    mapping(address => TokenConfig) public tokens;
    mapping(address => Watch) public watched;
    mapping(address => uint256) public outOf; // principal out per token
    mapping(uint256 => Position) internal _positions;
    mapping(uint256 => uint256[]) internal _openLoans;
    mapping(uint256 => bool) public defaultProcessed;
    mapping(uint256 => uint256) public usedInWeek;
    mapping(uint256 => uint256) public defaultedInWeek;
    uint256 public repaidVolume;

    event StockDeposited(uint256 indexed agentId, address indexed depositor, address indexed token, uint256 amount);
    event StockLineSet(uint256 indexed agentId, address indexed token, uint256 line);
    event StockDrawn(uint256 indexed loanId, uint256 indexed agentId, address indexed to, uint256 amount, uint256 price);
    event StockReturned(uint256 indexed agentId, address indexed to, address indexed token, uint256 amount);
    event StockSeized(
        uint256 indexed agentId, uint256 indexed loanId, address indexed token, uint256 amount, uint256 owed
    );
    event TokenListed(address indexed token, address feed, uint256 ltvBps, TokenStatus status, uint256 maxOut);
    event TokenStatusSet(address indexed token, TokenStatus status);
    event RulesSet();
    event TreasurySet(address treasury);
    event BreakerReset();

    error CannotDraw(StockStop why);
    error OverLimit(uint256 available);
    error BadTerm();
    error TokenNotOpen();
    error WrongToken();
    error NotDepositor();
    error NotAllowed();
    error NoPosition();
    error AgentBlocked();
    error LineTooSmall();
    error LendingStopped();
    error NothingToDo();
    error TooEarly();
    error DefaultPending();
    error NoDefault();
    error BadRules();
    error NotOurLoan();

    constructor(IMiraiPool pool_, IERC20 usdg_, IIdentityRegistry registry_, address treasury_, address owner_)
        SponsorBase(pool_, usdg_, registry_, owner_)
    {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        _vr = VaultRules({
            maxLine: 500e6,
            weekCap: 1_000e6,
            breakerFloor: 50e6,
            maxAge: 2 days,
            maxLoanTerm: 30 days,
            watchFor: 14 days,
            idleAfter: 30 days,
            neverDrawnAfter: 7 days,
            maxMoveBps: 1_000,
            maxJumpBps: 2_500,
            seizeBps: 12_000,
            breakerBps: 500,
            maxOpenLoans: 3
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Users
    // ---------------------------------------------------------------------------------------------

    /// @notice Lock stock tokens for an agent you own and open (or grow) its line. Approve this vault as the
    ///         agent's operator in the pool first: without it nothing could be drawn.
    /// @param c consent naming this vault's sponsor id (ignored when the vault already vouches the agent)
    function deposit(uint256 agentId, address token, uint256 amount, Consent calldata c, bytes calldata sig)
        external
        nonReentrant
    {
        _requireSponsorId();
        if (amount == 0) revert ZeroAmount();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (pool.isBlocked(agentId)) revert AgentBlocked();
        if (!pool.isAuthorized(agentId, address(this))) revert CannotDraw(StockStop.NotApproved);
        if (breakerTripped()) revert LendingStopped();
        (bool ok, uint256 price) = _lendingPrice(token);
        if (!ok) revert TokenNotOpen();
        _touchWatch(token, price);
        _receive(agentId, token, amount);
        if (_isOurLine(pool.lines(agentId))) {
            _grow(agentId, price);
        } else {
            uint256 line = _roomFor(agentId, price, 0);
            if (line < LINE_STEP) revert LineTooSmall();
            _useWeek(line);
            pool.vouchWithConsent(sponsorId, agentId, line, 0, c, sig);
            emit StockLineSet(agentId, token, line);
        }
    }

    /// @notice Raise the line to what the locked tokens support now.
    function raise(uint256 agentId) external nonReentrant {
        _requireActor(agentId);
        Position storage p = _positions[agentId];
        if (!p.open || p.settledDefaults != 0) revert NoPosition();
        if (breakerTripped()) revert LendingStopped();
        (bool ok, uint256 price) = _lendingPrice(p.token);
        if (!ok) revert TokenNotOpen();
        if (!_isOurLine(pool.lines(agentId)) || !_grow(agentId, price)) revert NothingToDo();
    }

    /// @notice Borrow on a stock line. The only way money leaves this vault's lines.
    function draw(uint256 agentId, uint256 amount, uint32 term, address to, uint256 maxFee)
        external
        nonReentrant
        returns (uint256 loanId)
    {
        _requireActor(agentId);
        if (term > _vr.maxLoanTerm) revert BadTerm();
        _sync(agentId);
        (uint256 available, StockStop why, uint256 price) = drawable(agentId);
        if (why != StockStop.None) revert CannotDraw(why);
        if (amount > available) revert OverLimit(available);
        Position storage p = _positions[agentId];
        _touchWatch(p.token, price);

        // unlock the lines for this one loan
        pool.setSponsorMaxTerm(sponsorId, term);
        loanId = pool.borrow(agentId, amount, term, to, maxFee);
        pool.setSponsorMaxTerm(sponsorId, LOCKED);

        outOf[p.token] += amount;
        _openLoans[agentId].push(loanId);
        p.usedAt = SafeCast.toUint40(block.timestamp);
        p.drawn = true;
        emit StockDrawn(loanId, agentId, to, amount, price);
    }

    /// @notice Close the position: the line goes back to the vault (no loan may be open) and the tokens to the
    ///         depositor. Callable by the depositor or the agent's owner.
    function close(uint256 agentId) external nonReentrant {
        Position storage p = _positions[agentId];
        if (!p.open) revert NoPosition();
        if (msg.sender != p.depositor && msg.sender != registry.ownerOf(agentId)) revert NotDepositor();
        if (pool.defaultsUnder(agentId, sponsorId) != p.settledDefaults) revert DefaultPending();
        _sync(agentId);
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) revert LoanOpen();
            pool.unvouch(agentId, l.delegatedIn);
        }
        _returnAll(agentId, p);
    }

    /// @notice Give the unused part of a line back to the vault when nobody has used it for a while. The tokens
    ///         stay; the owner can raise the line again. Anyone may call.
    function trim(uint256 agentId) external nonReentrant {
        Position storage p = _positions[agentId];
        if (!p.open) revert NoPosition();
        uint256 wait = p.drawn ? _vr.idleAfter : _vr.neverDrawnAfter;
        if (block.timestamp < Math.max(p.usedAt, p.raisedAt) + wait) revert TooEarly();
        Line memory l = pool.lines(agentId);
        uint256 target = Math.max(l.principalOut, LINE_STEP);
        if (!_isOurLine(l) || l.delegatedIn <= target) revert NothingToDo();
        pool.unvouch(agentId, l.delegatedIn - target);
        emit StockLineSet(agentId, p.token, target);
    }

    /// @notice Take repaid loans off an agent's list and off the token's cap. `draw` and `close` do it as well.
    function sync(uint256 agentId) external nonReentrant {
        _sync(agentId);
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
    // Vault owner (the 48-hour timelock)
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to the vault's stake. Anyone can fund.
    function fund(uint256 assets) external nonReentrant {
        usdg.safeTransferFrom(msg.sender, address(this), assets);
        _stake(assets);
    }

    /// @notice Lock the lines and point the default hook here again. Anyone can call; it only restores the lock.
    function rearm() external nonReentrant {
        _requireSponsorId();
        _afterSponsorIdSet(sponsorId);
    }

    /// @notice Let another contract add stake under this vault's identity. It gets the pool's operator rights on
    ///         the identity, so only a contract that cannot be told to do anything else belongs here.
    function setFeeder(address feeder, bool on) external onlyOwner {
        _requireSponsorId();
        pool.setOperator(sponsorId, feeder, on);
    }

    /// @notice Claim the vault's sponsor fees to the payout wallet (`to` must be it).
    function collectFees(address to) external onlyOwner nonReentrant returns (uint256 amount) {
        _requirePayout(to);
        amount = _pullSponsorFees();
        if (amount != 0) usdg.safeTransfer(to, amount);
    }

    /// @notice List a stock token, or list it again after a split: this takes its current multiplier as the
    ///         right one and starts comparing prices from now.
    function listToken(address token, IAggregatorV3 feed, uint16 ltvBps, TokenStatus status, uint64 maxOut)
        external
        onlyOwner
    {
        if (token == address(0) || address(feed) == address(0)) revert ZeroAddress();
        if (ltvBps < MIN_LTV_BPS || ltvBps > MAX_LTV_BPS || maxOut == 0) revert BadRules();
        tokens[token] = TokenConfig({
            feed: feed,
            ltvBps: ltvBps,
            status: status,
            tokenDecimals: IERC20Metadata(token).decimals(),
            feedDecimals: feed.decimals(),
            listed: true,
            maxOut: maxOut,
            multiplier: SafeCast.toUint128(StockPrices.multiplierOf(token))
        });
        delete watched[token];
        emit TokenListed(token, address(feed), ltvBps, status, maxOut);
    }

    function setTokenStatus(address token, TokenStatus status) external onlyOwner {
        if (!tokens[token].listed) revert TokenNotOpen();
        tokens[token].status = status;
        emit TokenStatusSet(token, status);
    }

    function setVaultRules(VaultRules calldata r) external onlyOwner {
        if (
            r.maxLine < LINE_STEP || r.maxAge == 0 || r.maxAge > 7 days || r.seizeBps < BPS || r.seizeBps > 20_000
                || r.maxMoveBps == 0 || r.maxMoveBps > BPS || r.maxJumpBps < r.maxMoveBps || r.maxJumpBps > BPS
                || r.maxLoanTerm < 1 days || r.idleAfter < 7 days || r.neverDrawnAfter < 1 days || r.maxOpenLoans == 0
                || r.maxOpenLoans > 8
        ) revert BadRules();
        _vr = r;
        emit RulesSet();
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice Lend again after the defaults that stopped it were looked at.
    function resetBreaker() external onlyOwner {
        uint256 week = block.timestamp / EPOCH;
        for (uint256 i; i < 5; ++i) {
            delete defaultedInWeek[week - i];
        }
        emit BreakerReset();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function positions(uint256 agentId) external view returns (Position memory) {
        return _positions[agentId];
    }

    function openLoansOf(uint256 agentId) external view returns (uint256[] memory) {
        return _openLoans[agentId];
    }

    function vaultRules() external view returns (VaultRules memory) {
        return _vr;
    }

    /// @notice True if the token takes new lines and loans now.
    function canOpen(address token) external view returns (bool ok) {
        (ok,) = _lendingPrice(token);
    }

    /// @notice USDG value of `amount` of `token` at the feed price (0 if the price is unusable).
    function valueOf(address token, uint256 amount) external view returns (uint256) {
        (bool ok, uint256 price) = StockPrices.usable(tokens[token], _vr.maxAge);
        return ok ? StockPrices.value(tokens[token], amount, price) : 0;
    }

    /// @notice What `draw` would lend this agent right now, and why not more. `draw` uses this very answer.
    function drawable(uint256 agentId) public view returns (uint256 available, StockStop why, uint256 price) {
        Position storage p = _positions[agentId];
        if (!p.open || p.settledDefaults != 0) return (0, StockStop.NoPosition, 0);
        if (registry.ownerOf(agentId) != p.depositor) return (0, StockStop.OwnerChanged, 0);
        if (!pool.isAuthorized(agentId, address(this))) return (0, StockStop.NotApproved, 0);
        {
            (uint256 openCount, bool overdue) = _countOpen(agentId);
            if (overdue) return (0, StockStop.Overdue, 0);
            if (openCount >= _vr.maxOpenLoans) return (0, StockStop.TooManyLoans, 0);
        }
        if (breakerTripped()) return (0, StockStop.Breaker, 0);
        bool ok;
        (ok, price) = _lendingPrice(p.token);
        if (!ok) return (0, StockStop.Price, price);
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l)) return (0, StockStop.NoPosition, price);
        if (l.delegatedIn <= l.principalOut) return (0, StockStop.LineUsed, price);
        uint256 supported = _supported(p, price);
        if (supported <= l.principalOut) return (0, StockStop.Cover, price);
        uint256 cap = tokens[p.token].maxOut;
        uint256 out = outOf[p.token];
        if (cap <= out) return (0, StockStop.TokenCap, price);
        available = Math.min(Math.min(supported, l.delegatedIn) - l.principalOut, cap - out);
    }

    /// @notice True while recent defaults keep the vault from lending: this week and the four before it together
    ///         reach both the floor and the share of everything ever repaid.
    function breakerTripped() public view returns (bool) {
        uint256 week = block.timestamp / EPOCH;
        uint256 sum;
        for (uint256 i; i < 5; ++i) {
            sum += defaultedInWeek[week - i];
        }
        return sum != 0 && sum >= Math.max(_vr.breakerFloor, repaidVolume * _vr.breakerBps / BPS);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: lines
    // ---------------------------------------------------------------------------------------------

    function _afterSponsorIdSet(uint256 id) internal override {
        pool.setSponsorHook(id, address(this));
        pool.setSponsorMaxTerm(id, LOCKED);
    }

    /// @dev Pull the tokens into the agent's position (opening it if needed).
    function _receive(uint256 agentId, address token, uint256 amount) internal {
        Position storage p = _positions[agentId];
        if (p.open) {
            if (p.token != token) revert WrongToken();
            if (p.depositor != msg.sender) revert NotDepositor();
            if (p.settledDefaults != 0) revert DefaultPending();
        } else {
            p.open = true;
            p.depositor = msg.sender;
            p.token = token;
        }
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        p.amount += received;
        p.raisedAt = SafeCast.toUint40(block.timestamp);
        emit StockDeposited(agentId, msg.sender, token, received);
    }

    function _supported(Position storage p, uint256 price) internal view returns (uint256) {
        return StockPrices.value(tokens[p.token], p.amount, price) * tokens[p.token].ltvBps / BPS;
    }

    /// @dev How much a line of `current` may grow: tokens, largest line, vault stake, the week, in steps of $5.
    function _roomFor(uint256 agentId, uint256 price, uint256 current) internal view returns (uint256 add) {
        uint256 target = Math.min(_supported(_positions[agentId], price), _vr.maxLine);
        if (target <= current) return 0;
        uint256 used = usedInWeek[block.timestamp / EPOCH];
        uint256 week = _vr.weekCap > used ? _vr.weekCap - used : 0;
        add = Math.min(Math.min(target - current, pool.free(sponsorId)), week);
        add -= add % LINE_STEP;
    }

    function _useWeek(uint256 amount) internal {
        usedInWeek[block.timestamp / EPOCH] += amount;
    }

    function _grow(uint256 agentId, uint256 price) internal returns (bool) {
        uint256 current = pool.lines(agentId).delegatedIn;
        uint256 add = _roomFor(agentId, price, current);
        if (add == 0) return false;
        _useWeek(add);
        _positions[agentId].raisedAt = SafeCast.toUint40(block.timestamp);
        pool.vouch(sponsorId, agentId, add);
        emit StockLineSet(agentId, _positions[agentId].token, current + add);
        return true;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: loans and defaults
    // ---------------------------------------------------------------------------------------------

    function _countOpen(uint256 agentId) internal view returns (uint256 n, bool overdue) {
        uint256[] storage list = _openLoans[agentId];
        for (uint256 i; i < list.length; ++i) {
            Loan memory ln = pool.loans(list[i]);
            if (ln.status != LoanStatus.Open) continue;
            if (block.timestamp > ln.dueAt) return (n, true);
            n += 1;
        }
    }

    function _sync(uint256 agentId) internal {
        uint256[] storage list = _openLoans[agentId];
        uint256 i = list.length;
        while (i != 0) {
            Loan memory ln = pool.loans(list[--i]);
            if (ln.status == LoanStatus.Open) continue;
            if (ln.status == LoanStatus.Repaid) repaidVolume += ln.principal;
            _drop(agentId, i, ln.principal);
        }
    }

    function _drop(uint256 agentId, uint256 i, uint256 principal) internal {
        uint256[] storage list = _openLoans[agentId];
        list[i] = list[list.length - 1];
        list.pop();
        outOf[_positions[agentId].token] -= principal;
    }

    function _processDefault(uint256 loanId) internal {
        if (defaultProcessed[loanId]) return;
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Defaulted) revert NotOurLoan();
        defaultProcessed[loanId] = true;
        defaultedInWeek[block.timestamp / EPOCH] += ln.principal;
        uint256 agentId = ln.agentId;
        _sync(agentId);
        Position storage p = _positions[agentId];
        if (!p.open) return;
        p.settledDefaults += 1;

        uint256 owed = uint256(ln.principal) + ln.fee + ln.premium;
        uint256 seize = StockPrices.unitsFor(tokens[p.token], _vr, owed, p.amount);
        p.amount -= seize;
        address token = p.token;
        if (seize != 0) IERC20(token).safeTransfer(treasury, seize);
        emit StockSeized(agentId, loanId, token, seize, owed);
        // Fix of the 22 Dec 2026 review (stock F1): finish the position only once every default of the agent under
        // this vault is settled here, as finalize() and close() require. Otherwise a later default whose hook ran
        // would return the collateral an earlier default (whose hook failed) still has to take.
        if (pool.defaultsUnder(agentId, sponsorId) == p.settledDefaults) _finalizeIfClear(agentId, p);
    }

    /// @dev Once no loan of the agent is open: unvouch what is left of the vault's line and return the
    ///      remaining tokens. Returns false if a loan is still open.
    function _finalizeIfClear(uint256 agentId, Position storage p) internal returns (bool) {
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) return false;
            pool.unvouch(agentId, l.delegatedIn);
        }
        _sync(agentId);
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

    /// @dev The agent's owner, its registry wallet, or an operator the owner approved in the pool.
    function _requireActor(uint256 agentId) internal view {
        if (!pool.isAuthorized(agentId, msg.sender) && registry.getAgentWallet(agentId) != msg.sender) {
            revert NotAllowed();
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: prices
    // ---------------------------------------------------------------------------------------------

    /// @dev The price new money goes out at, and whether it may go out at all. See StockPrices.
    function _lendingPrice(address token) internal view returns (bool, uint256) {
        return StockPrices.lending(tokens[token], watched[token], _vr, token);
    }

    /// @dev Remember today's price as the one the next two weeks are compared with, once the old one is spent.
    function _touchWatch(address token, uint256 price) internal {
        Watch storage w = watched[token];
        if (w.at != 0 && block.timestamp < uint256(w.at) + _vr.watchFor) return;
        w.price = uint192(Math.min(price, type(uint192).max));
        w.at = SafeCast.toUint40(block.timestamp);
    }
}
