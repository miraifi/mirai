// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {Consent, LoanStatus, Loan, Line, AgentRecord} from "../../MiraiTypes.sol";
import {IMiraiPool} from "../../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "../../interfaces/ISponsorHook.sol";
import {IPriceOracle} from "../../interfaces/IPriceOracle.sol";
import {SponsorBase} from "../../base/SponsorBase.sol";
import {GuardianPause} from "./GuardianPause.sol";
import {DefaultBreaker} from "./base/DefaultBreaker.sol";

/// @title TokenSeatVault
/// @notice An agent's owner, and only its owner, stakes $MIRAI behind its own agent to open the agent's line. The
///         vault's root backs every line 100% with its own USDG stake in the pool, so lenders never carry the line;
///         the owner's $MIRAI is collateral that answers for a default: `burnBps` (75%) of it goes to the sink, the
///         rest back to the owner once no loan of the seat is open.
///
///         Sizing: a line of L USDG needs L x `stakePerUsd` token units staked. `stakePerUsd` follows the token's
///         price through `resize()` (anyone): it rises at once when the price falls, falls at most by half once a
///         day when the price rises (never on a volatile reading), and always stays within the owner's bounds. A seat
///         that falls under its requirement can be trimmed by anyone (`refresh`), taking back only unused line.
///
///         Lessons built in: a seat is bound to the owner who opened it (a sale lets anyone trim its unused line and
///         close it, every token back to the seller); idle seats expire and free the root's capacity; a seat cannot
///         be closed past a default the vault has not processed; the root never vouches more than `vouchCap` in
///         total nor more than `epochCap` of new line per epoch; a loss breaker stops new lines after `breakerLoss`.
/// @dev The owner is the TimelockController. The token is set once (it may not exist at deployment).
contract TokenSeatVault is SponsorBase, GuardianPause, DefaultBreaker, ISponsorHook {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    /// @notice One USDG of line, in USDG base units.
    uint256 public constant USD = 1e6;
    /// @notice `resize()` lowers `stakePerUsd` at most once per this interval.
    uint256 public constant CUT_INTERVAL = 1 days;
    /// @notice The sink used when the deployer names none.
    address public constant DEFAULT_SINK = 0x000000000000000000000000000000000000dEaD;

    struct Seat {
        address owner; // the agent owner who opened it; every token of the seat goes back to this address
        uint40 openedAt;
        uint40 touchedAt; // last open or raise
        bool slashed; // a default already took burnBps of the stake
        uint256 staked; // token units held for the seat
    }

    struct SeatParams {
        uint64 minLine; // smallest opening line (25 USDG)
        uint64 maxLine; // largest line (100 USDG)
        uint64 epochCap; // new line per epoch, opens and raises together (1,000 USDG)
        uint64 vouchCap; // the most the root vouches in total (2,000 USDG)
        uint64 breakerLoss; // loss within breakerWindow that trips the breaker (250 USDG)
        uint32 epochLength; // (7 days)
        uint32 idlePeriod; // a seat with no loan for this long expires (30 days)
        uint32 ownerCooldown; // one new seat per owner address per this period (7 days)
        uint32 maxLoanTerm; // term cap of loans on seat lines (10 days)
        uint32 maxPriceAge; // older oracle readings are unusable for resize (1 hour)
        uint32 breakerWindow; // (30 days)
        uint16 burnBps; // share of the stake sent to the sink on a default (7500)
        uint16 coverBps; // token value / line that resize() aims for (20000 = 2x)
        uint16 minRepaid; // qualified repaid loans an agent needs before it can open (0)
    }

    /// @notice The staked token ($MIRAI), set once.
    IERC20 public token;
    uint8 public tokenDecimals;
    /// @notice Where slashed tokens go (immutable: no owner can redirect them).
    address public immutable sink;
    /// @notice Price source used by `resize()`.
    IPriceOracle public oracle;
    /// @notice Where collected sponsor fees go (0 = restaked into the vault's root).
    address public feeRecipient;

    /// @notice Token units required per USDG of line.
    uint256 public stakePerUsd;
    /// @notice Bounds `resize()` keeps `stakePerUsd` within.
    uint256 public minStakePerUsd;
    uint256 public maxStakePerUsd;
    /// @notice Last time `resize()` lowered `stakePerUsd`.
    uint64 public lastCutAt;

    SeatParams internal _sp;

    /// @notice Tokens held for all seats.
    uint256 public totalStaked;
    /// @notice Seats open now.
    uint256 public openSeats;
    /// @notice Defaults of the root processed (compared with the pool's count).
    uint256 public defaultsProcessed;

    mapping(uint256 => Seat) internal _seats;
    /// @notice Last seat opening per owner address.
    mapping(address => uint256) public lastOpenAt;
    /// @notice New line volume per epoch index.
    mapping(uint256 => uint256) public epochUsed;
    /// @notice True once a defaulted loan was processed.
    mapping(uint256 => bool) public defaultProcessed;
    /// @notice Processed defaults per agent (compared with pool.defaultsUnder(agent, root)).
    mapping(uint256 => uint256) public agentDefaultsProcessed;

    event SeatOpened(uint256 indexed agentId, address indexed owner, uint256 staked, uint256 line);
    event SeatStaked(uint256 indexed agentId, uint256 amount, uint256 staked);
    event SeatRaised(uint256 indexed agentId, uint256 added, uint256 line);
    event SeatTrimmed(uint256 indexed agentId, uint256 cut, uint256 line);
    event SeatExcessWithdrawn(uint256 indexed agentId, uint256 amount, uint256 staked);
    event SeatSlashed(uint256 indexed agentId, uint256 indexed loanId, uint256 burned, uint256 remaining);
    event SeatClosed(uint256 indexed agentId, address indexed owner, uint256 returned, uint8 reason);
    event SeatDefault(uint256 indexed loanId, uint256 indexed agentId, uint256 loss);
    event StakePerUsdSet(uint256 stakePerUsd, uint256 price);
    event SizingSet(uint256 minStakePerUsd, uint256 maxStakePerUsd, uint256 stakePerUsd);
    event TokenSet(address indexed token, uint8 decimals);
    event OracleSet(address indexed oracle);
    event FeeRecipientSet(address indexed recipient);
    event SeatParamsSet();
    event VaultFeesCollected(address indexed to, uint256 amount, bool restaked);

    error TokenNotSet();
    error TokenAlreadySet();
    error SizingNotSet();
    error SeatAlreadyOpen();
    error NoSeat();
    error NotSeatOwner();
    error AgentBlocked();
    error NotEnoughHistory();
    error Cooldown(uint256 nextAt);
    error LineOutOfRange();
    error EpochCapReached();
    error VouchCapReached();
    error InsufficientCapacity();
    error InsufficientStake(uint256 staked, uint256 required);
    error SeatSlashedAlready();
    error DefaultPending();
    error DefaultsPending();
    error NotIdle();
    error NothingToTrim();
    error LineClosed();
    error NotOurLoan();
    error PriceUnusable();
    error PriceVolatile();
    error CutTooSoon(uint256 nextAt);
    error Unchanged();
    error InvalidParams();

    /// @notice `SeatClosed` reasons.
    uint8 public constant CLOSE_OWNER = 1;
    uint8 public constant CLOSE_SOLD = 2;
    uint8 public constant CLOSE_EXPIRED = 3;
    uint8 public constant CLOSE_SETTLED = 4;

    /// @param pool_ the deployed MiraiPool
    /// @param usdg_ USDG
    /// @param registry_ the ERC-8004 identity registry
    /// @param token_ the $MIRAI token (0 if not launched yet; then `setToken` once)
    /// @param oracle_ USDG price source for the token (may be 0 until set)
    /// @param sink_ where slashed tokens go (0 = 0x...dEaD)
    /// @param owner_ the TimelockController (or a deployer that hands over to it)
    /// @param guardian_ the guardian (pause only)
    constructor(
        IMiraiPool pool_,
        IERC20 usdg_,
        IIdentityRegistry registry_,
        IERC20 token_,
        IPriceOracle oracle_,
        address sink_,
        address owner_,
        address guardian_
    ) SponsorBase(pool_, usdg_, registry_, owner_) GuardianPause(guardian_) {
        sink = sink_ == address(0) ? DEFAULT_SINK : sink_;
        if (address(token_) != address(0)) _setToken(token_);
        oracle = oracle_;
        _sp = SeatParams({
            minLine: 25e6,
            maxLine: 100e6,
            epochCap: 1_000e6,
            vouchCap: 2_000e6,
            breakerLoss: 250e6,
            epochLength: 7 days,
            idlePeriod: 30 days,
            ownerCooldown: 7 days,
            maxLoanTerm: 10 days,
            maxPriceAge: 1 hours,
            breakerWindow: 30 days,
            burnBps: 7500,
            coverBps: 20_000,
            minRepaid: 0
        });
        emit OracleSet(address(oracle_));
    }

    // ---------------------------------------------------------------------------------------------
    // Agent owners
    // ---------------------------------------------------------------------------------------------

    /// @notice Stake `stakeAmount` tokens behind your own agent and open its line of `line` USDG.
    /// @param c your pool consent naming this vault's sponsor id (premium 0 is used)
    function open(uint256 agentId, uint256 stakeAmount, uint256 line, Consent calldata c, bytes calldata sig)
        external
        nonReentrant
        whenNotPaused
    {
        _requireSponsorId();
        if (address(token) == address(0)) revert TokenNotSet();
        if (stakePerUsd == 0) revert SizingNotSet();
        _requireBreakerOk();
        _requireDefaultsProcessed();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
        if (_seats[agentId].owner != address(0)) revert SeatAlreadyOpen();
        if (pool.isBlocked(agentId)) revert AgentBlocked();
        SeatParams memory sp = _sp;
        if (pool.agentRecord(agentId).qualifiedRepaid < sp.minRepaid) revert NotEnoughHistory();
        uint256 last = lastOpenAt[msg.sender];
        if (last != 0 && block.timestamp < last + sp.ownerCooldown) revert Cooldown(last + sp.ownerCooldown);
        if (line < sp.minLine || line > sp.maxLine) revert LineOutOfRange();
        _spendRoom(line, sp);

        uint256 received = _pullStake(stakeAmount);
        uint256 required = requiredStake(line);
        if (received < required) revert InsufficientStake(received, required);

        _seats[agentId] = Seat({
            owner: msg.sender,
            openedAt: uint40(block.timestamp),
            touchedAt: uint40(block.timestamp),
            slashed: false,
            staked: received
        });
        totalStaked += received;
        openSeats += 1;
        lastOpenAt[msg.sender] = block.timestamp;

        pool.vouchWithConsent(sponsorId, agentId, line, 0, c, sig);
        emit SeatOpened(agentId, msg.sender, received, line);
    }

    /// @notice Add tokens to your seat (the seat's owner, while still owning the agent).
    function addStake(uint256 agentId, uint256 amount) external nonReentrant {
        Seat storage s = _requireActiveSeatOwner(agentId);
        if (s.slashed) revert SeatSlashedAlready();
        uint256 received = _pullStake(amount);
        s.staked += received;
        totalStaked += received;
        emit SeatStaked(agentId, received, s.staked);
    }

    /// @notice Raise your seat's line to `newLine` (at most maxLine, covered by the stake at today's size).
    function raise(uint256 agentId, uint256 newLine) external nonReentrant whenNotPaused {
        Seat storage s = _requireActiveSeatOwner(agentId);
        if (s.slashed) revert SeatSlashedAlready();
        _requireBreakerOk();
        _requireDefaultsProcessed();
        Line memory l = pool.lines(agentId);
        // a line trimmed to zero is gone from the pool; it comes back through close + open (a new consent)
        if (!_isOurLine(l)) revert LineClosed();
        uint256 cur = l.delegatedIn;
        SeatParams memory sp = _sp;
        if (newLine <= cur || newLine > sp.maxLine) revert LineOutOfRange();
        uint256 required = requiredStake(newLine);
        if (s.staked < required) revert InsufficientStake(s.staked, required);
        uint256 added = newLine - cur;
        _spendRoom(added, sp);
        s.touchedAt = uint40(block.timestamp);
        pool.vouch(sponsorId, agentId, added);
        emit SeatRaised(agentId, added, newLine);
    }

    /// @notice Take back staked tokens above what your current line needs at today's size.
    function withdrawExcess(uint256 agentId, uint256 amount) external nonReentrant {
        Seat storage s = _seats[agentId];
        if (s.owner == address(0)) revert NoSeat();
        if (s.owner != msg.sender) revert NotSeatOwner();
        if (s.slashed) revert SeatSlashedAlready();
        _requireNoPendingDefault(agentId);
        if (amount == 0) revert ZeroAmount();
        if (amount > s.staked) revert InvalidParams();
        Line memory l = pool.lines(agentId);
        uint256 line = _isOurLine(l) ? l.delegatedIn : 0;
        uint256 remaining = s.staked - amount;
        uint256 required = requiredStake(line);
        if (remaining < required) revert InsufficientStake(remaining, required);
        s.staked = remaining;
        totalStaked -= amount;
        token.safeTransfer(msg.sender, amount);
        emit SeatExcessWithdrawn(agentId, amount, remaining);
    }

    /// @notice Close a seat with no loan open: the line goes back to the root and every staked token to the seat's
    ///         owner. The seat's owner can always call; anyone can once the agent changed hands or a default settled
    ///         the seat.
    function close(uint256 agentId) external nonReentrant {
        Seat storage s = _seats[agentId];
        address seatOwner = s.owner;
        if (seatOwner == address(0)) revert NoSeat();
        _requireNoPendingDefault(agentId);
        uint8 reason;
        if (s.slashed) reason = CLOSE_SETTLED;
        else if (registry.ownerOf(agentId) != seatOwner) reason = CLOSE_SOLD;
        else if (msg.sender == seatOwner) reason = CLOSE_OWNER;
        else revert NotSeatOwner();
        if (!_closeIfClear(agentId, reason)) revert LoanOpen();
    }

    // ---------------------------------------------------------------------------------------------
    // Upkeep (anyone)
    // ---------------------------------------------------------------------------------------------

    /// @notice Trim a seat's unused line: all of it once the agent changed hands or the seat was slashed, otherwise
    ///         down to what the stake covers at today's size. Loans already drawn are never touched.
    function refresh(uint256 agentId) external nonReentrant {
        Seat storage s = _seats[agentId];
        if (s.owner == address(0)) revert NoSeat();
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l)) revert NothingToTrim();
        uint256 target;
        if (s.slashed || registry.ownerOf(agentId) != s.owner) {
            target = l.principalOut;
        } else {
            uint256 supported = supportedLine(s.staked);
            if (l.delegatedIn <= supported) revert NothingToTrim();
            target = Math.max(supported, l.principalOut);
        }
        uint256 cut = l.delegatedIn - target;
        if (cut == 0) revert NothingToTrim();
        pool.unvouch(agentId, cut);
        emit SeatTrimmed(agentId, cut, target);
    }

    /// @notice Close a seat idle for `idlePeriod` (no loan open, nothing opened, raised or repaid in that time). Every
    ///         token goes back to the seat's owner; nothing burns.
    function expire(uint256 agentId) external nonReentrant {
        Seat storage s = _seats[agentId];
        if (s.owner == address(0)) revert NoSeat();
        _requireNoPendingDefault(agentId);
        uint256 lastActive = Math.max(s.touchedAt, pool.agentRecord(agentId).lastRepaidAt);
        if (block.timestamp < lastActive + _sp.idlePeriod) revert NotIdle();
        if (!_closeIfClear(agentId, CLOSE_EXPIRED)) revert LoanOpen();
    }

    /// @notice Follow the token's price within the owner's bounds: raise `stakePerUsd` at once when the price fell,
    ///         lower it at most by half once a day when it rose (never on a volatile reading or while paused).
    /// @return newValue the new `stakePerUsd`
    function resize() external nonReentrant returns (uint256 newValue) {
        if (address(token) == address(0)) revert TokenNotSet();
        uint256 cur = stakePerUsd;
        if (cur == 0) revert SizingNotSet();
        (uint256 price, bool volatile_) = _readPrice();
        uint256 target =
            Math.mulDiv(uint256(_sp.coverBps) * (10 ** tokenDecimals), USD, BPS * price, Math.Rounding.Ceil);
        if (target < minStakePerUsd) target = minStakePerUsd;
        if (target > maxStakePerUsd) target = maxStakePerUsd;
        if (target > cur) {
            newValue = target;
        } else if (target < cur) {
            if (volatile_) revert PriceVolatile();
            if (paused()) revert ContractPaused();
            uint256 last = lastCutAt;
            if (last != 0 && block.timestamp < last + CUT_INTERVAL) revert CutTooSoon(last + CUT_INTERVAL);
            newValue = Math.max(target, Math.ceilDiv(cur, 2));
            lastCutAt = uint64(block.timestamp);
        } else {
            revert Unchanged();
        }
        stakePerUsd = newValue;
        emit StakePerUsdSet(newValue, price);
    }

    /// @notice Add USDG to the vault's stake (enrolling the root on first use).
    function fund(uint256 assets) external nonReentrant {
        usdg.safeTransferFrom(msg.sender, address(this), assets);
        _stake(assets);
    }

    /// @notice Claim the vault's sponsor fees and send them to `feeRecipient`, or restake them when none is set.
    function collect() external nonReentrant returns (uint256 amount) {
        amount = _pullSponsorFees();
        if (amount == 0) revert ZeroAmount();
        address to = feeRecipient;
        if (to == address(0)) {
            _stake(amount);
        } else {
            usdg.safeTransfer(to, amount);
        }
        emit VaultFeesCollected(to, amount, to == address(0));
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsorHook
    /// @dev Called by the pool with at most 800k gas; failure is tolerated and `processDefault` repeats it.
    function onDefault(uint256 loanId, uint256, uint256) external nonReentrant {
        if (msg.sender != address(pool)) revert NotPool();
        _processDefault(loanId);
    }

    /// @notice Process a defaulted seat loan whose hook did not run. Anyone can call.
    function processDefault(uint256 loanId) external nonReentrant {
        _processDefault(loanId);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (timelock)
    // ---------------------------------------------------------------------------------------------

    /// @notice Set the staked token, once (for a token launched after deployment).
    function setToken(IERC20 token_) external onlyOwner {
        if (address(token) != address(0)) revert TokenAlreadySet();
        if (address(token_) == address(0)) revert ZeroAddress();
        _setToken(token_);
    }

    function setOracle(IPriceOracle oracle_) external onlyOwner {
        oracle = oracle_;
        emit OracleSet(address(oracle_));
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    /// @notice Set the sizing bounds and the current size directly (min <= current <= max, all non-zero).
    function setSizing(uint256 min_, uint256 max_, uint256 current) external onlyOwner {
        if (min_ == 0 || min_ > current || current > max_ || max_ > type(uint128).max) revert InvalidParams();
        minStakePerUsd = min_;
        maxStakePerUsd = max_;
        stakePerUsd = current;
        emit SizingSet(min_, max_, current);
    }

    function setSeatParams(SeatParams calldata sp) external onlyOwner {
        if (
            sp.minLine < 1e6 || sp.minLine > sp.maxLine || sp.maxLine > 500e6 || sp.breakerLoss == 0
                || sp.epochLength < 1 days || sp.epochLength > 30 days || sp.idlePeriod < 7 days
                || sp.idlePeriod > 180 days || sp.ownerCooldown > 30 days || sp.maxLoanTerm < 1 days
                || sp.maxLoanTerm > 30 days || sp.maxPriceAge < 5 minutes || sp.maxPriceAge > 1 days
                || sp.breakerWindow < 1 days || sp.breakerWindow > 90 days || sp.burnBps < 5000 || sp.burnBps > BPS
                || sp.coverBps < BPS || sp.coverBps > 50_000
        ) revert InvalidParams();
        _sp = sp;
        if (hasSponsorId) pool.setSponsorMaxTerm(sponsorId, sp.maxLoanTerm);
        emit SeatParamsSet();
    }

    /// @notice Clear a tripped breaker.
    function clearBreaker() external onlyOwner {
        _clearBreaker();
    }

    /// @notice Ownership cannot be renounced (see GuardianPause).
    function renounceOwnership() public view override(Ownable, GuardianPause) onlyOwner {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function seats(uint256 agentId) external view returns (Seat memory) {
        return _seats[agentId];
    }

    function seatParams() external view returns (SeatParams memory) {
        return _sp;
    }

    /// @notice Token units a line of `line` USDG needs at today's size (rounded up).
    function requiredStake(uint256 line) public view returns (uint256) {
        return Math.mulDiv(line, stakePerUsd, USD, Math.Rounding.Ceil);
    }

    /// @notice The line `staked` tokens cover at today's size (rounded down).
    function supportedLine(uint256 staked) public view returns (uint256) {
        uint256 s = stakePerUsd;
        if (s == 0) return 0;
        return Math.mulDiv(staked, USD, s);
    }

    /// @notice Room left this epoch and under the vouch cap.
    function room() external view returns (uint256 epoch, uint256 epochLeft, uint256 vouchLeft) {
        SeatParams memory sp = _sp;
        epoch = block.timestamp / sp.epochLength;
        uint256 used = epochUsed[epoch];
        epochLeft = used >= sp.epochCap ? 0 : sp.epochCap - used;
        uint256 out = hasSponsorId ? pool.sponsorInfo(sponsorId).delegatedOut : 0;
        vouchLeft = out >= sp.vouchCap ? 0 : sp.vouchCap - out;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _afterSponsorIdSet(uint256 id) internal override {
        pool.setSponsorHook(id, address(this));
        pool.setSponsorMaxTerm(id, _sp.maxLoanTerm);
    }

    function _setToken(IERC20 token_) internal {
        uint8 d = IERC20Metadata(address(token_)).decimals();
        if (d > 24) revert InvalidParams();
        token = token_;
        tokenDecimals = d;
        emit TokenSet(address(token_), d);
    }

    /// @dev The seat's owner, still owning the agent, on an open seat.
    function _requireActiveSeatOwner(uint256 agentId) internal view returns (Seat storage s) {
        s = _seats[agentId];
        if (s.owner == address(0)) revert NoSeat();
        if (s.owner != msg.sender) revert NotSeatOwner();
        if (registry.ownerOf(agentId) != msg.sender) revert NotAgentOwner();
    }

    /// @dev Charge new line to the epoch, check the vouch cap and the root's free backing.
    function _spendRoom(uint256 amount, SeatParams memory sp) internal {
        uint256 epoch = block.timestamp / sp.epochLength;
        if (epochUsed[epoch] + amount > sp.epochCap) revert EpochCapReached();
        if (pool.sponsorInfo(sponsorId).delegatedOut + amount > sp.vouchCap) revert VouchCapReached();
        if (amount > pool.free(sponsorId)) revert InsufficientCapacity();
        epochUsed[epoch] += amount;
    }

    function _pullStake(uint256 amount) internal returns (uint256 received) {
        if (amount == 0) revert ZeroAmount();
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        received = token.balanceOf(address(this)) - before;
    }

    function _readPrice() internal view returns (uint256 price, bool volatile_) {
        if (address(oracle) == address(0)) revert PriceUnusable();
        uint256 updatedAt;
        try oracle.getPrice(address(token)) returns (uint256 p, uint256 u, bool v) {
            (price, updatedAt, volatile_) = (p, u, v);
        } catch {
            revert PriceUnusable();
        }
        if (price == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > _sp.maxPriceAge) {
            revert PriceUnusable();
        }
    }

    function _requireDefaultsProcessed() internal view {
        if (pool.sponsorInfo(sponsorId).childrenDefaulted != defaultsProcessed) revert DefaultsPending();
    }

    /// @dev No seat may be closed or drawn down past a default of its agent the vault has not processed (a failed hook
    ///      would otherwise let the owner leave with the whole stake).
    function _requireNoPendingDefault(uint256 agentId) internal view {
        if (hasSponsorId && pool.defaultsUnder(agentId, sponsorId) != agentDefaultsProcessed[agentId]) {
            revert DefaultPending();
        }
    }

    function _processDefault(uint256 loanId) internal {
        if (defaultProcessed[loanId]) return;
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Defaulted) revert NotOurLoan();
        defaultProcessed[loanId] = true;
        defaultsProcessed += 1;
        uint256 agentId = ln.agentId;
        agentDefaultsProcessed[agentId] += 1;
        uint256 loss = uint256(ln.principal) + ln.fee;
        _recordLoss(loss, _sp.breakerWindow, _sp.breakerLoss);
        emit SeatDefault(loanId, agentId, loss);

        Seat storage s = _seats[agentId];
        if (s.owner == address(0)) return;
        if (!s.slashed) {
            uint256 burned = s.staked * _sp.burnBps / BPS;
            s.slashed = true;
            s.staked -= burned;
            totalStaked -= burned;
            if (burned != 0) token.safeTransfer(sink, burned);
            emit SeatSlashed(agentId, loanId, burned, s.staked);
        }
        // settle at once when no other loan of the seat is open; otherwise `close` does it later
        _closeIfClear(agentId, CLOSE_SETTLED);
    }

    /// @dev If no loan is open on the seat's line: give the line back, return every staked token to the seat's owner
    ///      and delete the seat. Returns false (changing nothing) while a loan is open.
    function _closeIfClear(uint256 agentId, uint8 reason) internal returns (bool) {
        Line memory l = pool.lines(agentId);
        if (_isOurLine(l)) {
            if (l.principalOut != 0) return false;
            if (l.delegatedIn != 0) pool.unvouch(agentId, l.delegatedIn);
        }
        Seat memory s = _seats[agentId];
        delete _seats[agentId];
        totalStaked -= s.staked;
        openSeats -= 1;
        if (s.staked != 0) token.safeTransfer(s.owner, s.staked);
        emit SeatClosed(agentId, s.owner, s.staked, reason);
        return true;
    }
}
