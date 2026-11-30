// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ERC165Checker} from "@openzeppelin/contracts/utils/introspection/ERC165Checker.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IAgentCreditLine} from "./interfaces/IAgentCreditLine.sol";
import {IBackedCreditLine, ICreditBacker} from "./interfaces/IBackedCreditLine.sol";
import {IRepayFirstCreditor} from "./interfaces/IRepayFirst.sol";
import {IAgentDefaultRegistry} from "./interfaces/IAgentDefaultRegistry.sol";
import {IIdentity8004, ITransferNonce} from "./interfaces/IERC8004.sol";
import {LabCalls} from "./LabCalls.sol";

/// @title MIRAI Lab credit line
/// @notice One lender's line to ERC-8004 agents, made for one person through the lab factory: that person (the
///         admin) funds it, sets each agent's limit, and takes the money back. It implements:
///         - ERC-8460 Agent Credit Lines: quote, borrow, repay in full, mark a default after the grace period;
///         - ERC-8467 Agent Credit Backers: a backer stands behind an agent's line with the owner's signed consent,
///           is asked before each draw, charged the principal at a default, and paid back from recoveries;
///         - ERC-8464's creditor side, so an agent's repay-first payee can repay a loan from revenue;
///         - ERC-8461 reporting: each default is recorded in the lab's default registry, and the admin records a cure.
///         Lab rules on top of the drafts: one open loan per agent at a time, and a default closes the unbacked limit.
contract LabCreditLine is IBackedCreditLine, IRepayFirstCreditor, IERC165, EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Loan {
        uint256 agentId;
        address owner;
        uint256 principal;
        uint256 fee;
        uint64 issuedAt;
        uint64 dueAt;
        uint64 defaultableAt;
        LoanStatus status;
        address backer;
    }

    struct Backing {
        address backer;
        uint256 line;
        uint256 outstanding;
    }

    struct Loss {
        uint256 paid;
        uint256 unpaid;
        uint256 recovered;
        uint256 returned;
    }

    struct Delegate {
        address namedBy;
        uint256 nonce;
        bool hasNonce;
    }

    bytes32 public constant CONSENT_TYPEHASH =
        keccak256("BackerConsent(address lender,uint256 agentId,address backer,uint256 line,uint256 nonce,uint256 deadline)");
    uint256 public constant ASSET_CALL_GAS = 100_000;
    uint256 public constant HOOK_GAS = 150_000;
    uint32 public constant MIN_TERM = 60;
    uint16 public constant MAX_FEE_BPS = 1_000;

    bool private _initialized;
    address public admin;
    address private _registry;
    address private _asset;
    address public defaultRegistry;
    uint16 public feeBpsPer30Days;
    uint32 public graceSeconds;
    uint32 public maxTerm;

    uint256 public lastLoanId;
    mapping(uint256 => Loan) private _loans;
    mapping(uint256 => uint256) public openLoanOf;
    mapping(uint256 => uint256) public creditLimit;
    mapping(uint256 => mapping(address => Delegate)) private _delegates;
    mapping(uint256 => Backing) private _backing;
    mapping(uint256 => uint256) public consentNonce;
    mapping(uint256 => Loss) private _loss;
    mapping(address => uint256) public dueToBacker;
    uint256 public reservedForBackers;
    mapping(uint256 => uint256) public unsettledDefaults;
    mapping(uint256 => uint256) public defaultRecordOf;
    mapping(uint256 => bool) private _settled;

    event LineInitialized(address indexed admin, address registry, address asset, uint16 feeBpsPer30Days, uint32 graceSeconds, uint32 maxTerm);
    event CreditLimitSet(uint256 indexed agentId, uint256 amount);
    event DelegateSet(uint256 indexed agentId, address indexed account, address indexed namedBy, bool allowed);
    event Withdrawn(address indexed to, uint256 amount);
    event DefaultReported(uint256 indexed loanId, uint256 indexed recordId);

    error LabAlreadyInitialized();
    error LabNotAdmin();
    error LabBadParams();
    error LabNotController(uint256 agentId, address caller);
    error LabZeroAmount();
    error LabZeroAddress();
    error LabTermOutOfBounds(uint64 term, uint32 min, uint32 max);
    error LabLoanAlreadyOpen(uint256 loanId);
    error LabAboveAvailableCredit(uint256 amount, uint256 available);
    error LabFeeAboveMax(uint256 fee, uint256 maxFee);
    error LabBackerRefused(address backer);
    error LabLoanNotActive(uint256 loanId);
    error LabDueAboveMax(uint256 due, uint256 maxDue);
    error LabNotYetDefaultable(uint64 defaultableAt);
    error LabCallerNotBacker();
    error LabNotACreditBacker(address backer);
    error LabZeroLine();
    error LabConsentExpired(uint256 deadline);
    error LabBadConsent();
    error LabOutstandingNotZero(uint256 outstanding);
    error LabLineBelowOutstanding(uint256 line, uint256 outstanding);
    error LabNoBacker();
    error LabNotBackerOrOwner();
    error LabNotOwner();
    error LabNotBackedDefault(uint256 loanId);
    error LabNothingToTake();
    error LabNothingDue();
    error LabAboveLiquidity(uint256 amount, uint256 liquidity);
    error LabNoRecord(uint256 loanId);

    constructor() EIP712("Agent Credit Backers", "1") {
        _initialized = true; // the implementation itself is never used as a line
    }

    /// @notice Called once by the factory right after it clones this line.
    function initialize(address admin_, address registry_, address asset_, address defaultRegistry_, uint16 feeBps_, uint32 grace_, uint32 maxTerm_)
        external
    {
        if (_initialized) revert LabAlreadyInitialized();
        if (admin_ == address(0) || registry_ == address(0) || asset_ == address(0)) revert LabZeroAddress();
        if (feeBps_ > MAX_FEE_BPS || grace_ < 60 || grace_ > 30 days || maxTerm_ < MIN_TERM || maxTerm_ > 90 days) revert LabBadParams();
        _initialized = true;
        admin = admin_;
        _registry = registry_;
        _asset = asset_;
        defaultRegistry = defaultRegistry_;
        feeBpsPer30Days = feeBps_;
        graceSeconds = grace_;
        maxTerm = maxTerm_;
        emit LineInitialized(admin_, registry_, asset_, feeBps_, grace_, maxTerm_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert LabNotAdmin();
        _;
    }

    // ───────────────────────── ERC-8460 views ─────────────────────────

    function identityRegistry() external view returns (address) {
        return _registry;
    }

    function asset() external view returns (address) {
        return _asset;
    }

    function isController(uint256 agentId, address account) public view returns (bool) {
        if (account == address(0)) return false;
        address owner = _ownerOf(agentId);
        if (owner == address(0)) return false;
        if (account == owner) return true;
        Delegate memory d = _delegates[agentId][account];
        if (d.namedBy != owner) return false;
        if (d.hasNonce) {
            (bool ok, uint256 n) = _transferNonce(agentId);
            if (!ok || n != d.nonce) return false;
        }
        return true;
    }

    /// @notice USDG (or the lab dollar) this line can lend now: its balance less what recoveries keep for backers.
    function liquidity() public view returns (uint256) {
        uint256 bal = IERC20(_asset).balanceOf(address(this));
        return bal > reservedForBackers ? bal - reservedForBackers : 0;
    }

    function availableCredit(uint256 agentId) public view returns (uint256) {
        if (openLoanOf[agentId] != 0) return 0;
        Backing storage b = _backing[agentId];
        uint256 room;
        if (b.backer != address(0)) room = b.line > b.outstanding ? b.line - b.outstanding : 0;
        else room = creditLimit[agentId];
        uint256 liq = liquidity();
        return room < liq ? room : liq;
    }

    function quote(uint256, uint256 amount, uint64 term) public view returns (uint256 fee) {
        uint256 num = amount * feeBpsPer30Days * term;
        uint256 den = 10_000 * uint256(30 days);
        fee = num / den;
        if (fee * den < num) ++fee;
    }

    function amountDue(uint256 loanId) public view returns (uint256) {
        Loan storage l = _loans[loanId];
        return l.status == LoanStatus.Active ? l.principal + l.fee : 0;
    }

    function loanInfo(uint256 loanId) external view returns (LoanInfo memory info) {
        Loan storage l = _loans[loanId];
        info = LoanInfo(l.agentId, l.owner, l.principal, l.fee, l.issuedAt, l.dueAt, l.defaultableAt, l.status);
    }

    // ───────────────────────── ERC-8460 actions ─────────────────────────

    function borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee) external nonReentrant returns (uint256 loanId) {
        if (!isController(agentId, msg.sender)) revert LabNotController(agentId, msg.sender);
        if (amount == 0) revert LabZeroAmount();
        if (to == address(0)) revert LabZeroAddress();
        if (term < MIN_TERM || term > maxTerm) revert LabTermOutOfBounds(term, MIN_TERM, maxTerm);
        if (openLoanOf[agentId] != 0) revert LabLoanAlreadyOpen(openLoanOf[agentId]);
        uint256 avail = availableCredit(agentId);
        if (amount > avail) revert LabAboveAvailableCredit(amount, avail);
        uint256 fee = quote(agentId, amount, term);
        if (fee > maxFee) revert LabFeeAboveMax(fee, maxFee);
        address owner = _ownerOf(agentId);
        Backing storage b = _backing[agentId];
        address backer = b.backer;
        if (backer != address(0) && !_askBacker(backer, agentId, amount, term, fee, owner, to)) revert LabBackerRefused(backer);

        loanId = ++lastLoanId;
        uint64 due = uint64(block.timestamp) + term;
        _loans[loanId] = Loan(agentId, owner, amount, fee, uint64(block.timestamp), due, due + graceSeconds, LoanStatus.Active, backer);
        openLoanOf[agentId] = loanId;
        if (backer != address(0)) b.outstanding += amount;
        IERC20(_asset).safeTransfer(to, amount);
        emit Borrowed(loanId, agentId, to, amount, fee, due);
        if (backer != address(0)) ICreditBacker(backer).onBorrow(address(this), agentId, loanId);
    }

    function repay(uint256 loanId, uint256 maxDue) external nonReentrant returns (uint256 paid) {
        Loan storage l = _loans[loanId];
        if (l.status != LoanStatus.Active) revert LabLoanNotActive(loanId);
        paid = l.principal + l.fee;
        if (paid > maxDue) revert LabDueAboveMax(paid, maxDue);
        _closeRepaid(loanId, l, msg.sender, paid);
    }

    function markDefault(uint256 loanId) external nonReentrant {
        Loan storage l = _loans[loanId];
        if (l.status != LoanStatus.Active) revert LabLoanNotActive(loanId);
        if (block.timestamp < l.defaultableAt) revert LabNotYetDefaultable(l.defaultableAt);
        uint256 agentId = l.agentId;
        l.status = LoanStatus.Defaulted;
        openLoanOf[agentId] = 0;
        ++unsettledDefaults[agentId];
        emit Defaulted(loanId, agentId, l.owner, l.principal);
        if (l.backer != address(0)) _chargeBacker(loanId, l);
        else if (creditLimit[agentId] != 0) {
            creditLimit[agentId] = 0;
            emit CreditLimitSet(agentId, 0);
        }
        _report(loanId, l);
    }

    // ───────────────────────── ERC-8467 backers ─────────────────────────

    function backerOf(uint256 agentId) external view returns (address) {
        return _backing[agentId].backer;
    }

    function backedLine(uint256 agentId) external view returns (uint256 line, uint256 outstanding) {
        Backing storage b = _backing[agentId];
        return (b.line, b.outstanding);
    }

    function backerOfLoan(uint256 loanId) external view returns (address) {
        return _loans[loanId].backer;
    }

    function lossInfo(uint256 loanId) external view returns (uint256 paid, uint256 unpaid, uint256 recovered, uint256 returned) {
        Loss storage s = _loss[loanId];
        return (s.paid, s.unpaid, s.recovered, s.returned);
    }

    /// @notice The EIP-712 digest an owner signs to let `backer` stand behind `agentId`'s line of `line`.
    function consentDigest(uint256 agentId, address backer, uint256 line, uint256 nonce, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CONSENT_TYPEHASH, address(this), agentId, backer, line, nonce, deadline)));
    }

    function setBacker(uint256 agentId, address backer, uint256 line, uint256 deadline, bytes calldata ownerConsent) external nonReentrant {
        if (msg.sender != backer) revert LabCallerNotBacker();
        if (!ERC165Checker.supportsInterface(backer, type(ICreditBacker).interfaceId)) revert LabNotACreditBacker(backer);
        if (line == 0) revert LabZeroLine();
        if (block.timestamp > deadline) revert LabConsentExpired(deadline);
        address owner = _ownerOf(agentId);
        if (owner == address(0) || !SignatureChecker.isValidSignatureNow(owner, consentDigest(agentId, backer, line, consentNonce[agentId], deadline), ownerConsent))
        {
            revert LabBadConsent();
        }
        ++consentNonce[agentId];
        Backing storage b = _backing[agentId];
        address old = b.backer;
        uint256 oldLine = b.line;
        if (old != backer) {
            if (b.outstanding != 0) revert LabOutstandingNotZero(b.outstanding);
            b.backer = backer;
            b.line = line;
            emit BackerSet(agentId, backer, line);
            if (old != address(0)) _notify(old, agentId, abi.encodeCall(ICreditBacker.onRelease, (address(this), agentId, oldLine, 3)), ICreditBacker.onRelease.selector);
        } else {
            if (line < b.outstanding) revert LabLineBelowOutstanding(line, b.outstanding);
            b.line = line;
            emit BackerSet(agentId, backer, line);
            if (line < oldLine) {
                _notify(backer, agentId, abi.encodeCall(ICreditBacker.onRelease, (address(this), agentId, oldLine - line, 1)), ICreditBacker.onRelease.selector);
            }
        }
    }

    function removeBacker(uint256 agentId) external nonReentrant {
        Backing storage b = _backing[agentId];
        address old = b.backer;
        if (old == address(0)) revert LabNoBacker();
        if (msg.sender != old && msg.sender != _ownerOf(agentId)) revert LabNotBackerOrOwner();
        if (b.outstanding != 0) revert LabOutstandingNotZero(b.outstanding);
        ++consentNonce[agentId];
        uint256 oldLine = b.line;
        delete _backing[agentId];
        emit BackerSet(agentId, address(0), 0);
        _notify(old, agentId, abi.encodeCall(ICreditBacker.onRelease, (address(this), agentId, oldLine, 2)), ICreditBacker.onRelease.selector);
    }

    function revokeConsents(uint256 agentId) external {
        address owner = _ownerOf(agentId);
        if (owner == address(0) || msg.sender != owner) revert LabNotOwner();
        uint256 n = ++consentNonce[agentId];
        emit ConsentsRevoked(agentId, owner, n);
    }

    function payLoss(uint256 loanId, uint256 amount) external nonReentrant returns (uint256 taken) {
        Loan storage l = _loans[loanId];
        if (l.backer == address(0) || l.status != LoanStatus.Defaulted) revert LabNotBackedDefault(loanId);
        Loss storage s = _loss[loanId];
        taken = amount < s.unpaid ? amount : s.unpaid;
        if (taken == 0) revert LabNothingToTake();
        s.paid += taken;
        s.unpaid -= taken;
        IERC20(_asset).safeTransferFrom(msg.sender, address(this), taken);
        emit LossPaid(loanId, l.backer, msg.sender, taken);
    }

    function recover(uint256 loanId, uint256 amount) external nonReentrant returns (uint256 taken) {
        Loan storage l = _loans[loanId];
        if (l.backer == address(0) || l.status != LoanStatus.Defaulted) revert LabNotBackedDefault(loanId);
        Loss storage s = _loss[loanId];
        uint256 cap = l.principal + l.fee - s.recovered;
        taken = amount < cap ? amount : cap;
        if (taken == 0) revert LabNothingToTake();
        uint256 left = taken;
        uint256 toUnpaid = left < s.unpaid ? left : s.unpaid;
        s.unpaid -= toUnpaid;
        left -= toUnpaid;
        uint256 backerRoom = s.paid - s.returned;
        uint256 toBacker = left < backerRoom ? left : backerRoom;
        if (toBacker != 0) {
            s.returned += toBacker;
            dueToBacker[l.backer] += toBacker;
            reservedForBackers += toBacker;
        }
        s.recovered += taken;
        if (s.recovered == l.principal + l.fee) _settle(loanId, l.agentId);
        IERC20(_asset).safeTransferFrom(msg.sender, address(this), taken);
        emit Recovered(loanId, l.backer, msg.sender, taken, toBacker);
    }

    function payBacker(address backer) external nonReentrant returns (uint256 amount) {
        amount = dueToBacker[backer];
        if (amount == 0) revert LabNothingDue();
        dueToBacker[backer] = 0;
        reservedForBackers -= amount;
        IERC20(_asset).safeTransfer(backer, amount);
        emit BackerPaid(backer, amount);
    }

    // ───────────────────────── ERC-8464 creditor ─────────────────────────

    function amountOwed(uint256 agentId, address token) external view returns (uint256) {
        if (token != _asset) return 0;
        return amountDue(openLoanOf[agentId]);
    }

    function hasClaim(uint256 agentId) external view returns (bool) {
        return openLoanOf[agentId] != 0 || unsettledDefaults[agentId] != 0;
    }

    /// @notice A payee offers `amount`; the line takes it only when it closes the agent's open loan in full.
    function collect(uint256 agentId, address token, uint256 amount) external nonReentrant returns (uint256 applied) {
        if (token != _asset) return 0;
        uint256 loanId = openLoanOf[agentId];
        if (loanId == 0) return 0;
        Loan storage l = _loans[loanId];
        uint256 due = l.principal + l.fee;
        if (amount < due) return 0;
        _closeRepaid(loanId, l, msg.sender, due);
        return due;
    }

    // ───────────────────────── admin and owner ─────────────────────────

    function setCreditLimit(uint256 agentId, uint256 amount) external onlyAdmin {
        creditLimit[agentId] = amount;
        emit CreditLimitSet(agentId, amount);
    }

    function withdraw(address to, uint256 amount) external onlyAdmin nonReentrant {
        if (to == address(0)) revert LabZeroAddress();
        uint256 liq = liquidity();
        if (amount > liq) revert LabAboveLiquidity(amount, liq);
        IERC20(_asset).safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    /// @notice ERC-8461: this line reports defaults as its own reporter; the admin can name a primary for it.
    function setReporterPrimary(address primary) external onlyAdmin {
        IAgentDefaultRegistry(defaultRegistry).setPrimary(primary);
    }

    /// @notice ERC-8461: record that a reported default was cured, with what came back for it.
    function cureDefault(uint256 loanId) external onlyAdmin {
        uint256 recordId = defaultRecordOf[loanId];
        if (recordId == 0) revert LabNoRecord(loanId);
        Loss storage s = _loss[loanId];
        IAgentDefaultRegistry(defaultRegistry).recordCure(recordId, s.paid + s.recovered);
    }

    function setDelegate(uint256 agentId, address account, bool allowed) external {
        address owner = _ownerOf(agentId);
        if (owner == address(0) || msg.sender != owner) revert LabNotOwner();
        if (account == address(0)) revert LabZeroAddress();
        if (allowed) {
            (bool ok, uint256 n) = _transferNonce(agentId);
            _delegates[agentId][account] = Delegate(owner, n, ok);
        } else {
            delete _delegates[agentId][account];
        }
        emit DelegateSet(agentId, account, owner, allowed);
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IAgentCreditLine).interfaceId || id == type(IBackedCreditLine).interfaceId
            || id == type(IRepayFirstCreditor).interfaceId;
    }

    // ───────────────────────── internals ─────────────────────────

    function _closeRepaid(uint256 loanId, Loan storage l, address payer, uint256 due) private {
        l.status = LoanStatus.Repaid;
        openLoanOf[l.agentId] = 0;
        if (l.backer != address(0)) _backing[l.agentId].outstanding -= l.principal;
        IERC20(_asset).safeTransferFrom(payer, address(this), due);
        emit Repaid(loanId, l.agentId, payer, l.principal, l.fee);
    }

    function _settle(uint256 loanId, uint256 agentId) private {
        if (_settled[loanId]) return;
        _settled[loanId] = true;
        --unsettledDefaults[agentId];
    }

    function _chargeBacker(uint256 loanId, Loan storage l) private {
        uint256 agentId = l.agentId;
        uint256 principal = l.principal;
        address backer = l.backer;
        Backing storage b = _backing[agentId];
        b.line -= principal;
        b.outstanding -= principal;
        uint256 bal = LabCalls.readUint(_asset, abi.encodeCall(IERC20.balanceOf, (backer)), ASSET_CALL_GAS);
        uint256 alw = LabCalls.readUint(_asset, abi.encodeCall(IERC20.allowance, (backer, address(this))), ASSET_CALL_GAS);
        uint256 amount = principal;
        if (bal < amount) amount = bal;
        if (alw < amount) amount = alw;
        uint256 paid;
        if (amount != 0) {
            (bool ok, uint256 word, uint256 size) =
                LabCalls.callLimited(_asset, abi.encodeCall(IERC20.transferFrom, (backer, address(this), amount)), ASSET_CALL_GAS);
            if (ok && (size == 0 || (size == 32 && word == 1))) paid = amount;
        }
        _loss[loanId] = Loss(paid, principal - paid, 0, 0);
        emit BackerCharged(loanId, agentId, backer, principal, paid);
        _notify(backer, agentId, abi.encodeCall(ICreditBacker.onDefault, (address(this), agentId, loanId, principal, paid)), ICreditBacker.onDefault.selector);
    }

    function _askBacker(address backer, uint256 agentId, uint256 amount, uint64 term, uint256 fee, address owner, address to) private view returns (bool) {
        bytes memory data = abi.encodeCall(ICreditBacker.canBorrow, (address(this), agentId, amount, term, fee, msg.sender, owner, to));
        bool ok;
        uint256 word;
        uint256 size;
        assembly ("memory-safe") {
            mstore(0x00, 0)
            ok := staticcall(gas(), backer, add(data, 0x20), mload(data), 0x00, 0x20)
            size := returndatasize()
            word := mload(0x00)
        }
        return ok && size == 32 && word == 1;
    }

    function _notify(address backer, uint256 agentId, bytes memory data, bytes4 selector) private {
        (bool ok,,) = LabCalls.callLimited(backer, data, HOOK_GAS);
        if (!ok) emit BackerHookFailed(agentId, backer, selector);
    }

    /// @dev A direct call, not try/catch: a caught failure would let anyone skip the report by sending just enough gas
    ///      for the default itself. The registry is fixed when the line is made.
    function _report(uint256 loanId, Loan storage l) private {
        address reg = defaultRegistry;
        if (reg == address(0)) return;
        bytes32 loanRef = keccak256(abi.encode(block.chainid, address(this), loanId));
        uint256 recordId = IAgentDefaultRegistry(reg).recordDefault(l.agentId, l.owner, _asset, l.principal, loanRef);
        defaultRecordOf[loanId] = recordId;
        emit DefaultReported(loanId, recordId);
    }

    function _ownerOf(uint256 agentId) private view returns (address owner) {
        try IIdentity8004(_registry).ownerOf(agentId) returns (address o) {
            owner = o;
        } catch {}
    }

    function _transferNonce(uint256 agentId) private view returns (bool ok, uint256 n) {
        try ITransferNonce(_registry).nonce(agentId) returns (uint256 v) {
            return (true, v);
        } catch {
            return (false, 0);
        }
    }
}
