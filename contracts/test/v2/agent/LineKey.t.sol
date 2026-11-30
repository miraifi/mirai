// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {AgentTestBase} from "./AgentTestBase.sol";
import {LineKey} from "../../../src/v2/agent/LineKey.sol";
import {IMiraiAgentPool} from "../../../src/v2/agent/interfaces/IMiraiAgentPool.sol";
import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Loan} from "../../../src/MiraiTypes.sol";

contract LineKeyTest is AgentTestBase {
    uint256 internal agent;
    address internal holder = makeAddr("agentHotKey");
    address internal merchant = makeAddr("merchant");
    address internal merchant2 = makeAddr("merchant2");

    function setUp() public override {
        super.setUp();
        agent = _agentWithLine(alicePk, 5_000 * USD);
        vm.prank(alice);
        pool.setOperator(agent, address(lineKey), true);
        _configure(_cfg(), _addrs1(merchant));
    }

    // ---------------------------------------------------------------------------------------------
    // configure
    // ---------------------------------------------------------------------------------------------

    function test_configure_onlyTheOwner_andSaneTerms() public {
        LineKey.Config memory c = _cfg();
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LineKey.NotAgentOwner.selector, agent, bob));
        lineKey.configure(agent, c, _addrs1(merchant));

        LineKey.Config memory bad = c;
        bad.perDay = c.perLoan - 1;
        _expectBadConfig(bad);
        bad = c;
        bad.perLoan = 0;
        _expectBadConfig(bad);
        bad = c;
        bad.expiry = uint64(block.timestamp);
        _expectBadConfig(bad);
        bad = c;
        bad.expiry = uint64(block.timestamp + 366 days);
        _expectBadConfig(bad);
        bad = c;
        bad.minTerm = 0;
        _expectBadConfig(bad);
        bad = c;
        bad.minTerm = bad.maxTerm + 1;
        _expectBadConfig(bad);
        bad = c;
        bad.maxFeeBps = 10_001;
        _expectBadConfig(bad);
        bad = c;
        bad.maxFeeBps = 0; // the pool's fee is never zero: such a key could never draw
        _expectBadConfig(bad);

        LineKey.Key memory k = lineKey.keyOf(agent);
        assertEq(k.owner, alice);
        assertEq(k.gen, 1);
        assertEq(k.cfg.holder, holder);
    }

    /// @dev A key only bounds the holder if the holder has no direct way to borrow.
    function test_configure_refusesAHolderThatCanBorrowDirectly() public {
        LineKey.Config memory c = _cfg();
        c.holder = alice;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LineKey.HolderCanBorrowDirectly.selector, alice));
        lineKey.configure(agent, c, _addrs1(merchant));

        address declared = makeAddr("declaredWallet");
        _setWallet(alice, agent, declared);
        c.holder = declared;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LineKey.HolderCanBorrowDirectly.selector, declared));
        lineKey.configure(agent, c, _addrs1(merchant));

        address op = makeAddr("operator");
        vm.prank(alice);
        pool.setOperator(agent, op, true);
        c.holder = op;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LineKey.HolderCanBorrowDirectly.selector, op));
        lineKey.configure(agent, c, _addrs1(merchant));
    }

    function test_setRecipient_addRemove_andBadOnes() public {
        vm.startPrank(alice);
        lineKey.setRecipient(agent, merchant2, true);
        assertTrue(lineKey.isRecipient(agent, merchant2));
        assertEq(lineKey.recipientsOf(agent).length, 2);
        lineKey.setRecipient(agent, merchant2, false);
        assertFalse(lineKey.isRecipient(agent, merchant2));
        assertEq(lineKey.recipientsOf(agent).length, 1);
        vm.expectRevert(abi.encodeWithSelector(LineKey.BadRecipient.selector, address(0)));
        lineKey.setRecipient(agent, address(0), true);
        vm.expectRevert(abi.encodeWithSelector(LineKey.BadRecipient.selector, address(pool)));
        lineKey.setRecipient(agent, address(pool), true);
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LineKey.NotAgentOwner.selector, agent, bob));
        lineKey.setRecipient(agent, merchant2, true);
    }

    function test_setRecipient_atMost32() public {
        vm.startPrank(alice);
        for (uint256 i = 1; i < 32; ++i) {
            lineKey.setRecipient(agent, address(uint160(0x1000 + i)), true);
        }
        vm.expectRevert(LineKey.TooManyRecipients.selector);
        lineKey.setRecipient(agent, address(0x9999), true);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------------------------------------
    // draw
    // ---------------------------------------------------------------------------------------------

    function test_draw_paysTheRecipientStraightFromThePool_asALoanOfTheAgent() public {
        uint256 poolBefore = usdg.balanceOf(address(pool));
        vm.expectEmit(true, true, true, false, address(lineKey));
        emit LineKey.KeyDraw(agent, merchant, bytes32("inv-1"), 40 * USD, 1, 7 days, holder, 1);
        uint256 loanId = _draw(40 * USD, 7 days, merchant, bytes32("inv-1"));

        assertEq(usdg.balanceOf(merchant), 40 * USD);
        assertEq(poolBefore - usdg.balanceOf(address(pool)), 40 * USD);
        assertEq(usdg.balanceOf(address(lineKey)), 0);
        assertEq(usdg.balanceOf(holder), 0);
        Loan memory ln = pool.loans(loanId);
        assertEq(ln.agentId, agent);
        assertEq(ln.borrowerOwner, alice);
        assertEq(ln.principal, 40 * USD);
        assertEq(ln.term, 7 days);
        (uint256 sum, uint256 count,) = lineKey.drawnInWindow(agent);
        assertEq(sum, 40 * USD);
        assertEq(count, 1);
        assertEq(lineKey.drawnToday(agent), 40 * USD);
    }

    function test_draw_refusals() public {
        _expectRefused(LineKey.Reason.NotHolder);
        vm.prank(bob);
        lineKey.draw(agent, 10 * USD, 7 days, merchant, type(uint256).max, 0);

        _expectRefused(LineKey.Reason.RecipientNotAllowed);
        _drawAs(holder, 10 * USD, 7 days, merchant2, 0);
        _expectRefused(LineKey.Reason.OverPerLoan);
        _drawAs(holder, 51 * USD, 7 days, merchant, 0);
        _expectRefused(LineKey.Reason.TermNotAllowed);
        _drawAs(holder, 10 * USD, 12 hours, merchant, 0);
        _expectRefused(LineKey.Reason.TermNotAllowed);
        _drawAs(holder, 10 * USD, 15 days, merchant, 0);
        _expectRefused(LineKey.Reason.ZeroAmount);
        _drawAs(holder, 0, 7 days, merchant, 0);

        vm.warp(lineKey.keyOf(agent).cfg.expiry);
        _expectRefused(LineKey.Reason.Expired);
        _drawAs(holder, 10 * USD, 7 days, merchant, 0);
    }

    function test_draw_refIsPaidOncePerRecipient() public {
        vm.prank(alice);
        lineKey.setRecipient(agent, merchant2, true);
        _draw(10 * USD, 7 days, merchant, bytes32("job-7"));
        _expectRefused(LineKey.Reason.RefUsed);
        _drawAs(holder, 10 * USD, 7 days, merchant, bytes32("job-7"));
        _draw(10 * USD, 7 days, merchant2, bytes32("job-7"));
        // a zero ref is never recorded
        _draw(10 * USD, 7 days, merchant, 0);
        _draw(10 * USD, 7 days, merchant, 0);
    }

    /// @dev The cap is a trailing 24 hours: a leaked key cannot take one day's cap at 23:59 and another at 00:00.
    function test_perDay_isTrailing_noDoubleCapAcrossMidnight() public {
        uint256 midnight = (block.timestamp / 1 days + 1) * 1 days;
        vm.warp(midnight - 60);
        _draw(50 * USD, 7 days, merchant, 0);
        _draw(50 * USD, 7 days, merchant, 0);
        _draw(20 * USD, 7 days, merchant, 0); // 120 = perDay
        vm.warp(midnight + 30);
        assertEq(lineKey.drawnToday(agent), 0); // a new UTC day
        assertEq(lineKey.maxDrawNow(agent), 0);
        _expectRefused(LineKey.Reason.OverPerDay);
        _drawAs(holder, 5 * USD, 7 days, merchant, 0);

        (,, uint256 nextFree) = lineKey.drawnInWindow(agent);
        assertEq(nextFree, midnight - 60 + 1 days);
        vm.warp(nextFree);
        assertEq(lineKey.maxDrawNow(agent), 50 * USD);
        _draw(50 * USD, 7 days, merchant, 0);
        assertEq(lineKey.drawnToday(agent), 50 * USD);
        assertEq(lineKey.drawnOnDay(agent, 1, (midnight - 60) / 1 days), 120 * USD);
    }

    function test_draw_poolRefusal_usesNoRoom() public {
        // under the pool's 5 USDG minimum: the key allows it, the pool refuses, nothing is counted
        vm.prank(holder);
        vm.expectRevert(MiraiPool.LoanOutOfBounds.selector);
        lineKey.draw(agent, 1 * USD, 7 days, merchant, type(uint256).max, bytes32("r"));
        (uint256 sum, uint256 count,) = lineKey.drawnInWindow(agent);
        assertEq(sum, 0);
        assertEq(count, 0);
        assertFalse(lineKey.refUsed(agent, merchant, bytes32("r")));

        vm.prank(admin);
        pool.pause();
        vm.prank(holder);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        lineKey.draw(agent, 10 * USD, 7 days, merchant, type(uint256).max, 0);
        (sum,,) = lineKey.drawnInWindow(agent);
        assertEq(sum, 0);
    }

    function test_draw_feeLimitIsTheLowerOfCallerAndKey() public {
        LineKey.Config memory c = _cfg();
        c.maxFeeBps = 10; // 0.1%; 14 days at 1% per 30 days is ~0.47%
        _configure(c, new address[](0));
        vm.prank(holder);
        vm.expectRevert(MiraiPool.FeeTooHigh.selector);
        lineKey.draw(agent, 40 * USD, 14 days, merchant, type(uint256).max, 0);
        // 1 day is ~0.034%: fine under 0.1%, but not under a caller limit of 0
        vm.prank(holder);
        vm.expectRevert(MiraiPool.FeeTooHigh.selector);
        lineKey.draw(agent, 40 * USD, 1 days, merchant, 0, 0);
        _draw(40 * USD, 1 days, merchant, 0);
    }

    function test_draw_withoutThePoolOperator_isRefusedByThePool() public {
        vm.prank(alice);
        pool.setOperator(agent, address(lineKey), false);
        assertFalse(lineKey.isActive(agent));
        vm.prank(holder);
        vm.expectRevert(MiraiPool.NotAuthorized.selector);
        lineKey.draw(agent, 10 * USD, 7 days, merchant, type(uint256).max, 0);
    }

    function test_tooManyDrawsInOneWindow() public {
        LineKey.Config memory c = _cfg();
        c.perDay = uint96(1_000 * USD);
        _configure(c, new address[](0));
        for (uint256 i; i < 32; ++i) {
            _draw(5 * USD, 7 days, merchant, 0);
        }
        _expectRefused(LineKey.Reason.TooManyDraws);
        _drawAs(holder, 5 * USD, 7 days, merchant, 0);
        vm.warp(block.timestamp + 1 days);
        _draw(5 * USD, 7 days, merchant, 0);
        (, uint256 count,) = lineKey.drawnInWindow(agent);
        assertEq(count, 1);
    }

    // ---------------------------------------------------------------------------------------------
    // reconfigure, revoke, change of hands
    // ---------------------------------------------------------------------------------------------

    function test_reconfigure_inPlace_keepsTheWindow() public {
        _draw(50 * USD, 7 days, merchant, 0);
        _draw(50 * USD, 7 days, merchant, 0);
        LineKey.Config memory c = _cfg();
        address newHolder = makeAddr("rotatedKey");
        c.holder = newHolder;
        _configure(c, new address[](0));
        assertEq(lineKey.keyOf(agent).gen, 1);
        _expectRefused(LineKey.Reason.OverPerDay);
        _drawAs(newHolder, 25 * USD, 7 days, merchant, 0);
        _drawAs(newHolder, 20 * USD, 7 days, merchant, 0);
        _expectRefused(LineKey.Reason.NotHolder);
        _drawAs(holder, 5 * USD, 7 days, merchant, 0);
    }

    function test_revoke_byOwnerAnyTime_newGenerationStartsEmpty() public {
        _draw(50 * USD, 7 days, merchant, 0);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LineKey.CannotRevoke.selector, agent, bob));
        lineKey.revoke(agent);
        vm.prank(alice);
        lineKey.revoke(agent);
        _expectRefused(LineKey.Reason.NoKey);
        _drawAs(holder, 5 * USD, 7 days, merchant, 0);

        _configure(_cfg(), new address[](0));
        assertEq(lineKey.keyOf(agent).gen, 2);
        assertEq(lineKey.recipientsOf(agent).length, 0);
        (uint256 sum,,) = lineKey.drawnInWindow(agent);
        assertEq(sum, 0);
    }

    function test_changeOfHands_stopsTheKey_andAnyoneMayRevoke() public {
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        _expectRefused(LineKey.Reason.OwnerChanged);
        _drawAs(holder, 10 * USD, 7 days, merchant, 0);
        assertFalse(lineKey.isActive(agent));
        assertEq(lineKey.maxDrawNow(agent), 0);

        // alice can no longer change it
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LineKey.NotAgentOwner.selector, agent, alice));
        lineKey.setRecipient(agent, merchant2, true);

        // a stranger ends it for good
        vm.prank(keeper);
        lineKey.revoke(agent);
        assertEq(lineKey.keyOf(agent).owner, address(0));

        // bob's own key is a new generation
        vm.prank(bob);
        pool.setOperator(agent, address(lineKey), true);
        LineKey.Config memory c = _cfg();
        vm.prank(bob);
        lineKey.configure(agent, c, _addrs1(merchant2));
        assertEq(lineKey.keyOf(agent).gen, 2);
        _draw(10 * USD, 7 days, merchant2, 0);
    }

    function test_newOwnerConfigure_replacesAStaleKey() public {
        vm.prank(alice);
        registry.transferFrom(alice, bob, agent);
        vm.prank(bob);
        lineKey.configure(agent, _cfg(), new address[](0));
        LineKey.Key memory k = lineKey.keyOf(agent);
        assertEq(k.owner, bob);
        assertEq(k.gen, 2);
        assertFalse(lineKey.isRecipient(agent, merchant));
    }

    // ---------------------------------------------------------------------------------------------
    // fuzz
    // ---------------------------------------------------------------------------------------------

    /// @dev Any sequence of draws and waits: every successful draw fits its own cap and, with the draws of the 24
    ///      hours before it, the daily cap; every UTC day stays under the daily cap too.
    function testFuzz_draws_neverExceedTheCaps(uint256[12] memory amounts, uint256[12] memory gaps) public {
        uint256[] memory at = new uint256[](12);
        uint256[] memory amt = new uint256[](12);
        uint256 n;
        for (uint256 i; i < 12; ++i) {
            vm.warp(block.timestamp + bound(gaps[i], 0, 10 hours));
            uint256 a = bound(amounts[i], 5 * USD, 60 * USD);
            vm.prank(holder);
            try lineKey.draw(agent, a, 7 days, merchant, type(uint256).max, 0) {
                at[n] = block.timestamp;
                amt[n] = a;
                ++n;
            } catch {}
        }
        for (uint256 i; i < n; ++i) {
            assertLe(amt[i], 50 * USD);
            uint256 trailing;
            uint256 sameDay;
            for (uint256 j; j <= i; ++j) {
                if (at[j] + 1 days > at[i]) trailing += amt[j];
            }
            for (uint256 j; j < n; ++j) {
                if (at[j] / 1 days == at[i] / 1 days) sameDay += amt[j];
            }
            assertLe(trailing, 120 * USD);
            assertLe(sameDay, 120 * USD);
        }
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    function _cfg() internal view returns (LineKey.Config memory) {
        return LineKey.Config({
            holder: holder,
            expiry: uint64(block.timestamp + 30 days),
            minTerm: uint32(1 days),
            maxTerm: uint32(14 days),
            maxFeeBps: 200,
            perLoan: uint96(50 * USD),
            perDay: uint96(120 * USD)
        });
    }

    function _configure(LineKey.Config memory c, address[] memory allow) internal {
        vm.prank(alice);
        lineKey.configure(agent, c, allow);
    }

    function _expectBadConfig(LineKey.Config memory c) internal {
        vm.prank(alice);
        vm.expectRevert(LineKey.BadConfig.selector);
        lineKey.configure(agent, c, new address[](0));
    }

    function _expectRefused(LineKey.Reason r) internal {
        vm.expectRevert(abi.encodeWithSelector(LineKey.Refused.selector, r));
    }

    function _draw(uint256 amount, uint256 term, address to, bytes32 ref) internal returns (uint256) {
        return _drawAs(holder, amount, term, to, ref);
    }

    function _drawAs(address who, uint256 amount, uint256 term, address to, bytes32 ref) internal returns (uint256) {
        vm.prank(who);
        return lineKey.draw(agent, amount, uint64(term), to, type(uint256).max, ref);
    }
}
