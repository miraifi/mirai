// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Loan, LoanStatus, AgentRecord} from "../../MiraiTypes.sol";
import {IMiraiAgentPool, IMiraiAgentRegistry} from "./interfaces/IMiraiAgentPool.sol";
import {AgentPausable} from "./AgentPausable.sol";

/// @title AgentLease
/// @notice Rent an ERC-8004 agent out by the day, 1 to 90 days, for USDG, while its identity stays in escrow here.
///
///         Listing moves the agent NFT into this contract (an escrow, not a sale: `AgentEscrowed` is logged in the
///         same transaction as the registry's Transfer, and `escrowedOwnerOf` keeps naming the owner). The agent must
///         have no open MIRAI loan, must not be blocked or defaulted, and must not be a sponsor identity. The
///         registry clears the agent's declared wallet when the NFT moves, so while it is here nobody can borrow on
///         its line except through this contract.
///
///         A renter pays the whole rent up front and, while the lease runs, is the agent's user (`userOf`, EIP-4907's
///         meaning): the address that runs its work. The renter never becomes the registry's declared wallet or a
///         pool operator, because either would let it draw the whole line. If the owner allows it (`borrowCap`), the
///         renter may borrow on the agent's line through `leaseBorrow`, but only against a USDG deposit it posts at
///         `rent`: the dues of its open loans never exceed the deposit, and no loan may outlive the lease. Anyone can
///         repay such a loan from the deposit in its last hours (`settleLoan`), and ending a lease repays every one of
///         them, so the agent's MIRAI loans are always closed when a lease ends and its record is never left with a
///         renter's debt.
///
///         Rent is paid day by day: once a day has ended it belongs to the owner (`claimRent`, anyone may call). End
///         rules (`endLease`):
///         - at or after its date, anyone ends it; the owner gets every day;
///         - the renter may end early; the owner gets the days ended plus the day under way;
///         - the owner may end early; the owner gets the days ended only, the day under way goes back to the
///           renter, and the agent leaves escrow (listing closed, NFT returned) so it cannot be re-rented in between;
///         - if the agent defaulted, anyone ends it as if the owner had, without returning the NFT.
///         Every unpaid day and the unused deposit go back to the renter. A payment USDG refuses (a frozen address)
///         never blocks an end: it waits in `owed` until `withdraw`.
///
///         The guardian can halt `list`, `updateListing`, `rent` and `leaseBorrow` for at most 14 days at a time;
///         `claimRent`, `settleLoan`, `endLease`, `delist` and `withdraw` are never halted. No admin, no fee, no
///         upgrade.
contract AgentLease is AgentPausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint256 public constant MAX_DAYS = 90;
    /// @notice An open listing (no named renter) costs at least this at its shortest term (1 USDG).
    uint256 public constant MIN_OPEN_RENT = 1e6;
    uint256 public constant MAX_DAY_PRICE = 100_000e6;
    uint256 public constant MAX_BORROW_CAP = 100_000e6;
    /// @notice A listing stands at most this long.
    uint256 public constant MAX_LISTING = 60 days;
    /// @notice Open renter loans a lease can track at once.
    uint256 public constant MAX_LEASE_LOANS = 16;
    /// @notice A renter loan may be repaid from the deposit from this long before its due time.
    uint256 public constant REPAY_WINDOW = 6 hours;

    /// @notice What the owner offers.
    struct Terms {
        uint96 dayPrice; // USDG per day
        uint8 minDays; // 1..maxDays
        uint8 maxDays; // ..90
        uint64 expiry; // no new lease from this time
        address renter; // zero: anyone
        uint96 borrowCap; // deposit a renter posts and the most its open loans may owe; 0: no borrowing
    }

    struct Listing {
        address owner; // the agent's owner, who escrowed it; zero: not listed
        uint64 expiry;
        uint8 minDays;
        uint8 maxDays;
        address renter;
        uint96 dayPrice;
        uint96 borrowCap;
    }

    struct Lease {
        address renter; // zero: no lease
        uint64 start;
        uint16 days_;
        uint16 paidDays; // days whose rent went to the owner
        uint96 dayPrice;
        uint96 deposit; // USDG of the renter's deposit still held
        uint96 openDue; // what the renter's open loans owe in all (<= deposit)
        uint96 borrowCap; // 0: no borrowing in this lease
    }

    enum EndKind {
        Expired,
        ByRenter,
        ByOwner,
        Broken
    }

    enum LoanOutcome {
        RepaidFromDeposit,
        ClosedElsewhere,
        DefaultedPaidToSponsor
    }

    IMiraiAgentPool public immutable pool;
    IERC20 public immutable usdg;
    IMiraiAgentRegistry public immutable registry;

    mapping(uint256 => Listing) internal _listings;
    mapping(uint256 => Lease) internal _leases;
    mapping(uint256 => uint256[]) internal _leaseLoans;
    /// @notice USDG a payment could not deliver, waiting for `withdraw`.
    mapping(address => uint256) public owed;
    /// @notice Sum of `owed`.
    uint256 public totalOwed;

    event AgentEscrowed(uint256 indexed agentId, address indexed owner);
    event AgentReturned(uint256 indexed agentId, address indexed owner);
    event Listed(
        uint256 indexed agentId,
        address indexed owner,
        address indexed renter,
        uint256 dayPrice,
        uint256 minDays,
        uint256 maxDays,
        uint256 expiry,
        uint256 borrowCap
    );
    event Delisted(uint256 indexed agentId, address indexed owner);
    event LeaseStarted(
        uint256 indexed agentId,
        address indexed owner,
        address indexed renter,
        uint256 start,
        uint256 end,
        uint256 dayPrice,
        uint256 days_,
        uint256 rent,
        uint256 deposit
    );
    event RentPaid(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 paidDays);
    event LeaseBorrowed(
        uint256 indexed agentId,
        uint256 indexed loanId,
        address indexed renter,
        address to,
        uint256 principal,
        uint256 due
    );
    event LeaseLoanSettled(uint256 indexed agentId, uint256 indexed loanId, LoanOutcome outcome, uint256 fromDeposit);
    event LeaseEnded(
        uint256 indexed agentId,
        address indexed owner,
        address indexed renter,
        address by,
        EndKind kind,
        uint256 toOwner,
        uint256 toRenter
    );
    event PaymentHeld(address indexed to, uint256 amount);
    event OwedWithdrawn(address indexed to, uint256 amount);

    error ZeroAddress();
    error NotAgentOwner(uint256 agentId, address caller);
    error BadTerms();
    error LoansOpen(uint256 agentId, uint256 openLoans);
    error AgentDefaulted(uint256 agentId);
    error AgentBlocked(uint256 agentId);
    error IsSponsor(uint256 agentId);
    error EscrowFailed(uint256 agentId);
    error WalletNotCleared(uint256 agentId, address wallet);
    error NotListed(uint256 agentId);
    error NotListingOwner(uint256 agentId, address caller);
    error ListingExpired(uint256 agentId);
    error Leased(uint256 agentId);
    error NoLease(uint256 agentId);
    error NotForYou(address caller);
    error SelfRent();
    error RenterDefaulted(address renter);
    error OwnerDefaulted(address owner);
    error BadDays(uint256 days_);
    error OverMaxTotal(uint256 total, uint256 maxTotal);
    error NotRenter(address caller);
    error LeaseOver(uint256 agentId);
    error BorrowingOff(uint256 agentId);
    error BadRecipient(address to);
    error LoanOutlivesLease(uint256 dueAt, uint256 end);
    error TooManyLoans(uint256 agentId);
    error OverDeposit(uint256 openDue, uint256 deposit);
    error NotLeaseLoan(uint256 agentId, uint256 loanId);
    error TooEarly(uint256 loanId, uint256 opens);
    error CannotEnd(address caller);
    error NothingOwed(address account);

    /// @param pool_ the MiraiPool (USDG and the registry are read from it)
    /// @param guardian_ the only address that can halt new listings, rents and renter loans
    constructor(IMiraiAgentPool pool_, address guardian_) AgentPausable(guardian_) {
        if (address(pool_) == address(0)) revert ZeroAddress();
        address asset_ = pool_.asset();
        address registry_ = pool_.registry();
        if (asset_ == address(0) || registry_ == address(0)) revert ZeroAddress();
        pool = pool_;
        usdg = IERC20(asset_);
        registry = IMiraiAgentRegistry(registry_);
    }

    // ---------------------------------------------------------------------------------------------
    // Owner: list, update, delist
    // ---------------------------------------------------------------------------------------------

    /// @notice Escrow your agent here and offer it for rent. Approve this contract for the NFT first.
    function list(uint256 agentId, Terms calldata t) external nonReentrant whenNotHalted {
        address o = registry.ownerOf(agentId);
        if (o != msg.sender) revert NotAgentOwner(agentId, msg.sender);
        _validate(o, t);
        AgentRecord memory r = pool.agentRecord(agentId);
        if (r.openLoans != 0) revert LoansOpen(agentId, r.openLoans);
        if (r.defaulted) revert AgentDefaulted(agentId);
        if (pool.isBlocked(agentId)) revert AgentBlocked(agentId);
        if (pool.sponsorInfo(agentId).enrolled) revert IsSponsor(agentId);

        _setListing(agentId, o, t);
        registry.transferFrom(o, address(this), agentId);
        if (registry.ownerOf(agentId) != address(this)) revert EscrowFailed(agentId);
        address w = registry.getAgentWallet(agentId);
        if (w != address(0) && w != address(this)) revert WalletNotCleared(agentId, w);
        emit AgentEscrowed(agentId, o);
    }

    /// @notice Change the offer of an escrowed agent while no lease runs.
    function updateListing(uint256 agentId, Terms calldata t) external nonReentrant whenNotHalted {
        Listing memory l = _listings[agentId];
        if (l.owner != msg.sender || l.owner == address(0)) revert NotListingOwner(agentId, msg.sender);
        if (_leases[agentId].renter != address(0)) revert Leased(agentId);
        _validate(l.owner, t);
        _setListing(agentId, l.owner, t);
    }

    /// @notice Close the listing and take the agent back, while no lease runs. Never halted.
    function delist(uint256 agentId) external nonReentrant {
        Listing memory l = _listings[agentId];
        if (l.owner != msg.sender || l.owner == address(0)) revert NotListingOwner(agentId, msg.sender);
        if (_leases[agentId].renter != address(0)) revert Leased(agentId);
        _return(agentId, l.owner);
    }

    // ---------------------------------------------------------------------------------------------
    // Renter: rent, borrow
    // ---------------------------------------------------------------------------------------------

    /// @notice Rent a listed agent for `days_` days. Pulls the rent (dayPrice x days) plus the listing's borrow
    ///         deposit; reverts if that exceeds `maxTotal`. Approve this contract first.
    function rent(uint256 agentId, uint256 days_, uint256 maxTotal) external nonReentrant whenNotHalted {
        Listing memory l = _listings[agentId];
        if (l.owner == address(0)) revert NotListed(agentId);
        if (block.timestamp >= l.expiry) revert ListingExpired(agentId);
        if (_leases[agentId].renter != address(0)) revert Leased(agentId);
        if (l.renter != address(0) && l.renter != msg.sender) revert NotForYou(msg.sender);
        if (msg.sender == l.owner) revert SelfRent();
        if (pool.ownerDefaults(msg.sender) != 0) revert RenterDefaulted(msg.sender);
        AgentRecord memory r = pool.agentRecord(agentId);
        if (r.defaulted) revert AgentDefaulted(agentId);
        if (r.openLoans != 0) revert LoansOpen(agentId, r.openLoans);
        if (days_ < l.minDays || days_ > l.maxDays) revert BadDays(days_);

        uint256 rentTotal = uint256(l.dayPrice) * days_;
        uint256 total = rentTotal + l.borrowCap;
        if (total > maxTotal) revert OverMaxTotal(total, maxTotal);
        _leases[agentId] = Lease({
            renter: msg.sender,
            start: uint64(block.timestamp),
            days_: days_.toUint16(),
            paidDays: 0,
            dayPrice: l.dayPrice,
            deposit: l.borrowCap,
            openDue: 0,
            borrowCap: l.borrowCap
        });
        if (total != 0) usdg.safeTransferFrom(msg.sender, address(this), total);
        emit LeaseStarted(
            agentId,
            l.owner,
            msg.sender,
            block.timestamp,
            block.timestamp + days_ * 1 days,
            l.dayPrice,
            days_,
            rentTotal,
            l.borrowCap
        );
    }

    /// @notice Borrow on the rented agent's MIRAI line, against the deposit. The principal goes to `to`; the loan must
    ///         be due by the lease's end, and the dues of the renter's open loans may not exceed the deposit. The
    ///         loan is the agent's (its borrower-owner is this contract); `LeaseBorrowed` names the renter.
    function leaseBorrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee)
        external
        nonReentrant
        whenNotHalted
        returns (uint256 loanId)
    {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0) || msg.sender != s.renter) revert NotRenter(msg.sender);
        uint256 end = _end(s);
        if (block.timestamp >= end) revert LeaseOver(agentId);
        if (s.borrowCap == 0) revert BorrowingOff(agentId);
        if (to == address(0) || to == address(this)) revert BadRecipient(to);
        if (block.timestamp + term > end) revert LoanOutlivesLease(block.timestamp + term, end);
        // the escrow must not let a party the pool has blocked borrow through it
        if (pool.ownerDefaults(msg.sender) != 0) revert RenterDefaulted(msg.sender);
        address owner_ = _listings[agentId].owner;
        if (pool.ownerDefaults(owner_) != 0) revert OwnerDefaulted(owner_);
        uint256[] storage ids = _leaseLoans[agentId];
        if (ids.length >= MAX_LEASE_LOANS) _prune(agentId, s);
        if (ids.length >= MAX_LEASE_LOANS) revert TooManyLoans(agentId);

        loanId = pool.borrow(agentId, amount, term, to, maxFee);
        Loan memory ln = pool.loans(loanId);
        uint256 due = _due(ln);
        uint256 openDue = uint256(s.openDue) + due;
        if (openDue > s.deposit) revert OverDeposit(openDue, s.deposit);
        s.openDue = openDue.toUint96();
        ids.push(loanId);
        emit LeaseBorrowed(agentId, loanId, msg.sender, to, ln.principal, due);
    }

    // ---------------------------------------------------------------------------------------------
    // Anyone: claim, settle, end, withdraw
    // ---------------------------------------------------------------------------------------------

    /// @notice Pay the owner the rent of every day of the lease that has ended. Anyone may call.
    function claimRent(uint256 agentId) external nonReentrant returns (uint256 amount) {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0)) revert NoLease(agentId);
        uint256 ended = _daysEnded(s);
        amount = (ended - s.paidDays) * uint256(s.dayPrice);
        if (ended == s.paidDays) return 0;
        s.paidDays = ended.toUint16();
        address owner_ = _listings[agentId].owner;
        _pay(owner_, amount);
        emit RentPaid(agentId, owner_, amount, ended);
    }

    /// @notice Close one renter loan: repay it from the deposit (from REPAY_WINDOW before its due time, or once the
    ///         lease's date has passed), or account for it when it was repaid elsewhere or defaulted. Anyone may call.
    function settleLoan(uint256 agentId, uint256 loanId) external nonReentrant {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0)) revert NoLease(agentId);
        uint256[] storage ids = _leaseLoans[agentId];
        uint256 n = ids.length;
        uint256 i;
        while (i < n && ids[i] != loanId) ++i;
        if (i == n) revert NotLeaseLoan(agentId, loanId);
        Loan memory ln = pool.loans(loanId);
        if (ln.status == LoanStatus.Open && block.timestamp < _end(s)) {
            uint256 opens = uint256(ln.dueAt) - REPAY_WINDOW;
            if (block.timestamp < opens) revert TooEarly(loanId, opens);
        }
        _settle(agentId, s, i, ln);
    }

    /// @notice End a lease (see the contract's end rules). Repays every open renter loan from the deposit first; the
    ///         agent must then have no open MIRAI loan.
    function endLease(uint256 agentId) external nonReentrant {
        Lease storage s = _leases[agentId];
        address renter = s.renter;
        if (renter == address(0)) revert NoLease(agentId);
        address owner_ = _listings[agentId].owner;
        EndKind kind;
        if (block.timestamp >= _end(s)) {
            kind = EndKind.Expired;
        } else if (pool.agentRecord(agentId).defaulted) {
            kind = EndKind.Broken;
        } else if (msg.sender == renter) {
            kind = EndKind.ByRenter;
        } else if (msg.sender == owner_) {
            kind = EndKind.ByOwner;
        } else {
            revert CannotEnd(msg.sender);
        }

        uint256[] storage ids = _leaseLoans[agentId];
        while (ids.length != 0) {
            uint256 last = ids.length - 1;
            _settle(agentId, s, last, pool.loans(ids[last]));
        }
        uint256 openLoans = pool.agentRecord(agentId).openLoans;
        if (openLoans != 0) revert LoansOpen(agentId, openLoans);

        uint256 days_ = s.days_;
        uint256 ownerDays;
        if (kind == EndKind.Expired) {
            ownerDays = days_;
        } else if (kind == EndKind.ByRenter) {
            ownerDays = _daysEnded(s) + 1; // the day under way too
            if (ownerDays > days_) ownerDays = days_;
        } else {
            ownerDays = _daysEnded(s);
        }
        uint256 price = s.dayPrice;
        uint256 toOwner = (ownerDays - s.paidDays) * price;
        uint256 toRenter = (days_ - ownerDays) * price + s.deposit;
        delete _leases[agentId];
        delete _leaseLoans[agentId];

        _pay(owner_, toOwner);
        _pay(renter, toRenter);
        emit LeaseEnded(agentId, owner_, renter, msg.sender, kind, toOwner, toRenter);
        if (kind == EndKind.ByOwner) _return(agentId, owner_);
    }

    /// @notice Send `account` what a failed payment left owed to it. Anyone may call; pays that account only.
    function withdraw(address account) external nonReentrant returns (uint256 amount) {
        amount = owed[account];
        if (amount == 0) revert NothingOwed(account);
        owed[account] = 0;
        totalOwed -= amount;
        usdg.safeTransfer(account, amount);
        emit OwedWithdrawn(account, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice The renter while a lease runs and has not reached its date, else zero (EIP-4907's userOf meaning).
    function userOf(uint256 agentId) external view returns (address) {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0) || block.timestamp >= _end(s)) return address(0);
        return s.renter;
    }

    /// @notice When the running lease reaches its date (0 with no lease).
    function userExpires(uint256 agentId) external view returns (uint256) {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0)) return 0;
        return _end(s);
    }

    /// @notice The owner who escrowed the agent here (zero when it is not escrowed). Use this, not the registry's
    ///         ownerOf, to know who owns an escrowed agent.
    function escrowedOwnerOf(uint256 agentId) external view returns (address) {
        return _listings[agentId].owner;
    }

    function listingOf(uint256 agentId) external view returns (Listing memory) {
        return _listings[agentId];
    }

    function leaseOf(uint256 agentId) external view returns (Lease memory) {
        return _leases[agentId];
    }

    /// @notice The renter loans the running lease tracks.
    function leaseLoansOf(uint256 agentId) external view returns (uint256[] memory) {
        return _leaseLoans[agentId];
    }

    /// @notice What renting `days_` days costs now: the rent and the deposit.
    function quote(uint256 agentId, uint256 days_) external view returns (uint256 rentTotal, uint256 deposit) {
        Listing memory l = _listings[agentId];
        return (uint256(l.dayPrice) * days_, l.borrowCap);
    }

    /// @notice Rent a `claimRent` would pay the owner now.
    function claimable(uint256 agentId) external view returns (uint256) {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0)) return 0;
        return (_daysEnded(s) - s.paidDays) * uint256(s.dayPrice);
    }

    /// @notice What goes back to the renter now (unpaid days plus the deposit left after the open loans' dues),
    ///         if the renter ends the lease, and if the owner does.
    function refundsOf(uint256 agentId) external view returns (uint256 byRenter, uint256 byOwner) {
        Lease storage s = _leases[agentId];
        if (s.renter == address(0)) return (0, 0);
        uint256 days_ = s.days_;
        uint256 ended = _daysEnded(s);
        uint256 left = uint256(s.deposit) - s.openDue;
        if (block.timestamp >= _end(s)) return (left, left);
        uint256 renterDays = ended + 1 > days_ ? days_ : ended + 1;
        byRenter = (days_ - renterDays) * uint256(s.dayPrice) + left;
        byOwner = (days_ - ended) * uint256(s.dayPrice) + left;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _validate(address owner_, Terms calldata t) internal view {
        if (
            t.minDays == 0 || t.minDays > t.maxDays || t.maxDays > MAX_DAYS || t.expiry <= block.timestamp
                || t.expiry > block.timestamp + MAX_LISTING || t.dayPrice > MAX_DAY_PRICE
                || t.borrowCap > MAX_BORROW_CAP || t.renter == owner_ || t.renter == address(this)
        ) revert BadTerms();
        if (t.renter == address(0) && uint256(t.dayPrice) * t.minDays < MIN_OPEN_RENT) revert BadTerms();
    }

    function _setListing(uint256 agentId, address owner_, Terms calldata t) internal {
        _listings[agentId] = Listing({
            owner: owner_,
            expiry: t.expiry,
            minDays: t.minDays,
            maxDays: t.maxDays,
            renter: t.renter,
            dayPrice: t.dayPrice,
            borrowCap: t.borrowCap
        });
        emit Listed(agentId, owner_, t.renter, t.dayPrice, t.minDays, t.maxDays, t.expiry, t.borrowCap);
    }

    /// @dev Close the listing and send the NFT back to the owner who escrowed it.
    function _return(uint256 agentId, address owner_) internal {
        delete _listings[agentId];
        emit Delisted(agentId, owner_);
        registry.transferFrom(address(this), owner_, agentId);
        emit AgentReturned(agentId, owner_);
    }

    /// @dev Close the tracked renter loan at index `i`: repay an open one from the deposit, account for one closed
    ///      elsewhere, or (defaulted) send its share of the deposit to the sponsor who bore the loss.
    function _settle(uint256 agentId, Lease storage s, uint256 i, Loan memory ln) internal {
        uint256[] storage ids = _leaseLoans[agentId];
        uint256 loanId = ids[i];
        ids[i] = ids[ids.length - 1];
        ids.pop();

        uint256 due = _due(ln);
        s.openDue -= due.toUint96();
        LoanOutcome outcome;
        uint256 fromDeposit;
        if (ln.status == LoanStatus.Open) {
            s.deposit -= due.toUint96();
            fromDeposit = due;
            outcome = LoanOutcome.RepaidFromDeposit;
            usdg.forceApprove(address(pool), due);
            pool.repay(loanId, agentId, due);
        } else if (ln.status == LoanStatus.Defaulted) {
            s.deposit -= due.toUint96();
            fromDeposit = due;
            outcome = LoanOutcome.DefaultedPaidToSponsor;
            _compensate(ln.sponsorId, due);
        } else {
            outcome = LoanOutcome.ClosedElsewhere;
        }
        emit LeaseLoanSettled(agentId, loanId, outcome, fromDeposit);
    }

    /// @dev Drop renter loans that were closed elsewhere (repaid or defaulted), so the list has room.
    function _prune(uint256 agentId, Lease storage s) internal {
        uint256[] storage ids = _leaseLoans[agentId];
        uint256 i = ids.length;
        while (i != 0) {
            --i;
            Loan memory ln = pool.loans(ids[i]);
            if (ln.status != LoanStatus.Open) _settle(agentId, s, i, ln);
        }
    }

    /// @dev A defaulted renter loan's due goes to the sponsor identity's owner, who bore the loss; to the pool
    ///      reserve when the registry cannot name one.
    function _compensate(uint256 sponsorId, uint256 amount) internal {
        try registry.ownerOf(sponsorId) returns (address sponsorOwner) {
            if (sponsorOwner != address(0)) {
                _pay(sponsorOwner, amount);
                return;
            }
        } catch {}
        usdg.forceApprove(address(pool), amount);
        pool.fundReserve(amount);
    }

    /// @dev Send USDG, or keep it owed when the token refuses (a frozen address), so no end or claim is blocked.
    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory ret) = address(usdg).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (ok && (ret.length == 0 ? address(usdg).code.length != 0 : (ret.length >= 32 && abi.decode(ret, (bool)))))
        {
            return;
        }
        owed[to] += amount;
        totalOwed += amount;
        emit PaymentHeld(to, amount);
    }

    function _end(Lease storage s) internal view returns (uint256) {
        return uint256(s.start) + uint256(s.days_) * 1 days;
    }

    /// @dev Whole days of the lease that have ended (at most its length).
    function _daysEnded(Lease storage s) internal view returns (uint256 ended) {
        ended = (block.timestamp - s.start) / 1 days;
        if (ended > s.days_) ended = s.days_;
    }

    function _due(Loan memory ln) internal pure returns (uint256) {
        return uint256(ln.principal) + ln.fee + ln.premium;
    }
}
