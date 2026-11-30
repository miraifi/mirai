// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {IMiraiAgentPool, IMiraiAgentRegistry} from "./interfaces/IMiraiAgentPool.sol";

/// @title LineKey
/// @notice A bounded key to an agent's MIRAI credit line. The agent's owner makes this contract an operator of the
///         agent on MiraiPool (`pool.setOperator(agentId, lineKey, true)`) and sets a key here: one holder address
///         (the agent's hot key) may borrow on the line, but only
///         - up to `perLoan` per loan and `perDay` over any 24 hours (each UTC day is tracked too, and is bounded
///           by the same cap),
///         - to recipients the owner listed (the principal goes straight from the pool to the recipient),
///         - for a term between `minTerm` and `maxTerm`, at a fee of at most `maxFeeBps` of the amount,
///         - until `expiry`, and only while the owner who set the key still owns the agent.
///         The owner can revoke at any time; anyone can revoke a key once the agent left its owner.
///
///         The cap is a trailing 24-hour window, not a reset at 00:00 UTC: with a reset, a leaked holder key could
///         draw one day's cap at 23:59 and another at 00:00. Here the draws of any 24 hours never add up to more than
///         `perDay`, which also bounds every UTC day. Draws are recorded before the pool lends, so a re-entering
///         recipient or hook sees them counted. A draw the pool refuses reverts whole and uses no room.
///
///         LineKey holds no tokens and no approvals, has no admin, no pause (the pool's own pause stops every borrow)
///         and no upgrade. Each draw is an ordinary loan of the agent, repaid like any other (by the agent, AutoRepay,
///         IncomeRouter or anyone). The key only bounds who may draw and where the money goes, so the holder must not
///         also be able to borrow directly: `configure` refuses a holder that is the owner, the agent's declared
///         wallet, or an operator the owner set on the pool.
contract LineKey is ReentrancyGuard {
    using SafeCast for uint256;

    uint256 public constant BPS = 10_000;
    /// @notice The trailing window of the daily cap.
    uint256 public constant WINDOW = 1 days;
    /// @notice Draws one window can hold (bounds the gas of a draw and of the views).
    uint256 public constant MAX_DRAWS = 32;
    /// @notice Recipients one key can list.
    uint256 public constant MAX_RECIPIENTS = 32;
    /// @notice Longest life of a key from its configuration.
    uint256 public constant MAX_LIFETIME = 365 days;
    /// @notice Largest per-loan or per-day cap (1,000,000 USDG).
    uint256 public constant MAX_CAP = 1_000_000e6;

    /// @notice The owner's terms for a key. Amounts in USDG base units, times in seconds.
    struct Config {
        address holder; // the only address that may draw
        uint64 expiry; // draws need block.timestamp < expiry
        uint32 minTerm; // shortest loan term a draw may ask for
        uint32 maxTerm; // longest
        uint16 maxFeeBps; // the most fee + premium a draw may cost, in bps of its amount
        uint96 perLoan; // the most one draw may be
        uint96 perDay; // the most the draws of any 24 hours may add up to
    }

    /// @notice A key as stored. `owner` zero means no key.
    struct Key {
        address owner; // the registry owner that set it
        uint32 gen; // 1 for the agent's first key, +1 for each new one; recipients and draws are per generation
        Config cfg;
    }

    /// @dev Live draws of one key are draws[head..tail); `sum` is theirs.
    struct Ring {
        uint64 head;
        uint64 tail;
        uint128 sum;
    }

    /// @dev One draw: amount and time, packed.
    struct Draw {
        uint64 at;
        uint128 amount;
    }

    enum Reason {
        Ok,
        NoKey,
        OwnerChanged,
        Expired,
        NotHolder,
        ZeroAmount,
        RecipientNotAllowed,
        OverPerLoan,
        TermNotAllowed,
        RefUsed,
        TooManyDraws,
        OverPerDay
    }

    IMiraiAgentPool public immutable pool;
    IMiraiAgentRegistry public immutable registry;

    mapping(uint256 => Key) internal _keys;
    /// @dev agentId => gen => recipient => allowed
    mapping(uint256 => mapping(uint32 => mapping(address => bool))) internal _allowed;
    /// @dev agentId => gen => listed recipients (allowed or later removed)
    mapping(uint256 => mapping(uint32 => address[])) internal _listed;
    mapping(uint256 => mapping(uint32 => uint256)) internal _allowedCount;
    mapping(uint256 => mapping(uint32 => Ring)) internal _rings;
    mapping(uint256 => mapping(uint32 => mapping(uint256 => Draw))) internal _draws;
    /// @notice agentId => gen => UTC day number (timestamp / 1 days) => drawn that day.
    mapping(uint256 => mapping(uint32 => mapping(uint256 => uint256))) public drawnOnDay;
    /// @notice A nonzero reference (an invoice, a job) is paid at most once per agent and recipient.
    mapping(uint256 => mapping(address => mapping(bytes32 => bool))) public refUsed;

    event KeySet(uint256 indexed agentId, address indexed owner, uint32 indexed gen, Config cfg);
    event RecipientSet(uint256 indexed agentId, uint32 indexed gen, address indexed recipient, bool allowed);
    event KeyRevoked(uint256 indexed agentId, uint32 indexed gen, address indexed by, bool ownerChanged);
    event KeyDraw(
        uint256 indexed agentId,
        address indexed recipient,
        bytes32 indexed ref,
        uint256 amount,
        uint256 loanId,
        uint256 term,
        address holder,
        uint32 gen
    );

    error ZeroAddress();
    error NotAgentOwner(uint256 agentId, address caller);
    error NoKey(uint256 agentId);
    error BadConfig();
    error HolderCanBorrowDirectly(address holder);
    error BadRecipient(address recipient);
    error TooManyRecipients();
    error CannotRevoke(uint256 agentId, address caller);
    error Refused(Reason reason);

    /// @param pool_ the MiraiPool (the registry is read from it)
    constructor(IMiraiAgentPool pool_) {
        if (address(pool_) == address(0)) revert ZeroAddress();
        address registry_ = pool_.registry();
        if (registry_ == address(0)) revert ZeroAddress();
        pool = pool_;
        registry = IMiraiAgentRegistry(registry_);
    }

    // ---------------------------------------------------------------------------------------------
    // The owner's side
    // ---------------------------------------------------------------------------------------------

    /// @notice Set the key's terms and allow recipients. The agent's registry owner only. With no key, a revoked key
    ///         or a key an earlier owner set, this starts a new generation (no recipients, no draws carried over).
    ///         On the owner's own live key the terms change in place and every draw already made still counts, so
    ///         rotating the holder never frees room.
    function configure(uint256 agentId, Config calldata cfg, address[] calldata allow) external nonReentrant {
        address o = registry.ownerOf(agentId);
        if (o != msg.sender) revert NotAgentOwner(agentId, msg.sender);
        _validate(agentId, o, cfg);
        Key storage k = _keys[agentId];
        if (k.owner != o) {
            if (k.owner != address(0)) emit KeyRevoked(agentId, k.gen, msg.sender, true);
            k.owner = o;
            k.gen += 1;
        }
        k.cfg = cfg;
        uint32 g = k.gen;
        emit KeySet(agentId, o, g, cfg);
        for (uint256 i; i < allow.length; ++i) {
            _setRecipient(agentId, g, allow[i], true);
        }
    }

    /// @notice Allow or remove one recipient of the owner's live key.
    function setRecipient(uint256 agentId, address recipient, bool allowed) external nonReentrant {
        Key storage k = _ownKey(agentId);
        _setRecipient(agentId, k.gen, recipient, allowed);
    }

    /// @notice End the key. The owner who set it may revoke at any time; anyone else only once the registry names
    ///         another owner. A registry that fails to answer is no ground for a stranger's revoke. The next
    ///         `configure` starts a new generation.
    function revoke(uint256 agentId) external nonReentrant {
        Key storage k = _keys[agentId];
        if (k.owner == address(0)) revert NoKey(agentId);
        bool changed;
        try registry.ownerOf(agentId) returns (address o) {
            changed = o != k.owner;
        } catch {}
        if (msg.sender != k.owner && !changed) revert CannotRevoke(agentId, msg.sender);
        emit KeyRevoked(agentId, k.gen, msg.sender, changed);
        k.owner = address(0);
        delete k.cfg;
    }

    // ---------------------------------------------------------------------------------------------
    // The holder's side
    // ---------------------------------------------------------------------------------------------

    /// @notice Borrow `amount` on the agent's line, paid by the pool straight to `recipient`, as a loan of `term`
    ///         seconds. The fee limit is the lower of `maxFee` and the key's `maxFeeBps`. A nonzero `ref` is paid
    ///         once per agent and recipient. The key's holder only.
    /// @return loanId the pool's loan id
    function draw(uint256 agentId, uint256 amount, uint64 term, address recipient, uint256 maxFee, bytes32 ref)
        external
        nonReentrant
        returns (uint256 loanId)
    {
        Key storage k = _keys[agentId];
        Reason r = _check(agentId, k, msg.sender, recipient, amount, term, ref);
        if (r != Reason.Ok) revert Refused(r);
        uint32 g = k.gen;
        Config memory cfg = k.cfg;

        // count the draw before the pool pays out
        _record(agentId, g, amount);
        if (ref != bytes32(0)) refUsed[agentId][recipient][ref] = true;

        uint256 feeLimit = amount * cfg.maxFeeBps / BPS;
        if (maxFee < feeLimit) feeLimit = maxFee;
        loanId = pool.borrow(agentId, amount, term, recipient, feeLimit);
        emit KeyDraw(agentId, recipient, ref, amount, loanId, term, msg.sender, g);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice Why `draw` would refuse now (Ok when the key's own rules pass; the pool may still refuse).
    function check(
        uint256 agentId,
        address holder,
        address recipient,
        uint256 amount,
        uint64 term,
        bytes32 ref
    ) external view returns (Reason) {
        return _check(agentId, _keys[agentId], holder, recipient, amount, term, ref);
    }

    function keyOf(uint256 agentId) external view returns (Key memory) {
        return _keys[agentId];
    }

    /// @notice The live key's allowed recipients.
    function recipientsOf(uint256 agentId) external view returns (address[] memory out) {
        Key storage k = _keys[agentId];
        if (k.owner == address(0)) return out;
        address[] storage all = _listed[agentId][k.gen];
        out = new address[](_allowedCount[agentId][k.gen]);
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (_allowed[agentId][k.gen][all[i]]) out[n++] = all[i];
        }
    }

    function isRecipient(uint256 agentId, address recipient) external view returns (bool) {
        Key storage k = _keys[agentId];
        return k.owner != address(0) && _allowed[agentId][k.gen][recipient];
    }

    /// @notice Drawn in the trailing 24 hours, the number of those draws, and when the oldest leaves the window.
    function drawnInWindow(uint256 agentId) public view returns (uint256 sum, uint256 count, uint256 nextFreeAt) {
        Key storage k = _keys[agentId];
        Ring memory ring = _rings[agentId][k.gen];
        for (uint64 i = ring.head; i < ring.tail; ++i) {
            Draw memory d = _draws[agentId][k.gen][i];
            if (uint256(d.at) + WINDOW <= block.timestamp) continue;
            if (count == 0) nextFreeAt = uint256(d.at) + WINDOW;
            sum += d.amount;
            ++count;
        }
    }

    /// @notice Drawn so far in the current UTC day.
    function drawnToday(uint256 agentId) external view returns (uint256) {
        return drawnOnDay[agentId][_keys[agentId].gen][block.timestamp / 1 days];
    }

    /// @notice The most one draw could be now under the key's own rules (the pool's bounds still apply).
    function maxDrawNow(uint256 agentId) external view returns (uint256) {
        Key storage k = _keys[agentId];
        if (!_live(agentId, k)) return 0;
        (uint256 sum, uint256 count,) = drawnInWindow(agentId);
        if (count >= MAX_DRAWS || sum >= k.cfg.perDay) return 0;
        uint256 room = k.cfg.perDay - sum;
        return room < k.cfg.perLoan ? room : k.cfg.perLoan;
    }

    /// @notice True when the key is set, still held by its owner, not expired, and the pool lets LineKey act for the
    ///         agent.
    function isActive(uint256 agentId) external view returns (bool) {
        Key storage k = _keys[agentId];
        return _live(agentId, k) && pool.isOperator(agentId, k.owner, address(this));
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _check(
        uint256 agentId,
        Key storage k,
        address holder,
        address recipient,
        uint256 amount,
        uint64 term,
        bytes32 ref
    ) internal view returns (Reason) {
        if (k.owner == address(0)) return Reason.NoKey;
        if (_ownerNow(agentId) != k.owner) return Reason.OwnerChanged;
        Config memory cfg = k.cfg;
        if (block.timestamp >= cfg.expiry) return Reason.Expired;
        if (holder != cfg.holder) return Reason.NotHolder;
        if (amount == 0) return Reason.ZeroAmount;
        if (!_allowed[agentId][k.gen][recipient]) return Reason.RecipientNotAllowed;
        if (amount > cfg.perLoan) return Reason.OverPerLoan;
        if (term < cfg.minTerm || term > cfg.maxTerm) return Reason.TermNotAllowed;
        if (ref != bytes32(0) && refUsed[agentId][recipient][ref]) return Reason.RefUsed;
        (uint256 sum, uint256 count,) = drawnInWindow(agentId);
        if (count >= MAX_DRAWS) return Reason.TooManyDraws;
        if (sum + amount > cfg.perDay) return Reason.OverPerDay;
        return Reason.Ok;
    }

    function _live(uint256 agentId, Key storage k) internal view returns (bool) {
        return k.owner != address(0) && _ownerNow(agentId) == k.owner && block.timestamp < k.cfg.expiry;
    }

    /// @dev Drop the draws that left the window, then append this one. The caller checked the caps.
    function _record(uint256 agentId, uint32 g, uint256 amount) internal {
        Ring storage ring = _rings[agentId][g];
        uint64 head = ring.head;
        uint64 tail = ring.tail;
        uint256 sum = ring.sum;
        while (head < tail) {
            Draw memory d = _draws[agentId][g][head];
            if (uint256(d.at) + WINDOW > block.timestamp) break;
            sum -= d.amount;
            delete _draws[agentId][g][head];
            ++head;
        }
        _draws[agentId][g][tail] = Draw({at: uint64(block.timestamp), amount: amount.toUint128()});
        ring.head = head;
        ring.tail = tail + 1;
        ring.sum = (sum + amount).toUint128();
        drawnOnDay[agentId][g][block.timestamp / 1 days] += amount;
    }

    function _validate(uint256 agentId, address owner_, Config calldata cfg) internal view {
        if (
            cfg.perLoan == 0 || cfg.perDay < cfg.perLoan || cfg.perDay > MAX_CAP || cfg.expiry <= block.timestamp
                || cfg.expiry > block.timestamp + MAX_LIFETIME || cfg.minTerm == 0 || cfg.minTerm > cfg.maxTerm
                || cfg.maxTerm > 365 days || cfg.maxFeeBps == 0 || cfg.maxFeeBps > BPS
        ) revert BadConfig();
        address h = cfg.holder;
        if (h == address(0)) revert ZeroAddress();
        if (
            h == owner_ || h == address(this) || h == registry.getAgentWallet(agentId)
                || pool.isOperator(agentId, owner_, h)
        ) revert HolderCanBorrowDirectly(h);
    }

    function _setRecipient(uint256 agentId, uint32 g, address recipient, bool allowed) internal {
        if (recipient == address(0) || recipient == address(this) || recipient == address(pool)) {
            revert BadRecipient(recipient);
        }
        bool was = _allowed[agentId][g][recipient];
        if (was == allowed) {
            emit RecipientSet(agentId, g, recipient, allowed);
            return;
        }
        if (allowed) {
            if (_allowedCount[agentId][g] >= MAX_RECIPIENTS) revert TooManyRecipients();
            if (!_everListed(agentId, g, recipient)) {
                if (_listed[agentId][g].length >= 2 * MAX_RECIPIENTS) revert TooManyRecipients();
                _listed[agentId][g].push(recipient);
            }
            _allowedCount[agentId][g] += 1;
        } else {
            _allowedCount[agentId][g] -= 1;
        }
        _allowed[agentId][g][recipient] = allowed;
        emit RecipientSet(agentId, g, recipient, allowed);
    }

    function _everListed(uint256 agentId, uint32 g, address recipient) internal view returns (bool) {
        address[] storage all = _listed[agentId][g];
        for (uint256 i; i < all.length; ++i) {
            if (all[i] == recipient) return true;
        }
        return false;
    }

    /// @dev The caller's live key: it set the key and still owns the agent.
    function _ownKey(uint256 agentId) internal view returns (Key storage k) {
        k = _keys[agentId];
        if (k.owner == address(0)) revert NoKey(agentId);
        if (k.owner != msg.sender || _ownerNow(agentId) != msg.sender) revert NotAgentOwner(agentId, msg.sender);
    }

    /// @dev The registry owner now; zero when the registry says the agent does not exist (or fails), which no key
    ///      owner can equal, so a failing registry stops draws rather than allowing them.
    function _ownerNow(uint256 agentId) internal view returns (address) {
        try registry.ownerOf(agentId) returns (address o) {
            return o;
        } catch {
            return address(0);
        }
    }
}
