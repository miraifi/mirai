// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {Loan, LoanStatus} from "../../MiraiTypes.sol";
import {IMiraiAgentPool, IMiraiAgentRegistry} from "./interfaces/IMiraiAgentPool.sol";
import {RepayWindow} from "./RepayWindow.sol";
import {AgentPausable} from "./AgentPausable.sol";

/// @title IncomeBox
/// @notice One agent's income address. Money sent here waits until the IncomeRouter that created the box moves it.
///         The box obeys that router alone: no owner, no settings, no ether, and no signature check (no ERC-1271),
///         so no signature can ever move what it holds.
contract IncomeBox {
    using SafeERC20 for IERC20;

    /// @notice The router that created this box.
    address public immutable router;

    error NotRouter(address caller);

    constructor() {
        router = msg.sender;
    }

    /// @notice Send `amount` of `token` to `to`. The router only.
    function move(IERC20 token, address to, uint256 amount) external {
        if (msg.sender != router) revert NotRouter(msg.sender);
        token.safeTransfer(to, amount);
    }
}

/// @title IncomeRouter
/// @notice Repay MIRAI loans from an agent's income. Each agent has an income box at an address known before the box
///         exists (`boxOf`: CREATE2 from this router, salt = the agent id). The agent publishes it as its x402 payment
///         address (payTo); USDG paid to it waits there.
///
///         The agent's registry owner sets a plan: `shareBps` of all new income is set aside for the agent's open
///         loans taken under that owner (each owing at most `capPerLoan`), and the rest goes to the owner's `payout`.
///         Anyone may `poke`: it splits what arrived since the last call, repays the owner's loans whose window is open
///         (the AutoRepay window, or as soon as covered with `early`), earliest due first, and releases whatever is
///         set aside beyond what the open loans still owe (a loan repaid by hand, or one that defaulted).
///
///         The caller lists every open loan of the agent (`openLoans`, ids strictly rising, as many as the pool's
///         `openLoans` count), so a keeper can hide no loan to make money leave early.
///
///         A plan counts only while the owner who set it holds the agent (an owner epoch, moved whenever this
///         contract sees the registry name another owner). Money set aside belongs to the owner it was set aside for:
///         after a change of hands it still repays that owner's loans only and is then released to that owner's
///         payout (`settle`). New income waits for the new owner's plan.
///
///         What is set aside in a box is one pot shared in shares by the owners it belongs to. If the box ever holds
///         less than the pot (only the token issuer can take from a box), the next write writes the pot down to the
///         balance and every owner's part falls pro rata.
///
///         The router holds no USDG between calls and nobody approves it: it moves money already in a box, only to
///         the pool (for a loan of that box's agent taken under the owner the money belongs to) or to that owner's
///         payout. Other tokens in a box go to the agent's registry owner (`rescue`). No owner, no upgrade. The
///         guardian can halt `poke` and the repaying part of `settle` for at most 14 days at a time; releasing,
///         leaving, moving a payout and syncing are never halted.
contract IncomeRouter is AgentPausable, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint256 public constant BPS = 10_000;
    /// @notice Most open loans one call checks; with more, the money waits until some close.
    uint256 public constant MAX_LOANS = 32;
    /// @notice Largest cap per loan (1,000,000 USDG).
    uint256 public constant MAX_CAP = 1_000_000e6;
    /// @notice Pot shares minted per USDG unit while the pot never lost anything.
    uint256 public constant SCALE = 1e12;
    /// @notice A pot diluted past this many shares per USDG unit by write-downs is voided.
    uint256 public constant MAX_SHARES_PER_UNIT = 1e30;

    /// @notice One owner's plan for one agent. An earlier owner's plan stays stored, but stops counting.
    struct Plan {
        address payout;
        uint16 shareBps;
        bool early;
        bool on;
        uint32 epoch;
        uint64 capPerLoan;
    }

    struct Seen {
        address owner;
        uint32 epoch;
    }

    /// @notice What is set aside in a box for all its owners, and the shares they hold. `gen` moves when the pot is
    ///         voided; shares of an earlier generation are worth nothing.
    struct Pot {
        uint256 value;
        uint192 shares;
        uint32 gen;
    }

    struct Stake {
        uint192 shares;
        uint32 gen;
    }

    /// @notice A box's state now.
    struct Summary {
        address box;
        bool deployed;
        uint256 balance;
        uint256 setAsideTotal; // written down to the balance if the box holds less
        uint256 unswept; // what a poke would split
        address owner; // registry owner now (zero if the registry fails)
        uint32 epoch; // the owner epoch now
        bool planOn; // the owner's plan counts now
        Plan plan;
        uint256 setAside; // the current owner's part of the pot
    }

    /// @dev An open loan of one owner, as the scan keeps it.
    struct Item {
        uint256 loanId;
        uint256 due;
        uint256 startAt;
        uint256 dueAt;
    }

    IMiraiAgentPool public immutable pool;
    IERC20 public immutable usdg;
    IMiraiAgentRegistry public immutable registry;
    /// @notice Seconds before a due time the repay window opens (as AutoRepay's).
    uint256 public immutable window;
    /// @notice keccak256 of IncomeBox's creation code.
    bytes32 public immutable BOX_CODE_HASH;

    /// @notice agentId => owner => plan.
    mapping(uint256 => mapping(address => Plan)) public planOf;
    mapping(uint256 => Seen) public seen;
    mapping(uint256 => Pot) public potOf;
    mapping(uint256 => mapping(address => Stake)) public stakeOf;
    /// @notice True for every box this router deployed.
    mapping(address => bool) public isBox;

    event PlanSet(
        uint256 indexed agentId,
        address indexed owner,
        uint256 shareBps,
        address payout,
        uint256 capPerLoan,
        bool early,
        uint256 epoch
    );
    event PlanLeft(uint256 indexed agentId, address indexed owner);
    event PayoutSet(uint256 indexed agentId, address indexed owner, address payout);
    event OwnerSeen(uint256 indexed agentId, address owner, uint256 epoch);
    event BoxCreated(uint256 indexed agentId, address box);
    event Poked(
        uint256 indexed agentId,
        address indexed owner,
        uint256 arrived,
        uint256 setAside,
        uint256 forwarded,
        uint256 released,
        address payout
    );
    event IncomeRepaid(uint256 indexed loanId, uint256 indexed agentId, address indexed owner, uint256 due);
    event Released(uint256 indexed agentId, address indexed owner, uint256 amount, address payout);
    event WrittenDown(uint256 indexed agentId, uint256 from, uint256 to);
    event Rescued(uint256 indexed agentId, address indexed token, address to, uint256 amount);

    error ZeroAddress();
    error BadWindow(uint256 window);
    error BadShare(uint256 shareBps);
    error BadCap(uint256 capPerLoan);
    error BadPayout(address payout);
    error NotAgentOwner(uint256 agentId, address caller);
    error NoPlan(uint256 agentId, address owner);
    error TooManyLoans(uint256 agentId, uint256 openLoans);
    error WrongLoanCount(uint256 agentId, uint256 listed, uint256 openLoans);
    error BadLoanList(uint256 loanId);
    error NotRescuable(address token);

    /// @param pool_ the MiraiPool (USDG and the registry are read from it)
    /// @param guardian_ the only address that can halt poke / repayments
    /// @param window_ seconds before a due time a loan's window opens (1 to 24 hours; 6 hours suggested)
    constructor(IMiraiAgentPool pool_, address guardian_, uint256 window_) AgentPausable(guardian_) {
        if (address(pool_) == address(0)) revert ZeroAddress();
        if (window_ < RepayWindow.MIN_WINDOW || window_ > RepayWindow.MAX_WINDOW) revert BadWindow(window_);
        address asset_ = pool_.asset();
        address registry_ = pool_.registry();
        if (asset_ == address(0) || registry_ == address(0)) revert ZeroAddress();
        pool = pool_;
        usdg = IERC20(asset_);
        registry = IMiraiAgentRegistry(registry_);
        window = window_;
        BOX_CODE_HASH = keccak256(type(IncomeBox).creationCode);
    }

    // ---------------------------------------------------------------------------------------------
    // Box
    // ---------------------------------------------------------------------------------------------

    /// @notice The agent's income address, deployed or not yet. Payments may land there at once; the first poke (or
    ///         `createBox`) deploys the code.
    function boxOf(uint256 agentId) public view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(agentId), BOX_CODE_HASH))))
        );
    }

    /// @notice Deploy the agent's box now (anyone; it would be deployed by the first poke anyway).
    function createBox(uint256 agentId) external nonReentrant returns (address) {
        return address(_box(agentId));
    }

    // ---------------------------------------------------------------------------------------------
    // Plans
    // ---------------------------------------------------------------------------------------------

    /// @notice Set (or replace) the caller's plan for an agent it owns: `shareBps` (0..10,000) of new income is set
    ///         aside for its open loans each owing at most `capPerLoan`; the rest goes to `payout`. With `early`, a loan
    ///         is repaid as soon as it is covered instead of in its window. What is already set aside stays.
    function enroll(uint256 agentId, uint256 shareBps, address payout, uint256 capPerLoan, bool early)
        external
        nonReentrant
    {
        if (shareBps > BPS) revert BadShare(shareBps);
        if (capPerLoan == 0 || capPerLoan > MAX_CAP) revert BadCap(capPerLoan);
        _checkPayout(agentId, payout);
        Seen memory s = _observe(agentId);
        if (s.owner != msg.sender) revert NotAgentOwner(agentId, msg.sender);
        planOf[agentId][msg.sender] = Plan({
            payout: payout,
            shareBps: shareBps.toUint16(),
            early: early,
            on: true,
            epoch: s.epoch,
            capPerLoan: capPerLoan.toUint64()
        });
        emit PlanSet(agentId, msg.sender, shareBps, payout, capPerLoan, early, s.epoch);
    }

    /// @notice Turn the caller's plan off. Its set-aside still repays its loans and is then released (`settle`); new
    ///         income waits in the box. Never halted.
    function leave(uint256 agentId) external nonReentrant {
        planOf[agentId][msg.sender].on = false;
        emit PlanLeft(agentId, msg.sender);
    }

    /// @notice Move the caller's payout, at any time (after a sale, after leaving, while halted), so money never sticks
    ///         on an address that cannot receive.
    function setPayout(uint256 agentId, address payout) external nonReentrant {
        Plan storage p = planOf[agentId][msg.sender];
        if (p.payout == address(0)) revert NoPlan(agentId, msg.sender);
        _checkPayout(agentId, payout);
        p.payout = payout;
        emit PayoutSet(agentId, msg.sender, payout);
    }

    /// @notice Record the agent's owner now and write the pot down if the box holds less. Anyone; never halted.
    function sync(uint256 agentId) external nonReentrant returns (uint256 epoch) {
        _writeDown(agentId);
        return _observe(agentId).epoch;
    }

    // ---------------------------------------------------------------------------------------------
    // Poke, settle, rescue
    // ---------------------------------------------------------------------------------------------

    /// @notice Split new income under the current owner's plan, repay that owner's loans whose window is open, and
    ///         release any excess. `openLoans`: every open loan of the agent, ids strictly rising. Anyone may call.
    function poke(uint256 agentId, uint256[] calldata openLoans)
        external
        nonReentrant
        whenNotHalted
        returns (uint256 arrived, uint256 put, uint256 forwarded, uint256 released)
    {
        Seen memory s = _observe(agentId);
        address owner_ = s.owner;
        Plan memory p = planOf[agentId][owner_];
        if (!p.on || p.epoch != s.epoch) revert NoPlan(agentId, owner_);
        (Item[] memory items, uint256 need) = _scan(agentId, owner_, p.capPerLoan, openLoans);
        IncomeBox box = _box(agentId);
        (arrived, put, released) = _split(agentId, owner_, p.shareBps, need);
        forwarded = arrived - put;

        _repayReady(agentId, owner_, p.early, items, box);
        if (forwarded + released != 0) box.move(usdg, p.payout, forwarded + released);
        emit Poked(agentId, owner_, arrived, put, forwarded, released, p.payout);
    }

    /// @notice For one owner (a former owner, or one that left): repay its loans whose window is open from its
    ///         set-aside (skipped while halted), then release what exceeds its remaining loans' dues to its payout.
    ///         Anyone may call. Returns what was released.
    function settle(uint256 agentId, address owner_, uint256[] calldata openLoans)
        external
        nonReentrant
        returns (uint256 released)
    {
        Plan memory p = planOf[agentId][owner_];
        if (p.payout == address(0)) revert NoPlan(agentId, owner_);
        (Item[] memory items, uint256 need) = _scan(agentId, owner_, p.capPerLoan, openLoans);
        IncomeBox box = _box(agentId);
        _writeDown(agentId);
        if (!isHalted()) need -= _repayReady(agentId, owner_, p.early, items, box);
        uint256 held = _valueOf(potOf[agentId], stakeOf[agentId][owner_]);
        if (held > need) {
            released = held - need;
            _take(agentId, owner_, released, held);
            box.move(usdg, p.payout, released);
            emit Released(agentId, owner_, released, p.payout);
        }
    }

    /// @notice The agent's registry owner takes any token other than USDG out of the box, to itself.
    function rescue(uint256 agentId, IERC20 token) external nonReentrant returns (uint256 amount) {
        if (address(token) == address(usdg)) revert NotRescuable(address(token));
        if (_observe(agentId).owner != msg.sender) revert NotAgentOwner(agentId, msg.sender);
        IncomeBox box = _box(agentId);
        amount = token.balanceOf(address(box));
        box.move(token, msg.sender, amount);
        emit Rescued(agentId, address(token), msg.sender, amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    /// @notice What is set aside in the agent's box for `owner_` (after any pending write-down).
    function setAsideOf(uint256 agentId, address owner_) public view returns (uint256) {
        (Pot memory p,) = _potNow(agentId);
        return _valueOf(p, stakeOf[agentId][owner_]);
    }

    /// @notice What is set aside in the box for every owner together (after any pending write-down).
    function setAsideTotal(uint256 agentId) external view returns (uint256) {
        (Pot memory p,) = _potNow(agentId);
        return p.value;
    }

    /// @notice The box, its money and the current owner's plan. Never reverts.
    function summary(uint256 agentId) external view returns (Summary memory v) {
        v.box = boxOf(agentId);
        v.deployed = v.box.code.length != 0;
        (Pot memory p, uint256 bal) = _potNow(agentId);
        v.balance = bal;
        v.setAsideTotal = p.value;
        v.unswept = bal - p.value;
        try registry.ownerOf(agentId) returns (address o) {
            v.owner = o;
        } catch {
            return v;
        }
        Seen memory s = seen[agentId];
        v.epoch = v.owner == s.owner ? s.epoch : s.epoch + 1;
        v.plan = planOf[agentId][v.owner];
        v.planOn = v.plan.on && v.plan.epoch == v.epoch;
        v.setAside = _valueOf(p, stakeOf[agentId][v.owner]);
    }

    /// @notice When an open loan's repay window opens for its owner's plan (0 if not open).
    function opensAt(uint256 loanId) external view returns (uint256) {
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) return 0;
        bool early = planOf[ln.agentId][ln.borrowerOwner].early;
        return _opens(ln.startAt, ln.dueAt, early);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: loans
    // ---------------------------------------------------------------------------------------------

    /// @dev The split, written to the pot: after any write-down, new money is the box balance beyond the pot. If the
    ///      owner already holds more than its loans need, the excess is released; otherwise its share of the new money
    ///      (rounded up, at most the missing need) is set aside.
    function _split(uint256 agentId, address owner_, uint256 shareBps, uint256 need)
        internal
        returns (uint256 arrived, uint256 put, uint256 released)
    {
        (uint256 bal, uint256 value) = _writeDown(agentId);
        arrived = bal - value;
        uint256 held = _valueOf(potOf[agentId], stakeOf[agentId][owner_]);
        if (held > need) {
            released = held - need;
            _take(agentId, owner_, released, held);
        } else {
            put = Math.mulDiv(arrived, shareBps, BPS, Math.Rounding.Ceil);
            if (put > need - held) put = need - held;
            _put(agentId, owner_, put);
        }
    }

    /// @dev Check `list` is exactly the agent's open loans (count, strictly rising ids, each open and of this agent).
    ///      Returns `owner_`'s loans owing at most `cap`, sorted earliest due first (lower id first on a tie), and the
    ///      sum of their dues.
    function _scan(uint256 agentId, address owner_, uint256 cap, uint256[] calldata list)
        internal
        view
        returns (Item[] memory items, uint256 need)
    {
        uint256 open = pool.agentRecord(agentId).openLoans;
        if (open > MAX_LOANS) revert TooManyLoans(agentId, open);
        if (list.length != open) revert WrongLoanCount(agentId, list.length, open);
        items = new Item[](list.length);
        uint256 n;
        uint256 last;
        for (uint256 i; i < list.length; ++i) {
            uint256 id = list[i];
            if (i != 0 && id <= last) revert BadLoanList(id);
            last = id;
            Loan memory ln = pool.loans(id);
            if (ln.status != LoanStatus.Open || ln.agentId != agentId) revert BadLoanList(id);
            uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
            if (ln.borrowerOwner != owner_ || due > cap) continue;
            need += due;
            // insertion by (dueAt, id); ids arrive rising, so equal due times keep id order
            uint256 j = n;
            while (j != 0 && items[j - 1].dueAt > ln.dueAt) {
                items[j] = items[j - 1];
                --j;
            }
            items[j] = Item({loanId: id, due: due, startAt: ln.startAt, dueAt: ln.dueAt});
            ++n;
        }
        assembly ("memory-safe") {
            mstore(items, n)
        }
    }

    /// @dev Repay, in order, the loans whose window is open while the owner's set-aside covers them; stop at the first
    ///      open-window loan it cannot cover, so a later loan never takes an earlier one's money. Returns the dues
    ///      repaid.
    function _repayReady(uint256 agentId, address owner_, bool early, Item[] memory items, IncomeBox box)
        internal
        returns (uint256 paid)
    {
        for (uint256 i; i < items.length; ++i) {
            Item memory it = items[i];
            if (block.timestamp < _opens(it.startAt, it.dueAt, early)) continue;
            uint256 held = _valueOf(potOf[agentId], stakeOf[agentId][owner_]);
            if (held < it.due) break;
            _take(agentId, owner_, it.due, held);
            paid += it.due;
            box.move(usdg, address(this), it.due);
            usdg.forceApprove(address(pool), it.due);
            pool.repay(it.loanId, agentId, it.due);
            emit IncomeRepaid(it.loanId, agentId, owner_, it.due);
        }
    }

    function _opens(uint256 startAt, uint256 dueAt, bool early) internal view returns (uint256) {
        if (early) return startAt + RepayWindow.MIN_AGE;
        return RepayWindow.opensAt(startAt, dueAt, window, pool.getParams().minScoreTerm);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: box, owner, payout
    // ---------------------------------------------------------------------------------------------

    function _box(uint256 agentId) internal returns (IncomeBox box) {
        box = IncomeBox(boxOf(agentId));
        if (address(box).code.length == 0) {
            box = new IncomeBox{salt: bytes32(agentId)}();
            isBox[address(box)] = true;
            emit BoxCreated(agentId, address(box));
        }
    }

    /// @dev Record the registry owner now; a change starts a new epoch. Reverts when the registry fails.
    function _observe(uint256 agentId) internal returns (Seen memory s) {
        address o = registry.ownerOf(agentId);
        s = seen[agentId];
        if (s.owner != o) {
            s.owner = o;
            s.epoch += 1;
            seen[agentId] = s;
            emit OwnerSeen(agentId, o, s.epoch);
        }
    }

    /// @dev A payout may be any address but zero, this router, the pool, USDG, a box of this router, or the agent's
    ///      own box (deployed or not).
    function _checkPayout(uint256 agentId, address payout) internal view {
        if (
            payout == address(0) || payout == address(this) || payout == address(pool) || payout == address(usdg)
                || isBox[payout] || payout == boxOf(agentId)
        ) revert BadPayout(payout);
    }

    // ---------------------------------------------------------------------------------------------
    // Internal: the pot
    // ---------------------------------------------------------------------------------------------

    /// @dev The pot as the next write will leave it (written down to the box balance, or voided), and the balance.
    function _potNow(uint256 agentId) internal view returns (Pot memory p, uint256 bal) {
        p = potOf[agentId];
        bal = usdg.balanceOf(boxOf(agentId));
        if (bal < p.value) {
            if (bal == 0 || uint256(p.shares) / bal > MAX_SHARES_PER_UNIT) {
                p.value = 0;
                p.shares = 0;
                p.gen += 1;
            } else {
                p.value = bal;
            }
        }
    }

    /// @dev Apply a pending write-down. Returns the box balance and the pot's value after it.
    function _writeDown(uint256 agentId) internal returns (uint256 bal, uint256 value) {
        uint256 before = potOf[agentId].value;
        Pot memory p;
        (p, bal) = _potNow(agentId);
        value = p.value;
        if (value != before) {
            potOf[agentId] = p;
            emit WrittenDown(agentId, before, value);
        }
    }

    function _valueOf(Pot memory p, Stake memory st) internal pure returns (uint256) {
        if (st.gen != p.gen || p.shares == 0) return 0;
        return Math.mulDiv(st.shares, p.value, p.shares);
    }

    /// @dev Add `amount` to `owner_`'s part: shares at the pot's price, rounded up, so its value grows by at least
    ///      `amount`.
    function _put(uint256 agentId, address owner_, uint256 amount) internal {
        if (amount == 0) return;
        Pot storage p = potOf[agentId];
        if (p.value == 0 && p.shares != 0) {
            // only rounding dust can leave shares on an empty pot: start a fresh generation
            p.shares = 0;
            p.gen += 1;
        }
        Stake storage st = stakeOf[agentId][owner_];
        if (st.gen != p.gen) {
            st.shares = 0;
            st.gen = p.gen;
        }
        uint256 minted = p.shares == 0 ? amount * SCALE : Math.mulDiv(amount, p.shares, p.value, Math.Rounding.Ceil);
        uint192 m = minted.toUint192();
        st.shares += m;
        p.shares += m;
        p.value += amount;
    }

    /// @dev Remove `amount` of `owner_`'s part (worth `held`): all its shares when it takes everything, else shares
    ///      rounded up, so the owner pays its own rounding. The last shares out leave the pot empty.
    function _take(uint256 agentId, address owner_, uint256 amount, uint256 held) internal {
        if (amount == 0) return;
        Pot storage p = potOf[agentId];
        Stake storage st = stakeOf[agentId][owner_];
        uint192 burn =
            amount == held ? st.shares : Math.mulDiv(amount, p.shares, p.value, Math.Rounding.Ceil).toUint192();
        st.shares -= burn;
        p.shares -= burn;
        p.value = p.shares == 0 ? 0 : p.value - amount;
    }
}
