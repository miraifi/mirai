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
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";
import {SponsorBase} from "./base/SponsorBase.sol";

/// @title SeatVault
/// @notice An agent's owner stakes the platform token behind its own agent's line; the vault's own USDG
///         stake in the pool backs the line. The stake must be worth 2x the line (3x when the price is
///         volatile or stale). Books move up tiers T1..T5 ($50..$500) through counted loans and drop a
///         tier on a late repayment. On a default 75% of the owner's stake burns and 25% goes back.
contract SeatVault is SponsorBase, ISponsorHook {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_TIER = 5;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    struct Book {
        address owner; // the staker (agent owner when the book opened)
        uint8 tier; // 1..5
        uint8 counted; // counted loans at this tier
        bool open;
        bool burned; // a default already burned this book's stake
        uint40 tierSince;
        uint40 openedAt;
        uint40 releaseAt;
        uint256 staked;
        uint256 pendingRelease;
        uint256 fees; // claimable USDG
        uint256 settledDefaults;
    }

    struct SeatParams {
        uint32 maxPriceAge; // older prices count as stale (45 minutes)
        uint16 baseCoverBps; // stake value / line, normal (20000 = 2x)
        uint16 stressCoverBps; // stake value / line, volatile or stale (30000 = 3x)
        uint64 minOpenLine; // smallest opening line ($25)
        uint32 tierWait; // time at a tier before moving up (14 days)
        uint8 loansPerTier; // counted loans to move up (3)
        uint32 minCountedTerm; // (8 days)
        uint32 maxCountedTerm; // (10 days)
        uint32 minHeld; // a counted loan is held at least this long (7 days)
        uint32 maxLoanTerm; // term cap for loans on seat lines (10 days)
        uint32 ownerCooldown; // one new line per owner address per this period (7 days)
        uint32 releaseDelay; // (7 days)
        uint16 burnBps; // share of the owner's stake burned on default (7500)
        uint16 bookFeeBps; // share of the sponsor fee credited to the book (7500); the rest is buffer
    }

    /// @notice The platform token stakers lock (set later by the owner).
    IERC20 public platformToken;
    uint8 public platformDecimals;
    /// @notice USDG price source for the platform token.
    IPriceOracle public oracle;

    SeatParams internal _sp;

    /// @notice Platform tokens staked across all books.
    uint256 public totalStaked;
    /// @notice USDG kept as a buffer (the non-book part of sponsor fees).
    uint256 public buffer;
    /// @notice USDG owed to books (claimable fees).
    uint256 public totalBookFees;

    mapping(uint256 => Book) internal _books;
    mapping(address => uint256) public lastOpenAt;
    mapping(uint256 => bool) public loanRecorded;
    mapping(uint256 => bool) public defaultProcessed;

    event SeatStaked(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 totalStake);
    event SeatLineOpened(uint256 indexed agentId, address indexed owner, uint256 line, uint8 tier);
    event SeatTierChanged(uint256 indexed agentId, uint8 oldTier, uint8 newTier);
    event SeatReleaseRequested(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 releaseAt);
    event SeatReleased(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 remaining);
    event SeatBurned(uint256 indexed agentId, uint256 indexed loanId, uint256 burned, uint256 returned);
    event SeatLoanRecorded(uint256 indexed loanId, uint256 indexed agentId, bool counted, bool late, uint256 bookFee);
    event SeatFeesClaimed(uint256 indexed agentId, address indexed to, uint256 amount);
    event PlatformTokenSet(address token, address oracle);
    event OracleSet(address oracle);
    event SeatParamsUpdated();
    event BufferWithdrawn(address indexed to, uint256 amount);
    event BufferRestaked(uint256 amount);

    error TokenNotSet();
    error TokenInUse();
    error AgentBlocked();
    error BookOpen();
    error NoBook();
    error NotBookOwner();
    error Cooldown();
    error LineOutOfRange();
    error InsufficientStake();
    error InsufficientCapacity();
    error NotOurLoan();
    error NotRepaid();
    error AlreadyRecorded();
    error NotEligible();
    error NoRelease();
    error TooEarly();
    error DefaultPending();
    error NoDefault();
    error InvalidParams();
    error ExceedsBuffer();

    constructor(IMiraiPool pool_, IERC20 usdg_, IIdentityRegistry registry_, address owner_)
        SponsorBase(pool_, usdg_, registry_, owner_)
    {
        _sp = SeatParams({
            maxPriceAge: 45 minutes,
            baseCoverBps: 20_000,
            stressCoverBps: 30_000,
            minOpenLine: 25e6,
            tierWait: 14 days,
            loansPerTier: 3,
            minCountedTerm: 8 days,
            maxCountedTerm: 10 days,
            minHeld: 7 days,
            maxLoanTerm: 10 days,
            ownerCooldown: 7 days,
            releaseDelay: 7 days,
            burnBps: 7500,
            bookFeeBps: 7500
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Owners of agents
    // ---------------------------------------------------------------------------------------------

    /// @notice Stake platform tokens behind your own agent and open its T1 line.
    /// @param line opening line, minOpenLine..T1 ceiling, covered 2x (3x) by the stake's value
    /// @param c consent naming this vault's sponsor id
    function open(uint256 agentId, uint256 stakeAmount, uint256 line, Consent calldata c, bytes calldata sig)
        external
        nonReentrant
    {
        _requireSponsorId();
        if (address(platformToken) == address(0)) revert TokenNotSet();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (pool.isBlocked(agentId)) revert AgentBlocked();
        Book storage b = _books[agentId];
        if (b.open) revert BookOpen();
        uint256 last = lastOpenAt[msg.sender];
        if (last != 0 && block.timestamp < last + _sp.ownerCooldown) revert Cooldown();
        if (line < _sp.minOpenLine || line > tierCeiling(1)) revert LineOutOfRange();
        if (line > pool.free(sponsorId)) revert InsufficientCapacity();

        uint256 received = _pullStake(stakeAmount);
        (uint256 value, uint256 cover) = _stakeValue(received);
        if (value * BPS < line * cover) revert InsufficientStake();

        _books[agentId] = Book({
            owner: msg.sender,
            tier: 1,
            counted: 0,
            open: true,
            burned: false,
            tierSince: SafeCast.toUint40(block.timestamp),
            openedAt: SafeCast.toUint40(block.timestamp),
            releaseAt: 0,
            staked: received,
            pendingRelease: 0,
            fees: 0,
            settledDefaults: 0
        });
        totalStaked += received;
        lastOpenAt[msg.sender] = block.timestamp;

        pool.vouchWithConsent(sponsorId, agentId, line, 0, c, sig);
        emit SeatStaked(agentId, msg.sender, received, received);
        emit SeatLineOpened(agentId, msg.sender, line, 1);
    }

    /// @notice Add stake to your book; the line grows toward the tier ceiling if the stake allows.
    function stake(uint256 agentId, uint256 amount) external nonReentrant {
        Book storage b = _requireBookOwner(agentId);
        if (b.burned) revert DefaultPending();
        uint256 received = _pullStake(amount);
        b.staked += received;
        totalStaked += received;
        emit SeatStaked(agentId, msg.sender, received, b.staked);
        _growLine(agentId, b);
    }

    /// @notice Ask to release staked tokens. The release can run after releaseDelay.
    function requestRelease(uint256 agentId, uint256 amount) external nonReentrant {
        Book storage b = _requireBookOwner(agentId);
        if (b.burned) revert DefaultPending();
        if (amount == 0 || amount > b.staked) revert InvalidParams();
        b.pendingRelease = amount;
        b.releaseAt = SafeCast.toUint40(block.timestamp + _sp.releaseDelay);
        emit SeatReleaseRequested(agentId, msg.sender, amount, b.releaseAt);
    }

    /// @notice Run a matured release. Releasing everything closes the line (no loan may be open);
    ///         a partial release must leave the line covered (the unused part is trimmed if needed).
    function release(uint256 agentId) external nonReentrant {
        Book storage b = _requireBookOwner(agentId);
        if (b.pendingRelease == 0) revert NoRelease();
        if (block.timestamp < b.releaseAt) revert TooEarly();
        if (pool.defaultsUnder(agentId, sponsorId) != b.settledDefaults) revert DefaultPending();
        uint256 amount = Math.min(b.pendingRelease, b.staked);
        uint256 remaining = b.staked - amount;
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (remaining == 0) {
                if (l.principalOut != 0) revert LoanOpen();
                pool.unvouch(agentId, l.delegatedIn);
            } else {
                (uint256 value, uint256 cover) = _stakeValue(remaining);
                uint256 supported = value * BPS / cover;
                if (l.delegatedIn > supported) {
                    uint256 cut = Math.min(l.delegatedIn - supported, l.delegatedIn - l.principalOut);
                    if (l.delegatedIn - cut > supported) revert InsufficientStake();
                    pool.unvouch(agentId, cut);
                }
            }
        }
        address to = b.owner;
        b.staked = remaining;
        b.pendingRelease = 0;
        b.releaseAt = 0;
        totalStaked -= amount;
        if (remaining == 0) _closeBook(agentId, b);
        platformToken.safeTransfer(to, amount);
        emit SeatReleased(agentId, to, amount, remaining);
    }

    /// @notice Claim the USDG fees credited to your book.
    function claimFees(uint256 agentId) external nonReentrant returns (uint256 amount) {
        Book storage b = _requireBookOwner(agentId);
        amount = b.fees;
        if (amount == 0) revert ZeroAmount();
        _pullSponsorFees();
        b.fees = 0;
        totalBookFees -= amount;
        usdg.safeTransfer(msg.sender, amount);
        emit SeatFeesClaimed(agentId, msg.sender, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Record keeping (anyone)
    // ---------------------------------------------------------------------------------------------

    /// @notice Record a repaid loan of a seat line: credits its sponsor fee (75% book / 25% buffer),
    ///         counts it toward the next tier, or drops a tier if it was repaid late. Anyone can call.
    function recordLoan(uint256 loanId) external nonReentrant {
        if (loanRecorded[loanId]) revert AlreadyRecorded();
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId) revert NotOurLoan();
        if (ln.status != LoanStatus.Repaid) revert NotRepaid();
        loanRecorded[loanId] = true;

        uint256 agentId = ln.agentId;
        Book storage b = _books[agentId];
        bool ofThisBook = b.open && ln.startAt >= b.openedAt;
        uint256 bookFee = ofThisBook ? uint256(ln.sponsorPaid) * _sp.bookFeeBps / BPS : 0;
        buffer += ln.sponsorPaid - bookFee;
        bool late = ln.repaidAt > ln.dueAt;
        bool counted;
        if (ofThisBook) {
            b.fees += bookFee;
            totalBookFees += bookFee;
            if (late) {
                _dropTier(agentId, b);
            } else if (_counts(ln, b)) {
                b.counted += 1;
                counted = true;
                _tryPromote(agentId, b);
            }
        }
        emit SeatLoanRecorded(loanId, agentId, counted, late, bookFee);
    }

    /// @notice Move a book up a tier once it has spent tierWait at its tier and has loansPerTier
    ///         counted loans. Anyone can call.
    function promote(uint256 agentId) external nonReentrant {
        Book storage b = _books[agentId];
        if (!b.open || !_tryPromote(agentId, b)) revert NotEligible();
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsorHook
    function onDefault(uint256 loanId, uint256, uint256) external nonReentrant {
        if (msg.sender != address(pool)) revert NotPool();
        _processDefault(loanId);
    }

    /// @notice Settle a defaulted seat loan if the hook did not run. Anyone can call.
    function processDefault(uint256 loanId) external nonReentrant {
        _processDefault(loanId);
    }

    /// @notice Return the unburned 25% of a defaulted book once no loan of it is open. Anyone can call.
    function finalize(uint256 agentId) external nonReentrant {
        Book storage b = _books[agentId];
        if (!b.open) revert NoBook();
        if (pool.defaultsUnder(agentId, sponsorId) != b.settledDefaults) revert DefaultPending();
        if (!b.burned) revert NoDefault();
        (bool done,) = _finalizeIfClear(agentId, b);
        if (!done) revert LoanOpen();
    }

    // ---------------------------------------------------------------------------------------------
    // Vault owner
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to the vault's stake. Anyone can fund.
    function fund(uint256 assets) external nonReentrant {
        usdg.safeTransferFrom(msg.sender, address(this), assets);
        _stake(assets);
    }

    /// @notice Set the platform token and its oracle. The token can change only while nothing is staked.
    function setPlatformToken(IERC20 token, IPriceOracle oracle_) external onlyOwner {
        if (address(token) == address(0) || address(oracle_) == address(0)) revert ZeroAddress();
        if (totalStaked != 0 && token != platformToken) revert TokenInUse();
        platformToken = token;
        platformDecimals = IERC20Metadata(address(token)).decimals();
        oracle = oracle_;
        emit PlatformTokenSet(address(token), address(oracle_));
    }

    function setOracle(IPriceOracle oracle_) external onlyOwner {
        if (address(oracle_) == address(0)) revert ZeroAddress();
        oracle = oracle_;
        emit OracleSet(address(oracle_));
    }

    function setSeatParams(SeatParams calldata sp) external onlyOwner {
        if (
            sp.baseCoverBps < BPS || sp.stressCoverBps < sp.baseCoverBps || sp.loansPerTier == 0
                || sp.minCountedTerm > sp.maxCountedTerm || sp.maxLoanTerm == 0 || sp.burnBps > BPS
                || sp.bookFeeBps > BPS || sp.minOpenLine > tierCeiling(1)
        ) revert InvalidParams();
        _sp = sp;
        if (hasSponsorId) pool.setSponsorMaxTerm(sponsorId, sp.maxLoanTerm);
        emit SeatParamsUpdated();
    }

    /// @notice Withdraw buffer USDG to the payout wallet (`to` must be it).
    function withdrawBuffer(address to, uint256 amount) external onlyOwner nonReentrant {
        _requirePayout(to);
        if (amount > buffer) revert ExceedsBuffer();
        _pullSponsorFees();
        buffer -= amount;
        usdg.safeTransfer(to, amount);
        emit BufferWithdrawn(to, amount);
    }

    /// @notice Stake buffer USDG into the pool as more vault backing.
    function restakeBuffer(uint256 amount) external onlyOwner nonReentrant {
        if (amount > buffer) revert ExceedsBuffer();
        _pullSponsorFees();
        buffer -= amount;
        _stake(amount);
        emit BufferRestaked(amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function books(uint256 agentId) external view returns (Book memory) {
        return _books[agentId];
    }

    function seatParams() external view returns (SeatParams memory) {
        return _sp;
    }

    /// @notice Line ceiling of a tier: T1 $50, T2 $100, T3 $175, T4 $300, T5 $500.
    function tierCeiling(uint8 tier) public pure returns (uint256) {
        if (tier <= 1) return 50e6;
        if (tier == 2) return 100e6;
        if (tier == 3) return 175e6;
        if (tier == 4) return 300e6;
        return 500e6;
    }

    /// @notice USDG value of `amount` platform tokens and the cover ratio that applies now.
    function stakeValue(uint256 amount) external view returns (uint256 value, uint256 coverBps) {
        return _stakeValue(amount);
    }

    /// @notice The line a book's stake and tier support now (before vault capacity).
    function supportedLine(uint256 agentId) external view returns (uint256) {
        Book storage b = _books[agentId];
        if (!b.open) return 0;
        (uint256 value, uint256 cover) = _stakeValue(b.staked);
        return Math.min(tierCeiling(b.tier), value * BPS / cover);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _afterSponsorIdSet(uint256 id) internal override {
        pool.setSponsorHook(id, address(this));
        pool.setSponsorMaxTerm(id, _sp.maxLoanTerm);
    }

    function _requireBookOwner(uint256 agentId) internal view returns (Book storage b) {
        b = _books[agentId];
        if (!b.open) revert NoBook();
        if (b.owner != msg.sender) revert NotBookOwner();
    }

    function _pullStake(uint256 amount) internal returns (uint256 received) {
        if (amount == 0) revert ZeroAmount();
        uint256 before = platformToken.balanceOf(address(this));
        platformToken.safeTransferFrom(msg.sender, address(this), amount);
        received = platformToken.balanceOf(address(this)) - before;
    }

    function _stakeValue(uint256 amount) internal view returns (uint256 value, uint256 cover) {
        cover = _sp.stressCoverBps;
        if (address(oracle) == address(0) || address(platformToken) == address(0)) return (0, cover);
        try oracle.getPrice(address(platformToken)) returns (uint256 price, uint256 updatedAt, bool volatile_) {
            bool stale = updatedAt > block.timestamp || block.timestamp - updatedAt > _sp.maxPriceAge;
            if (!volatile_ && !stale) cover = _sp.baseCoverBps;
            value = Math.mulDiv(amount, price, 10 ** platformDecimals);
        } catch {}
    }

    function _counts(Loan memory ln, Book storage b) internal view returns (bool) {
        return ln.startAt >= b.tierSince && ln.term >= _sp.minCountedTerm && ln.term <= _sp.maxCountedTerm
            && ln.repaidAt - ln.startAt >= _sp.minHeld && uint256(ln.principal) * 2 >= tierCeiling(b.tier);
    }

    function _tryPromote(uint256 agentId, Book storage b) internal returns (bool) {
        if (b.tier >= MAX_TIER || b.counted < _sp.loansPerTier || block.timestamp < uint256(b.tierSince) + _sp.tierWait)
        {
            return false;
        }
        uint8 old = b.tier;
        b.tier = old + 1;
        b.counted = 0;
        b.tierSince = SafeCast.toUint40(block.timestamp);
        emit SeatTierChanged(agentId, old, b.tier);
        _growLine(agentId, b);
        return true;
    }

    function _dropTier(uint256 agentId, Book storage b) internal {
        uint8 old = b.tier;
        if (old > 1) b.tier = old - 1;
        b.counted = 0;
        b.tierSince = SafeCast.toUint40(block.timestamp);
        emit SeatTierChanged(agentId, old, b.tier);
        Line memory l = pool.lines(agentId);
        uint256 ceiling = tierCeiling(b.tier);
        if (_isOurLine(l) && l.delegatedIn > ceiling) {
            uint256 cut = Math.min(l.delegatedIn - ceiling, l.delegatedIn - l.principalOut);
            if (cut != 0) pool.unvouch(agentId, cut);
        }
    }

    function _growLine(uint256 agentId, Book storage b) internal {
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l)) return;
        (uint256 value, uint256 cover) = _stakeValue(b.staked);
        uint256 target = Math.min(tierCeiling(b.tier), value * BPS / cover);
        if (target <= l.delegatedIn) return;
        uint256 add = Math.min(target - l.delegatedIn, pool.free(sponsorId));
        if (add != 0) pool.vouch(sponsorId, agentId, add);
    }

    function _processDefault(uint256 loanId) internal {
        if (defaultProcessed[loanId]) return;
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Defaulted) revert NotOurLoan();
        defaultProcessed[loanId] = true;
        uint256 agentId = ln.agentId;
        Book storage b = _books[agentId];
        if (!b.open) return;
        b.settledDefaults += 1;
        uint256 burned;
        if (!b.burned) {
            b.burned = true;
            burned = b.staked * _sp.burnBps / BPS;
            b.staked -= burned;
            totalStaked -= burned;
            b.pendingRelease = 0;
            b.releaseAt = 0;
            // fees credited to a defaulted book are forfeited to the buffer
            buffer += b.fees;
            totalBookFees -= b.fees;
            b.fees = 0;
            if (burned != 0) platformToken.safeTransfer(DEAD, burned);
        }
        (, uint256 returned) = _finalizeIfClear(agentId, b);
        emit SeatBurned(agentId, loanId, burned, returned);
    }

    /// @dev Once no loan of the agent is open: unvouch what is left of the line, return the remaining
    ///      stake to the book owner and close the book.
    function _finalizeIfClear(uint256 agentId, Book storage b) internal returns (bool done, uint256 returned) {
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) return (false, 0);
            pool.unvouch(agentId, l.delegatedIn);
        }
        address to = b.owner;
        returned = b.staked;
        totalStaked -= returned;
        b.staked = 0;
        _closeBook(agentId, b);
        if (returned != 0) platformToken.safeTransfer(to, returned);
        emit SeatReleased(agentId, to, returned, 0);
        return (true, returned);
    }

    /// @dev Close a book; any fees still credited are paid to its owner.
    function _closeBook(uint256 agentId, Book storage b) internal {
        address to = b.owner;
        uint256 fees = b.fees;
        delete _books[agentId];
        if (fees != 0) {
            _pullSponsorFees();
            totalBookFees -= fees;
            usdg.safeTransfer(to, fees);
            emit SeatFeesClaimed(agentId, to, fees);
        }
    }
}
