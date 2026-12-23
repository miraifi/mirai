// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiTestBase} from "../utils/MiraiTestBase.sol";
import {MockStockToken} from "../mocks/MockStockToken.sol";
import {MockFeed} from "../mocks/MockFeed.sol";
import {MiraiPool} from "../../src/MiraiPool.sol";
import {StockVault3} from "../../src/v3/StockVault3.sol";
import {TokenStatus, Position, VaultRules, StockStop} from "../../src/v3/StockTypes.sol";
import {SponsorBase} from "../../src/base/SponsorBase.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";
import {Consent, Loan, LoanStatus} from "../../src/MiraiTypes.sol";

contract StockVault3Test is MiraiTestBase {
    uint32 constant TERM = 14 days;
    StockVault3 vault;
    MockStockToken tok;
    MockFeed feed;
    uint256 vaultId;
    uint256 id;
    Consent none;

    function setUp() public override {
        super.setUp();
        tok = new MockStockToken();
        feed = new MockFeed(8, 100e8);
        vault = _newVault();
        vm.startPrank(admin);
        vaultId = vault.registerIdentity();
        vault.setPayout(safe);
        vault.listToken(address(tok), IAggregatorV3(address(feed)), 5000, TokenStatus.Open, uint64(1_000 * USD));
        vm.stopPrank();
        _mint(address(this), 3_000 * USD);
        usdg.approve(address(vault), 3_000 * USD);
        vault.fund(3_000 * USD);
        id = _agent(alicePk);
    }

    /// @dev The vault under test. StockVault3Fix.t.sol runs the same tests against the fixed copy.
    function _newVault() internal virtual returns (StockVault3) {
        return new StockVault3(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), stockTreasury, admin
        );
    }

    function _agent(uint256 pk) internal returns (uint256 a) {
        address who = vm.addr(pk);
        a = _register(who);
        tok.mint(who, 100e18);
        vm.startPrank(who);
        tok.approve(address(vault), type(uint256).max);
        pool.setOperator(a, address(vault), true);
        vm.stopPrank();
    }

    function _lock(uint256 pk, uint256 a, uint256 amount) internal {
        (Consent memory c, bytes memory sig) = _consent(pk, a, vaultId, 0);
        vm.prank(vm.addr(pk));
        vault.deposit(a, address(tok), amount, c, sig);
    }

    function _draw(address who, uint256 a, uint256 amount, uint32 term) internal returns (uint256 loanId) {
        vm.prank(who);
        loanId = vault.draw(a, amount, term, who, type(uint256).max);
    }

    function _limitOf(uint256 a) internal view returns (uint256 available, StockStop why) {
        (available, why,) = vault.drawable(a);
    }

    function _why(uint256 a, StockStop want) internal view {
        (, StockStop why) = _limitOf(a);
        assertEq(uint8(why), uint8(want));
    }

    /// @dev Pass time with a feed round every day.
    function _passDays(uint256 d) internal {
        (, int256 answer,,,) = feed.latestRoundData();
        for (uint256 i; i < d; ++i) {
            skip(1 days);
            feed.setPrice(answer);
        }
    }

    function _sound() internal view {
        assertEq(pool.sponsorInfo(vaultId).maxTerm, 1, "lock");
        assertEq(pool.sponsorInfo(vaultId).hook, address(vault), "hook");
    }

    function test_deposit_drawOnlyThroughTheVault() public {
        _lock(alicePk, id, 4e18); // $400 -> $200
        assertEq(pool.lines(id).delegatedIn, 200 * USD);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(id, 100 * USD, 14 days, alice, type(uint256).max);
        uint256 loanId = _draw(alice, id, 100 * USD, TERM);
        assertEq(usdg.balanceOf(alice), 100 * USD);
        assertEq(vault.outOf(address(tok)), 100 * USD);
        vm.prank(alice);
        vm.expectRevert(MiraiPool.TermOutOfBounds.selector);
        pool.borrow(id, 5 * USD, 1 days, alice, type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.close(id);
        _repay(alice, loanId);
        vm.prank(alice);
        vault.close(id);
        assertEq(tok.balanceOf(alice), 100e18);
        assertEq(vault.outOf(address(tok)), 0);
        assertEq(vault.repaidVolume(), 100 * USD);
        _sound();
    }

    function test_deposit_needsApproval() public {
        vm.prank(alice);
        pool.setOperator(id, address(vault), false);
        (Consent memory c, bytes memory sig) = _consent(alicePk, id, vaultId, 0);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StockVault3.CannotDraw.selector, StockStop.NotApproved));
        vault.deposit(id, address(tok), 4e18, c, sig);
    }

    function test_deposit_topUp_raise_andLineCap() public {
        _lock(alicePk, id, 4e18);
        vm.prank(alice);
        vault.deposit(id, address(tok), 1e18, none, "");
        assertEq(pool.lines(id).delegatedIn, 250 * USD);
        vm.prank(alice);
        vault.deposit(id, address(tok), 20e18, none, "");
        assertEq(pool.lines(id).delegatedIn, 500 * USD);
        vm.prank(alice);
        vm.expectRevert(StockVault3.NothingToDo.selector);
        vault.raise(id);
        vm.prank(bob);
        vm.expectRevert(StockVault3.NotAllowed.selector);
        vault.raise(id);
    }

    function test_deposit_weekCap() public {
        _lock(alicePk, id, 20e18);
        uint256 b = _agent(bobPk);
        _lock(bobPk, b, 20e18);
        uint256 c = _agent(carolPk);
        (Consent memory cs, bytes memory sig) = _consent(carolPk, c, vaultId, 0);
        vm.prank(carol);
        vm.expectRevert(StockVault3.LineTooSmall.selector);
        vault.deposit(c, address(tok), 20e18, cs, sig);
    }

    /// @dev The hole of the second version: the line stays, the price falls, the user borrows anyway.
    function test_draw_priceFellSinceTheDeposit() public {
        _lock(alicePk, id, 4e18);
        // down 9% a day for a week: $400 is now $207
        int256 p = 100e8;
        for (uint256 i; i < 7; ++i) {
            p = p * 91 / 100;
            skip(2 days);
            feed.setPrice(p);
        }
        (uint256 can, StockStop why) = _limitOf(id);
        assertEq(uint8(why), uint8(StockStop.None));
        assertApproxEqRel(can, 103 * USD, 0.01e18);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StockVault3.OverLimit.selector, can));
        vault.draw(id, 200 * USD, TERM, alice, type(uint256).max);
    }

    function test_draw_usesTheLowerOfTwoRounds() public {
        _lock(alicePk, id, 4e18);
        feed.setPrice(95e8);
        feed.setPrice(100e8);
        (uint256 can,) = _limitOf(id);
        assertEq(can, 190 * USD);
    }

    function test_draw_stopsOnOddPrices() public {
        _lock(alicePk, id, 4e18);
        feed.setPrice(111e8); // over 10% in one round
        _why(id, StockStop.Price);
        feed.setPrice(100e8);
        _why(id, StockStop.None);
        // up 28% in small steps within two weeks of the first price
        feed.setPrice(108e8);
        feed.setPrice(118e8);
        _why(id, StockStop.None);
        feed.setPrice(128e8);
        _why(id, StockStop.Price);
        // the price stays: after two weeks it is the new normal
        _passDays(15);
        _why(id, StockStop.None);
        // old
        skip(2 days + 1);
        _why(id, StockStop.Price);
    }

    function test_draw_stopsOnPausesAndSplits() public {
        _lock(alicePk, id, 4e18);
        tok.setPaused(true);
        _why(id, StockStop.Price);
        tok.setPaused(false);
        tok.setOraclePaused(true);
        _why(id, StockStop.Price);
        tok.setOraclePaused(false);
        tok.setMultiplier(1.01e18); // a dividend
        _why(id, StockStop.None);
        tok.setMultiplier(10.018e18); // ten for one
        _why(id, StockStop.Price);
        assertFalse(vault.canOpen(address(tok)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(StockVault3.CannotDraw.selector, StockStop.Price));
        vault.draw(id, 5 * USD, TERM, alice, type(uint256).max);
        // the timelock looks at it and lists the token again
        vm.prank(admin);
        vault.listToken(address(tok), IAggregatorV3(address(feed)), 5000, TokenStatus.Open, uint64(1_000 * USD));
        _why(id, StockStop.None);
        vm.prank(admin);
        vault.setTokenStatus(address(tok), TokenStatus.Hold);
        _why(id, StockStop.Price);
    }

    function test_draw_tokenCap() public {
        _lock(alicePk, id, 4e18);
        vm.prank(admin);
        vault.listToken(address(tok), IAggregatorV3(address(feed)), 5000, TokenStatus.Open, uint64(60 * USD));
        _draw(alice, id, 50 * USD, TERM);
        (uint256 can,) = _limitOf(id);
        assertEq(can, 10 * USD);
        _draw(alice, id, 10 * USD, TERM);
        _why(id, StockStop.TokenCap);
    }

    function test_draw_soldAgent_overdue_tooMany() public {
        _lock(alicePk, id, 4e18);
        uint256 a = _draw(alice, id, 10 * USD, 1 days);
        _draw(alice, id, 10 * USD, TERM);
        _draw(alice, id, 10 * USD, TERM);
        _why(id, StockStop.TooManyLoans);
        _passDays(2);
        _why(id, StockStop.Overdue);
        _repay(alice, a);
        _why(id, StockStop.None);
        vault.sync(id);
        assertEq(vault.outOf(address(tok)), 20 * USD);
        vm.prank(alice);
        registry.transferFrom(alice, bob, id);
        _why(id, StockStop.OwnerChanged);
    }

    function test_trim_idleLines() public {
        _lock(alicePk, id, 4e18);
        vm.expectRevert(StockVault3.TooEarly.selector);
        vault.trim(id);
        _passDays(7);
        vault.trim(id); // never drawn: seven days
        assertEq(pool.lines(id).delegatedIn, 5 * USD);
        assertEq(tok.balanceOf(address(vault)), 4e18);
        vm.prank(alice);
        vault.raise(id);
        assertEq(pool.lines(id).delegatedIn, 200 * USD);
        uint256 loanId = _draw(alice, id, 50 * USD, TERM);
        _repay(alice, loanId);
        _passDays(8);
        vm.expectRevert(StockVault3.TooEarly.selector);
        vault.trim(id);
        _passDays(23);
        vault.trim(id);
        assertEq(pool.lines(id).delegatedIn, 5 * USD);
    }

    function _default(uint256 loanId) internal {
        Loan memory ln = pool.loans(loanId);
        vm.warp(uint256(ln.defaultableAt) + 1);
        feed.setPrice(100e8);
        pool.markDefault(loanId);
    }

    function test_default_keeps120_returnsTheRest_andStopsLending() public {
        uint256 b = _agent(bobPk);
        _lock(bobPk, b, 4e18);
        _lock(alicePk, id, 4e18);
        uint256 loanId = _draw(alice, id, 200 * USD, TERM);
        Loan memory ln = pool.loans(loanId);
        uint256 owed = uint256(ln.principal) + ln.fee;
        _default(loanId);
        uint256 kept = tok.balanceOf(stockTreasury);
        assertApproxEqAbs(kept * 100, owed * 1e12 * 120 / 100, 1e14);
        assertEq(tok.balanceOf(alice), 100e18 - kept);
        assertEq(vault.outOf(address(tok)), 0);
        assertFalse(vault.positions(id).open);
        assertTrue(vault.breakerTripped());
        _why(b, StockStop.Breaker);
        vm.prank(admin);
        vault.resetBreaker();
        _why(b, StockStop.None);
        _sound();
    }

    function test_default_deadFeed_keepsEverything() public {
        _lock(alicePk, id, 4e18);
        uint256 loanId = _draw(alice, id, 100 * USD, TERM);
        vm.warp(uint256(pool.loans(loanId).defaultableAt) + 1); // no new round
        pool.markDefault(loanId);
        assertEq(tok.balanceOf(stockTreasury), 4e18);
    }

    function test_default_secondLoanOpen() public {
        _lock(alicePk, id, 4e18);
        uint256 a = _draw(alice, id, 50 * USD, 5 days);
        uint256 b = _draw(alice, id, 50 * USD, 30 days);
        _default(a);
        assertTrue(vault.positions(id).open);
        _why(id, StockStop.NoPosition);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.finalize(id);
        vm.prank(alice);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        vault.close(id);
        _repay(alice, b);
        vault.finalize(id);
        assertGt(tok.balanceOf(alice), 99e18);
        assertEq(vault.outOf(address(tok)), 0);
    }

    function test_admin_boundsAndOwner() public {
        VaultRules memory r = vault.vaultRules();
        bytes4 err = bytes4(keccak256("OwnableUnauthorizedAccount(address)"));
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setVaultRules(r);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setFeeder(alice, true);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.listToken(address(tok), IAggregatorV3(address(feed)), 5000, TokenStatus.Open, 1);
        vm.expectRevert(abi.encodeWithSelector(err, alice));
        vault.setTreasury(alice);
        vm.stopPrank();
        vm.startPrank(admin);
        r.maxOpenLoans = 9;
        vm.expectRevert(StockVault3.BadRules.selector);
        vault.setVaultRules(r);
        vm.expectRevert(StockVault3.BadRules.selector);
        vault.listToken(address(tok), IAggregatorV3(address(feed)), 7100, TokenStatus.Open, 1);
        vm.stopPrank();
    }

    /// @dev Whatever is asked for, a loan never leaves more owed than the tokens' loan-to-value at that moment.
    function testFuzz_draw_neverPastTheLtv(uint256 amount, uint256 ask, uint256 p1, uint256 p2) public {
        amount = bound(amount, 0.2e18, 50e18);
        _lock(alicePk, id, amount);
        p1 = bound(p1, 91e8, 109e8);
        p2 = bound(p2, p1 * 91 / 100, p1 * 109 / 100);
        feed.setPrice(int256(p1));
        feed.setPrice(int256(p2));
        ask = bound(ask, 5 * USD, 500 * USD);
        vm.prank(alice);
        try vault.draw(id, ask, TERM, alice, type(uint256).max) {} catch {}
        uint256 value = amount * (p1 < p2 ? p1 : p2) / 1e20;
        assertLe(pool.lines(id).principalOut * 2, value);
    }
}
