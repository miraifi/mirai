// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Consent, LoanStatus, Loan} from "../MiraiTypes.sol";
import {IMiraiPool} from "../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "../interfaces/ISponsorHook.sol";
import {ISeatMarket} from "../interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../interfaces/ISeatSeller.sol";
import {SponsorBase} from "../base/SponsorBase.sol";
import {Book, Rules, Totals, Stop, SeatEnv, SeatState, ISeatEvents, ISeatErrors} from "./SeatTypes.sol";
import {SeatChecks} from "./SeatChecks.sol";
import {SeatBooks} from "./SeatBooks.sol";

/// @title SeatVault2Fix (SeatVault2 with the seat M-1 fix of the 22 Dec 2026 review: see _clearCallIfCovered)
/// @notice An agent's owner stakes $MIRAI behind its own agent; the vault's USDG in the pool backs the line.
///         What the first version checked once, when a line opened, this one checks at every loan:
///           - money only leaves through `draw`. The vault keeps its lines locked in the pool (a one-second term
///             cap, under the pool's shortest term), so a borrow that goes around the vault always fails;
///           - at every draw the stake is priced again, at the lowest of the live pool price, the last posted
///             price and the seven-day low, and must be worth 4x everything the agent then owes (5x until the
///             token has a calm week behind it);
///           - if the stake falls to 2x of a loan, part of it is sold to repay that loan before it can go bad.
///             The rest of the stake stays the owner's and nothing is marked against the agent;
///           - if a loan does default, 75% of the stake is taken (more if that does not cover the loss). It is
///             sold until the vault has its USDG back, and only what is left over burns.
/// @dev The agent's owner approves this vault once as the agent's operator in the pool, so that `draw` can borrow.
///      The approval gives nobody else anything: this contract only uses it inside `draw`.
///      SeatChecks (prices and limits) and SeatBooks (lines, loans, defaults) are libraries that run in here.
contract SeatVault2Fix is SponsorBase, ISponsorHook, ISeatEvents, ISeatErrors {
    /// @notice The stake is fine at the higher price but still thin at the lower one: the call stands.
    error CallStands();

    using SafeERC20 for IERC20;

    uint256 public constant EPOCH = 7 days;
    /// @notice Lines move in steps of $5, the pool's smallest loan.
    uint256 public constant LINE_STEP = 5e6;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @dev Under the pool's shortest possible term, so no loan fits: the lock on every line of this vault.
    uint32 internal constant LOCKED = 1;

    /// @notice The stake token.
    IERC20 public immutable stakeToken;
    uint256 internal immutable _unit;

    /// @notice Starts rescue and recovery sales. It cannot move money anywhere else.
    address public operator;

    SeatState internal _s;

    constructor(
        IMiraiPool pool_,
        IERC20 usdg_,
        IIdentityRegistry registry_,
        IERC20 stakeToken_,
        ISeatMarket market_,
        address operator_,
        address owner_
    ) SponsorBase(pool_, usdg_, registry_, owner_) {
        if (address(stakeToken_) == address(0) || address(market_) == address(0) || operator_ == address(0)) {
            revert ZeroAddress();
        }
        stakeToken = stakeToken_;
        _unit = 10 ** IERC20Metadata(address(stakeToken_)).decimals();
        _s.market = market_;
        operator = operator_;
        _s.rules = Rules({
            calmCoverBps: 40_000,
            strictCoverBps: 50_000,
            rescueBps: 20_000,
            maxSlipBps: 1_500,
            seizeBps: 7_500,
            bookFeeBps: 7_500,
            depthShareBps: 5_000,
            breakerBps: 500,
            breakerFloor: 50e6,
            minOpenLine: 25e6,
            weekOpen: 500e6,
            weekRaise: 500e6,
            loansPerTier: 3,
            maxOpenLoans: 3,
            tierWait: 14 days,
            minCountedTerm: 8 days,
            maxCountedTerm: 10 days,
            minHeld: 7 days,
            maxLoanTerm: 10 days,
            ownerCooldown: 7 days,
            reopenWait: 30 days,
            releaseDelay: 7 days,
            callDelay: 30 minutes,
            idleAfter: 30 days
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Agent owners
    // ---------------------------------------------------------------------------------------------

    /// @notice Stake behind your own agent and open its line. Approve this vault as the agent's operator in the
    ///         pool first (`pool.setOperator(agentId, vault, true)`): without it nothing could be drawn.
    /// @param line opening line in steps of $5, from $25 to the first tier's $50
    function open(uint256 agentId, uint256 amount, uint256 line, Consent calldata c, bytes calldata sig)
        external
        nonReentrant
    {
        _requireSponsorId();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (pool.isBlocked(agentId)) revert AgentBlocked();
        if (!pool.isAuthorized(agentId, address(this))) revert CannotDraw(Stop.NotApproved);
        if (_s.books[agentId].open) revert BookOpen();
        _requireCooledDown();
        if (line < _s.rules.minOpenLine || line > SeatChecks.ceiling(1) || line % LINE_STEP != 0) {
            revert LineOutOfRange();
        }
        if (SeatChecks.breakerTripped(_s)) revert LendingStopped();
        uint256 opened = _s.openedInWeek[block.timestamp / EPOCH] + line;
        if (line > pool.free(sponsorId) || opened > _s.rules.weekOpen) revert NoRoom();
        _s.openedInWeek[block.timestamp / EPOCH] = opened;
        _s.lastOpenAt[msg.sender] = block.timestamp;

        uint256 received = _pullStake(amount);
        _requireCovered(received, line);
        _openBook(agentId, received);
        pool.vouchWithConsent(sponsorId, agentId, line, 0, c, sig);
        emit LineOpened(agentId, msg.sender, line);
    }

    /// @notice Add stake to your book. The line grows if the new stake, the tier and the vault allow it.
    function stake(uint256 agentId, uint256 amount) external nonReentrant {
        Book storage b = _requireBookOwner(agentId);
        uint256 received = _pullStake(amount);
        b.staked += received;
        _s.totals.staked += received;
        emit Staked(agentId, msg.sender, received, b.staked);
        _clearCallIfCovered(agentId, b);
        SeatBooks.grow(_s, _env(), agentId);
    }

    /// @notice Raise the line to what the stake and the tier support now.
    function raise(uint256 agentId) external nonReentrant {
        Book storage b = _s.books[agentId];
        if (!b.open || b.defaulted) revert NoBook();
        _requireActor(agentId);
        if (!SeatBooks.grow(_s, _env(), agentId)) revert NothingToDo();
    }

    /// @notice Borrow on a seat line. The only way money leaves this vault's lines.
    /// @param term one day to `maxLoanTerm`
    /// @param maxFee revert if the loan's fee is higher
    function draw(uint256 agentId, uint256 amount, uint32 term, address to, uint256 maxFee)
        external
        nonReentrant
        returns (uint256 loanId)
    {
        _requireActor(agentId);
        if (term > _s.rules.maxLoanTerm) revert BadTerm();
        uint256 price = _requireDrawable(agentId, amount);

        // unlock the lines for this one loan
        pool.setSponsorMaxTerm(sponsorId, term);
        loanId = pool.borrow(agentId, amount, term, to, maxFee);
        pool.setSponsorMaxTerm(sponsorId, LOCKED);

        _s.totals.principalOut += amount;
        _s.openLoans[agentId].push(loanId);
        _s.books[agentId].usedAt = SafeCast.toUint40(block.timestamp);
        emit Drawn(loanId, agentId, to, amount, price);
    }

    /// @notice Ask for stake back. It stops counting for new loans at once and leaves after `releaseDelay`.
    function requestRelease(uint256 agentId, uint256 amount) external nonReentrant {
        Book storage b = _requireBookOwner(agentId);
        if (amount == 0 || amount > b.staked) revert NothingToDo();
        b.pendingRelease = amount;
        b.releaseAt = SafeCast.toUint40(block.timestamp + _s.rules.releaseDelay);
        emit ReleaseRequested(agentId, amount, b.releaseAt);
    }

    /// @notice Take released stake out. Taking all of it closes the line, so no loan may be open; what stays must
    ///         still cover every open loan at today's price.
    function release(uint256 agentId) external nonReentrant {
        _requireBookOwner(agentId);
        SeatBooks.release(_s, _env(), agentId);
    }

    /// @notice Claim the USDG credited to your book.
    function claimFees(uint256 agentId) external nonReentrant returns (uint256 amount) {
        Book storage b = _requireBookOwner(agentId);
        amount = b.fees;
        if (amount == 0) revert ZeroAmount();
        SeatBooks.pullFees(_env());
        b.fees = 0;
        _s.totals.bookFees -= amount;
        usdg.safeTransfer(msg.sender, amount);
        emit FeesClaimed(agentId, msg.sender, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Record keeping (anyone)
    // ---------------------------------------------------------------------------------------------

    /// @notice Record a repaid seat loan: credit its fee, count it toward the next tier, or drop a tier if it was
    ///         late. `draw` does this by itself for the agent's older loans.
    function recordLoan(uint256 loanId) external nonReentrant {
        _requireSponsorId();
        SeatBooks.recordLoan(_s, _env(), loanId, false);
    }

    /// @notice Move a book up a tier once it has spent `tierWait` there with enough counted loans.
    function promote(uint256 agentId) external nonReentrant {
        if (!SeatBooks.promote(_s, _env(), agentId)) revert NothingToDo();
    }

    /// @notice Give the unused part of a line back to the vault when the stake no longer supports it, or when the
    ///         line has not been used for `idleAfter`. The owner can raise it again. Anyone may call.
    function trim(uint256 agentId) external nonReentrant {
        SeatBooks.trim(_s, _env(), agentId);
    }

    // ---------------------------------------------------------------------------------------------
    // Rescue: a thin stake repays its loan before the loan goes bad
    // ---------------------------------------------------------------------------------------------

    /// @notice Mark a book whose stake is worth less than `rescueBps` of what it owes. The owner has `callDelay`
    ///         to add stake or repay. Anyone may call; calling again once the stake is fine clears the mark.
    function callStake(uint256 agentId) external nonReentrant {
        Book storage b = _s.books[agentId];
        if (!b.open || b.defaulted) revert NoBook();
        SeatEnv memory e = _env();
        SeatBooks.sync(_s, e, agentId);
        (uint256 value, uint256 owed, bool thin) = SeatChecks.health(_s, e, agentId);
        if (!thin) {
            if (b.calledAt == 0) revert StakeIsFine();
            if (!_clearCallIfCovered(agentId, b)) revert CallStands();
            return;
        }
        if (b.calledAt != 0) revert NothingToDo();
        b.calledAt = SafeCast.toUint40(block.timestamp);
        emit StakeCalled(agentId, value, owed);
    }

    /// @notice Sell part of a called stake and repay one of its loans with it. What the sale brings above the
    ///         loan goes to the owner's claimable USDG. The agent's record shows a repaid loan, not a default.
    /// @param amountIn stake to sell; it may be worth at most 25% more than the loan
    /// @param minUsdgOut on top of the vault's own floor: the loan, and the market price minus `maxSlipBps`
    function rescue(uint256 loanId, uint256 amountIn, uint256 minUsdgOut) external nonReentrant {
        _requireOperator();
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Open) revert NotOurLoan();
        uint256 agentId = ln.agentId;
        Book storage b = _s.books[agentId];
        if (!b.open || b.defaulted) revert NoBook();
        SeatEnv memory e = _env();
        (,, bool thin) = SeatChecks.health(_s, e, agentId);
        if (!thin) revert StakeIsFine();
        if (b.calledAt == 0 || block.timestamp < uint256(b.calledAt) + _s.rules.callDelay) revert TooEarly();

        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        b.staked -= amountIn;
        _s.totals.staked -= amountIn;
        if (b.pendingRelease > b.staked) b.pendingRelease = b.staked;
        uint256 got = SeatChecks.sell(_s, e, amountIn, Math.max(minUsdgOut, due), due);

        usdg.forceApprove(address(pool), due);
        pool.repay(loanId, agentId, due);
        b.fees += got - due;
        _s.totals.bookFees += got - due;
        SeatBooks.recordLoan(_s, e, loanId, true);
        _clearCallIfCovered(agentId, b);
        emit Rescued(loanId, agentId, amountIn, got, due);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsorHook
    function onDefault(uint256 loanId, uint256, uint256) external nonReentrant {
        if (msg.sender != address(pool)) revert NotPool();
        SeatBooks.processDefault(_s, _env(), loanId);
    }

    /// @notice Settle a defaulted seat loan if the hook did not run. Anyone can call.
    function processDefault(uint256 loanId) external nonReentrant {
        _requireSponsorId();
        SeatBooks.processDefault(_s, _env(), loanId);
    }

    /// @notice Give a defaulted book's owner what is left of the stake once no loan of it is open. Anyone can call.
    function finalize(uint256 agentId) external nonReentrant {
        if (!SeatBooks.finalizeIfClear(_s, _env(), agentId)) revert LoanOpen();
    }

    /// @notice Sell seized stake and put the USDG back behind the vault, until defaults have cost it nothing.
    function recover(uint256 amountIn, uint256 minUsdgOut) external nonReentrant {
        _requireOperator();
        uint256 loss = _s.totals.lossToRecover;
        if (loss == 0) revert NothingToDo();
        _s.totals.seized -= amountIn;
        uint256 got = SeatChecks.sell(_s, _env(), amountIn, minUsdgOut, loss);
        uint256 back = Math.min(got, loss);
        _s.totals.lossToRecover = loss - back;
        _s.totals.buffer += got - back;
        _stake(back);
        emit LossRecovered(amountIn, got, loss - back);
    }

    /// @notice Burn the seized stake that is left once the vault has its USDG back. Anyone can call.
    function burnSeized() external nonReentrant {
        uint256 amount = _s.totals.seized;
        if (amount == 0 || _s.totals.lossToRecover != 0) revert NothingToDo();
        _s.totals.seized = 0;
        stakeToken.safeTransfer(DEAD, amount);
        emit SeizedBurned(amount);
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

    /// @notice Let another contract add stake under this vault's identity (the older seat vault, which the
    ///         creator-fee splitter pays into). It gets the pool's operator rights on the identity, so only a
    ///         contract that cannot be told to do anything else belongs here.
    function setFeeder(address feeder, bool on) external onlyOwner {
        _requireSponsorId();
        pool.setOperator(sponsorId, feeder, on);
    }

    function setMarket(ISeatMarket market_) external onlyOwner {
        if (address(market_) == address(0)) revert ZeroAddress();
        _s.market = market_;
        emit MarketSet(address(market_));
    }

    /// @notice Set the contract that sells stake. Zero turns selling off: no rescues, no recovery.
    function setSeller(ISeatSeller seller_) external onlyOwner {
        _s.seller = seller_;
        emit SellerSet(address(seller_));
    }

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function setRules(Rules calldata r) external onlyOwner {
        SeatChecks.setRules(_s, r);
        emit RulesSet();
    }

    /// @notice Lend again after the defaults that stopped it were looked at.
    function resetBreaker() external onlyOwner {
        uint256 week = block.timestamp / EPOCH;
        for (uint256 i; i < 5; ++i) {
            delete _s.defaultedInWeek[week - i];
        }
        emit BreakerReset();
    }

    /// @notice Withdraw buffer USDG to the payout wallet (`to` must be it).
    function withdrawBuffer(address to, uint256 amount) external onlyOwner nonReentrant {
        _requirePayout(to);
        _takeBuffer(amount);
        usdg.safeTransfer(to, amount);
        emit BufferWithdrawn(to, amount);
    }

    /// @notice Stake buffer USDG into the pool as more vault backing.
    function restakeBuffer(uint256 amount) external onlyOwner nonReentrant {
        _takeBuffer(amount);
        _stake(amount);
        emit BufferRestaked(amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function books(uint256 agentId) external view returns (Book memory) {
        return _s.books[agentId];
    }

    function openLoansOf(uint256 agentId) external view returns (uint256[] memory) {
        return _s.openLoans[agentId];
    }

    function rules() external view returns (Rules memory) {
        return _s.rules;
    }

    function totals() external view returns (Totals memory) {
        return _s.totals;
    }

    function market() external view returns (ISeatMarket) {
        return _s.market;
    }

    function seller() external view returns (ISeatSeller) {
        return _s.seller;
    }

    function loanRecorded(uint256 loanId) external view returns (bool) {
        return _s.loanRecorded[loanId];
    }

    /// @notice When this owner may open a line again (0 or a past time = now).
    function mayOpenAt(address owner_) public view returns (uint256) {
        uint256 opened = _s.lastOpenAt[owner_];
        uint256 closed = _s.lastCloseAt[owner_];
        if (opened != 0) opened += _s.rules.ownerCooldown;
        if (closed != 0) closed += _s.rules.reopenWait;
        return Math.max(opened, closed);
    }

    /// @notice What this week still allows: new lines and line raises, in USDG.
    function weekRoom() external view returns (uint256 toOpen, uint256 toRaise) {
        uint256 week = block.timestamp / EPOCH;
        uint256 opened = _s.openedInWeek[week];
        uint256 raised = _s.raisedInWeek[week];
        toOpen = _s.rules.weekOpen > opened ? _s.rules.weekOpen - opened : 0;
        toRaise = _s.rules.weekRaise > raised ? _s.rules.weekRaise - raised : 0;
    }

    /// @notice What `draw` would lend this agent right now, and why not more.
    function drawable(uint256 agentId) external view returns (uint256 available, Stop why, uint256 price) {
        return SeatChecks.limit(_s, _env(), agentId);
    }

    /// @notice What the stake is worth in the market, what the agent owes on its seat loans, and whether the
    ///         stake is thin enough to be called.
    function health(uint256 agentId) external view returns (uint256 stakeValue, uint256 owed, bool thin) {
        return SeatChecks.health(_s, _env(), agentId);
    }

    /// @notice The line `amount` of stake would support today, before tier and vault room.
    function supportedBy(uint256 amount) external view returns (uint256 line, bool live) {
        return SeatChecks.covers(_s, _unit, amount);
    }

    /// @notice Line ceiling of a tier: $50, $100, $175, $300, $500.
    function tierCeiling(uint8 tier) external pure returns (uint256) {
        return SeatChecks.ceiling(tier);
    }

    /// @notice True while recent defaults keep the vault from lending.
    function breakerTripped() external view returns (bool) {
        return SeatChecks.breakerTripped(_s);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _afterSponsorIdSet(uint256 id) internal override {
        pool.setSponsorHook(id, address(this));
        pool.setSponsorMaxTerm(id, LOCKED);
    }

    function _env() internal view returns (SeatEnv memory) {
        return SeatEnv({
            pool: pool, registry: registry, usdg: usdg, token: stakeToken, unit: _unit, sponsorId: sponsorId
        });
    }

    function _openBook(uint256 agentId, uint256 received) internal {
        uint40 t = SafeCast.toUint40(block.timestamp);
        Book storage b = _s.books[agentId];
        b.owner = msg.sender;
        b.tier = 1;
        b.open = true;
        b.tierSince = t;
        b.openedAt = t;
        b.raisedAt = t;
        b.usedAt = t;
        b.staked = received;
        // defaults of an earlier book of this agent under this vault are settled already
        b.settledDefaults = pool.defaultsUnder(agentId, sponsorId);
        _s.totals.staked += received;
        emit Staked(agentId, msg.sender, received, received);
    }

    function _requireCovered(uint256 staked, uint256 line) internal view {
        (uint256 supported, bool live) = SeatChecks.covers(_s, _unit, staked);
        if (!live) revert CannotDraw(Stop.Price);
        if (supported < line) revert NotCovered();
    }

    function _requireDrawable(uint256 agentId, uint256 amount) internal returns (uint256) {
        SeatEnv memory e = _env();
        SeatBooks.sync(_s, e, agentId);
        (uint256 available, Stop why, uint256 price) = SeatChecks.limit(_s, e, agentId);
        if (why != Stop.None) revert CannotDraw(why);
        if (amount > available) revert OverLimit(available);
        return price;
    }

    function _clearCall(uint256 agentId, Book storage b) internal {
        if (b.calledAt == 0) return;
        b.calledAt = 0;
        emit CallCleared(agentId);
    }

    /// @dev Fix of the 22 Dec 2026 review (seat M-1). A call ends only when the stake covers its open loans by
    ///      `rescueBps` at the LOWER of the posted and the live price, with a posted price from the last day. A dust
    ///      stake, or a pump of the pool inside one transaction, leaves the call standing; the higher price still
    ///      decides when a stake is thin enough to call and to sell, so neither price alone can force a sale.
    ///      Returns true when no call is left.
    function _clearCallIfCovered(uint256 agentId, Book storage b) internal returns (bool) {
        if (b.calledAt == 0) return true;
        (uint256 posted, uint256 at) = _s.market.postedPrice();
        if (posted == 0 || block.timestamp - at > 1 days) return false;
        uint256 spot = _s.market.spotPrice();
        (uint256 value, uint256 owed,) = SeatChecks.health(_s, _env(), agentId);
        if (owed != 0) {
            uint256 low = Math.mulDiv(value, Math.min(posted, spot), Math.max(posted, spot));
            if (low * 10_000 < owed * _s.rules.rescueBps) return false;
        }
        _clearCall(agentId, b);
        return true;
    }

    /// @dev An open book of the caller that has not defaulted.
    function _requireBookOwner(uint256 agentId) internal view returns (Book storage b) {
        b = _s.books[agentId];
        if (!b.open) revert NoBook();
        if (b.owner != msg.sender) revert NotBookOwner();
        if (b.defaulted) revert DefaultPending();
    }

    /// @dev The agent's owner, its registry wallet, or an operator the owner approved in the pool.
    function _requireActor(uint256 agentId) internal view {
        if (!pool.isAuthorized(agentId, msg.sender) && registry.getAgentWallet(agentId) != msg.sender) {
            revert NotAllowed();
        }
    }

    function _requireOperator() internal view {
        if (msg.sender != operator && msg.sender != owner()) revert NotAllowed();
    }

    function _requireCooledDown() internal view {
        if (block.timestamp < mayOpenAt(msg.sender)) revert Cooldown();
    }

    function _takeBuffer(uint256 amount) internal {
        if (amount > _s.totals.buffer) revert ExceedsBuffer();
        SeatBooks.pullFees(_env());
        _s.totals.buffer -= amount;
    }

    function _pullStake(uint256 amount) internal returns (uint256 received) {
        if (amount == 0) revert ZeroAmount();
        uint256 before = stakeToken.balanceOf(address(this));
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        received = stakeToken.balanceOf(address(this)) - before;
    }
}
