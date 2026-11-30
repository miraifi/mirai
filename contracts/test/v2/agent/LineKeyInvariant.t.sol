// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {LineKey} from "../../../src/v2/agent/LineKey.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan, LoanStatus} from "../../../src/MiraiTypes.sol";
import {FreezableUSDG} from "./mocks/FreezableUSDG.sol";

/// @notice Random draws (by the holder, a rotated holder and strangers), recipients, terms, time and holder rotations.
contract LineKeyHandler is Test {
    uint256 public constant PER_LOAN = 50e6;
    uint256 public constant PER_DAY = 120e6;

    MiraiPool internal pool;
    LineKey internal key;
    FreezableUSDG internal usdg;
    uint256 internal agent;
    address internal owner_;
    address public holder;
    address[3] internal recipients;

    uint256[] public drawAt;
    uint256[] public drawAmount;
    uint256[] public loanIds;
    uint256 public violations;
    uint256 public draws;

    constructor(MiraiPool pool_, LineKey key_, FreezableUSDG usdg_, uint256 agent_, address owner__, address holder_) {
        pool = pool_;
        key = key_;
        usdg = usdg_;
        agent = agent_;
        owner_ = owner__;
        holder = holder_;
        recipients = [address(0xA1), address(0xA2), address(0xBAD)]; // the last is never allowed
    }

    function draw(uint256 amount, uint256 recipientSeed, uint256 term, uint256 callerSeed) external {
        amount = bound(amount, 4e6, 56e6);
        term = bound(term, 20 hours, 15 days);
        address to = recipients[recipientSeed % 7 == 0 ? 2 : recipientSeed % 2];
        address caller = callerSeed % 8 == 0 ? address(0xBEEF) : holder;
        uint256 before = usdg.balanceOf(to);
        vm.prank(caller);
        try key.draw(agent, amount, uint64(term), to, type(uint256).max, 0) returns (uint256 id) {
            draws += 1;
            loanIds.push(id);
            drawAt.push(block.timestamp);
            drawAmount.push(amount);
            if (caller != holder || to == address(0xBAD)) violations += 1;
            if (amount > PER_LOAN || term < 1 days || term > 14 days) violations += 1;
            if (usdg.balanceOf(to) - before != amount) violations += 1;
            _checkWindows();
        } catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 10 hours));
    }

    /// @dev The owner rotates the holder in place: the window must carry over.
    function rotate(uint256 seed) external {
        address next = address(uint160(0x7000 + seed % 1000));
        if (next == holder) return;
        LineKey.Config memory c = key.keyOf(agent).cfg;
        c.holder = next;
        vm.prank(owner_);
        try key.configure(agent, c, new address[](0)) {
            holder = next;
        } catch {}
    }

    function repay(uint256 seed) external {
        if (loanIds.length == 0) return;
        uint256 id = loanIds[seed % loanIds.length];
        Loan memory ln = pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        usdg.mint(address(this), due);
        usdg.approve(address(pool), due);
        pool.repay(id, agent, due);
    }

    /// @dev The newest draw, with every draw of the 24 hours before it, fits the daily cap; so does its UTC day.
    function _checkWindows() internal {
        uint256 n = drawAt.length;
        uint256 t = drawAt[n - 1];
        uint256 trailing;
        uint256 sameDay;
        for (uint256 i; i < n; ++i) {
            if (drawAt[i] + 1 days > t) trailing += drawAmount[i];
            if (drawAt[i] / 1 days == t / 1 days) sameDay += drawAmount[i];
        }
        if (trailing > PER_DAY || sameDay > PER_DAY) violations += 1;
    }
}

contract LineKeyInvariantTest is AgentTestBase {
    /// @dev Shown with -vv: how much each run exercised.
    function afterInvariant() public {
        console2.log("draws", handler.draws());
    }

    LineKeyHandler internal handler;
    uint256 internal agent;

    function setUp() public override {
        super.setUp();
        agent = _agentWithLine(alicePk, 20_000 * USD);
        address holder = makeAddr("holder");
        vm.prank(alice);
        pool.setOperator(agent, address(lineKey), true);
        address[] memory allow = new address[](2);
        allow[0] = address(0xA1);
        allow[1] = address(0xA2);
        vm.prank(alice);
        lineKey.configure(
            agent,
            LineKey.Config({
                holder: holder,
                expiry: uint64(block.timestamp + 365 days),
                minTerm: uint32(1 days),
                maxTerm: uint32(14 days),
                maxFeeBps: 1_000,
                perLoan: uint96(50 * USD),
                perDay: uint96(120 * USD)
            }),
            allow
        );
        handler = new LineKeyHandler(pool, lineKey, usdg, agent, alice, holder);
        targetContract(address(handler));
    }

    function invariant_neverExceedsTheCaps() public view {
        assertEq(handler.violations(), 0);
        (uint256 sum,,) = lineKey.drawnInWindow(agent);
        assertLe(sum, 120 * USD);
        assertLe(lineKey.drawnToday(agent), 120 * USD);
    }

    function invariant_holdsNothing() public view {
        assertEq(usdg.balanceOf(address(lineKey)), 0);
    }
}
