// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {StockVault} from "../src/StockVault.sol";
import {SponsorBase} from "../src/base/SponsorBase.sol";
import {Consent, Loan, LoanStatus} from "../src/MiraiTypes.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockFeed} from "./mocks/MockFeed.sol";

contract StockVaultTest is MiraiTestBase {
    uint256 internal agentId;
    Consent internal noConsent;

    function setUp() public override {
        super.setUp();
        agentId = _register(alice);
        _fundVault(address(stockVault), 2_000 * USD);
        stock.mint(alice, 100e18);
        vm.prank(alice);
        stock.approve(address(stockVault), type(uint256).max);
    }

    function _open(uint256 tokens) internal {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        vm.prank(alice);
        stockVault.deposit(agentId, address(stock), tokens, c, sig);
    }

    // ---- deposit ---------------------------------------------------------------------------------

    function test_deposit_opensLine_atLtv() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        vm.expectEmit(true, true, true, true, address(stockVault));
        emit StockVault.StockDeposited(agentId, alice, address(stock), 4e18);
        vm.expectEmit(true, true, false, true, address(stockVault));
        emit StockVault.StockLineOpened(agentId, address(stock), 200 * USD, 400 * USD);
        vm.prank(alice);
        stockVault.deposit(agentId, address(stock), 4e18, c, sig);
        (uint256 sid, uint256 line,,) = pool.lineOf(agentId);
        assertEq(sid, stockVaultId);
        assertEq(line, 200 * USD);
        StockVault.Position memory p = stockVault.positions(agentId);
        assertTrue(p.open);
        assertEq(p.depositor, alice);
        assertEq(p.amount, 4e18);
        assertEq(stock.balanceOf(address(stockVault)), 4e18);
    }

    function test_deposit_topUp_growsLine_noNewConsent() public {
        _open(4e18);
        vm.prank(alice);
        stockVault.deposit(agentId, address(stock), 2e18, noConsent, "");
        assertEq(pool.lines(agentId).delegatedIn, 300 * USD);
        // a top-up that does not raise the target is still accepted
        stockFeed.setPrice(99e8);
        vm.prank(alice);
        stockVault.deposit(agentId, address(stock), 1, noConsent, "");
        assertEq(pool.lines(agentId).delegatedIn, 300 * USD);
    }

    function test_deposit_cappedByMaxLine_andVaultFree() public {
        _open(20e18); // $2,000 * 50% = $1,000 -> capped at $500
        assertEq(pool.lines(agentId).delegatedIn, 500 * USD);

        // a vault with little free stake caps the line at its free stake
        assertEq(pool.free(stockVaultId), 1_500 * USD);
        vm.warp(block.timestamp + 7 days);
        stockFeed.setPrice(100e8);
        uint256 shares = pool.convertToShares(1_400 * USD);
        vm.prank(admin);
        stockVault.unstake(shares, safe);
        uint256 free = pool.free(stockVaultId);
        assertApproxEqAbs(free, 100 * USD, 1);
        uint256 a2 = _register(bob);
        stock.mint(bob, 100e18);
        vm.prank(bob);
        stock.approve(address(stockVault), type(uint256).max);
        (Consent memory c, bytes memory sig) = _consent(bobPk, a2, stockVaultId, 0);
        vm.prank(bob);
        stockVault.deposit(a2, address(stock), 20e18, c, sig);
        assertEq(pool.lines(a2).delegatedIn, free);
    }

    function test_deposit_lineTooSmall() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(StockVault.LineTooSmall.selector);
        stockVault.deposit(agentId, address(stock), 0.09e18, c, sig); // $9 * 50% = $4.50 < $5
    }

    function test_deposit_reverts() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        vm.startPrank(alice);
        vm.expectRevert(SponsorBase.ZeroAmount.selector);
        stockVault.deposit(agentId, address(stock), 0, c, sig);
        vm.expectRevert(StockVault.TokenNotOpen.selector);
        stockVault.deposit(agentId, address(usdg), 1e6, c, sig);
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(SponsorBase.NotAgentOwner.selector);
        stockVault.deposit(agentId, address(stock), 1e18, c, sig);
    }

    function test_deposit_tokenStatusAndPriceGuards() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        // hold
        vm.prank(admin);
        stockVault.setTokenStatus(address(stock), StockVault.TokenStatus.Hold);
        assertFalse(stockVault.canOpen(address(stock)));
        vm.prank(alice);
        vm.expectRevert(StockVault.TokenNotOpen.selector);
        stockVault.deposit(agentId, address(stock), 4e18, c, sig);
        // closed
        vm.prank(admin);
        stockVault.setTokenStatus(address(stock), StockVault.TokenStatus.Closed);
        assertFalse(stockVault.canOpen(address(stock)));
        vm.prank(admin);
        stockVault.setTokenStatus(address(stock), StockVault.TokenStatus.Open);
        assertTrue(stockVault.canOpen(address(stock)));
        // sharp move
        stockFeed.setPrice(120e8);
        assertFalse(stockVault.canOpen(address(stock)));
        vm.prank(alice);
        vm.expectRevert(StockVault.TokenNotOpen.selector);
        stockVault.deposit(agentId, address(stock), 4e18, c, sig);
        stockFeed.setPrice(121e8);
        assertTrue(stockVault.canOpen(address(stock)));
        // stale
        vm.warp(block.timestamp + 2 days + 1);
        assertFalse(stockVault.canOpen(address(stock)));
        assertEq(stockVault.valueOf(address(stock), 1e18), 0);
        stockFeed.setPrice(121e8);
        assertTrue(stockVault.canOpen(address(stock)));
        // feed without history
        stockFeed.setRevertHistory(true);
        assertFalse(stockVault.canOpen(address(stock)));
        stockFeed.setRevertHistory(false);
        // non-positive price
        stockFeed.setPrice(0);
        assertFalse(stockVault.canOpen(address(stock)));
        stockFeed.setPrice(-1);
        assertFalse(stockVault.canOpen(address(stock)));
        // future timestamp
        stockFeed.setRound(121e8, block.timestamp + 1);
        assertFalse(stockVault.canOpen(address(stock)));
    }

    function test_deposit_previousRoundNonPositive_blocks() public {
        stockFeed.setPrice(0);
        stockFeed.setPrice(100e8);
        assertFalse(stockVault.canOpen(address(stock)));
    }

    function test_deposit_wrongToken_and_notDepositor() public {
        _open(4e18);
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        MockFeed f2 = new MockFeed(8, 10e8);
        vm.prank(admin);
        stockVault.listToken(address(other), IAggregatorV3(address(f2)), 4000, StockVault.TokenStatus.Open);
        other.mint(alice, 10e18);
        vm.startPrank(alice);
        other.approve(address(stockVault), type(uint256).max);
        vm.expectRevert(StockVault.WrongToken.selector);
        stockVault.deposit(agentId, address(other), 1e18, noConsent, "");
        registry.transferFrom(alice, bob, agentId);
        vm.stopPrank();
        stock.mint(bob, 1e18);
        vm.startPrank(bob);
        stock.approve(address(stockVault), 1e18);
        vm.expectRevert(StockVault.NotDepositor.selector);
        stockVault.deposit(agentId, address(stock), 1e18, noConsent, "");
        vm.stopPrank();
    }

    function test_deposit_blockedAgent() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 50 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        stockFeed.setPrice(100e8);
        pool.markDefault(id);
        uint256 a2 = _register(alice);
        (Consent memory c, bytes memory sig) = _consent(alicePk, a2, stockVaultId, 0);
        vm.prank(alice);
        vm.expectRevert(StockVault.AgentBlocked.selector);
        stockVault.deposit(a2, address(stock), 4e18, c, sig);
    }

    function test_deposit_epochCap() public {
        StockVault.VaultParams memory vp = stockVault.vaultParams();
        vp.epochCap = 250e6;
        vm.prank(admin);
        stockVault.setVaultParams(vp);
        _open(4e18); // 200
        vm.prank(alice);
        vm.expectRevert(StockVault.EpochCapReached.selector);
        stockVault.deposit(agentId, address(stock), 2e18, noConsent, ""); // +100 > 250
    }

    function test_deposit_reopensAfterAgentLeftLine() public {
        _open(4e18);
        vm.prank(alice);
        pool.leave(agentId);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, stockVaultId, 0);
        vm.prank(alice);
        stockVault.deposit(agentId, address(stock), 1e18, c, sig);
        assertEq(pool.lines(agentId).delegatedIn, 250 * USD);
    }

    function test_deposit_noSponsorId() public {
        StockVault v = new StockVault(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), stockTreasury, admin
        );
        vm.prank(alice);
        vm.expectRevert(SponsorBase.NoSponsorId.selector);
        v.deposit(agentId, address(stock), 1e18, noConsent, "");
    }

    // ---- close -----------------------------------------------------------------------------------

    function test_close_returnsTokens() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 100 * USD, 10 days);
        vm.prank(alice);
        vm.expectRevert(SponsorBase.LoanOpen.selector);
        stockVault.close(agentId);
        _repay(alice, id);
        vm.prank(bob);
        vm.expectRevert(StockVault.NotDepositor.selector);
        stockVault.close(agentId);
        vm.expectEmit(true, true, true, true, address(stockVault));
        emit StockVault.StockReturned(agentId, alice, address(stock), 4e18);
        vm.prank(alice);
        stockVault.close(agentId);
        assertEq(stock.balanceOf(alice), 100e18);
        assertFalse(pool.lines(agentId).active);
        assertFalse(stockVault.positions(agentId).open);
        vm.prank(alice);
        vm.expectRevert(StockVault.NoPosition.selector);
        stockVault.close(agentId);
    }

    function test_close_afterAgentLeft_justReturns() public {
        _open(4e18);
        vm.prank(alice);
        pool.leave(agentId);
        vm.prank(alice);
        stockVault.close(agentId);
        assertEq(stock.balanceOf(alice), 100e18);
    }

    // ---- defaults --------------------------------------------------------------------------------

    function test_default_hookSeizes120pct_returnsRest() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 150 * USD, 10 days);
        Loan memory ln = pool.loans(id);
        uint256 owed = uint256(ln.principal) + ln.fee;
        assertEq(owed, 150_500_000);
        vm.warp(ln.defaultableAt + 1);
        stockFeed.setPrice(100e8);

        uint256 expectedSeize = Math.mulDiv(owed * 12_000 / 10_000, 1e26, 100e8 * 1e6, Math.Rounding.Ceil);
        assertEq(expectedSeize, 1.806e18);
        vm.expectEmit(true, true, true, true, address(stockVault));
        emit StockVault.StockSeized(agentId, id, address(stock), expectedSeize, owed);
        vm.expectEmit(true, true, true, true, address(stockVault));
        emit StockVault.StockReturned(agentId, alice, address(stock), 4e18 - expectedSeize);
        pool.markDefault(id);

        assertEq(stock.balanceOf(stockTreasury), expectedSeize);
        assertEq(stock.balanceOf(alice), 96e18 + 4e18 - expectedSeize);
        assertEq(stock.balanceOf(address(stockVault)), 0);
        assertFalse(pool.lines(agentId).active, "rest of the line unvouched");
        assertFalse(stockVault.positions(agentId).open);
        assertTrue(stockVault.defaultProcessed(id));
        assertEq(pool.sponsorInfo(stockVaultId).delegatedOut, 0);
        assertEq(pool.totalBadDebt(), 0);
    }

    function test_default_stalePrice_seizesAll() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days); // feed is now stale
        pool.markDefault(id);
        assertEq(stock.balanceOf(stockTreasury), 4e18);
        assertEq(stock.balanceOf(alice), 96e18);
    }

    function test_default_withAnotherLoanOpen_keepsRestUntilClear() public {
        _open(4e18);
        uint256 l1 = _borrow(alice, agentId, 50 * USD, 1 days);
        uint256 l2 = _borrow(alice, agentId, 50 * USD, 20 days);
        vm.warp(block.timestamp + 5 days);
        stockFeed.setPrice(100e8);
        pool.markDefault(l1);
        StockVault.Position memory p = stockVault.positions(agentId);
        assertTrue(p.open, "still backs loan 2");
        assertEq(p.settledDefaults, 1);
        uint256 kept = p.amount;
        assertLt(kept, 4e18);

        vm.expectRevert(SponsorBase.LoanOpen.selector);
        stockVault.finalize(agentId);
        _repay(alice, l2);
        stockVault.finalize(agentId);
        assertEq(stock.balanceOf(alice), 96e18 + kept);
        assertFalse(pool.lines(agentId).active);
    }

    function test_default_hookFails_thenProcessDefault() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        stockFeed.setPrice(100e8);
        vm.mockCallRevert(address(stockVault), abi.encodeWithSelector(StockVault.onDefault.selector), "down");
        pool.markDefault(id);
        vm.clearMockedCalls();
        assertTrue(stockVault.positions(agentId).open);

        // the depositor cannot sneak the tokens out before settlement
        vm.prank(alice);
        vm.expectRevert(StockVault.DefaultPending.selector);
        stockVault.close(agentId);
        vm.expectRevert(StockVault.DefaultPending.selector);
        stockVault.finalize(agentId);

        stockVault.processDefault(id);
        assertGt(stock.balanceOf(stockTreasury), 0);
        assertFalse(stockVault.positions(agentId).open);
        stockVault.processDefault(id); // idempotent
    }

    function test_processDefault_reverts() public {
        _open(4e18);
        uint256 id = _borrow(alice, agentId, 100 * USD, 1 days);
        vm.expectRevert(StockVault.NotOurLoan.selector);
        stockVault.processDefault(id); // still open
        uint256 sid = _enroll(sponsorEoa, 100 * USD);
        uint256 a2 = _register(bob);
        _vouch(sponsorEoa, sid, bobPk, a2, 50 * USD, 0);
        uint256 other = _borrow(bob, a2, 10 * USD, 1 days);
        vm.warp(block.timestamp + 5 days);
        pool.markDefault(other);
        vm.expectRevert(StockVault.NotOurLoan.selector);
        stockVault.processDefault(other);
        vm.expectRevert(SponsorBase.NotPool.selector);
        stockVault.onDefault(id, agentId, 1);
    }

    function test_finalize_reverts() public {
        vm.expectRevert(StockVault.NoPosition.selector);
        stockVault.finalize(agentId);
        _open(4e18);
        vm.expectRevert(StockVault.NoDefault.selector);
        stockVault.finalize(agentId);
    }

    // ---- owner -----------------------------------------------------------------------------------

    function test_collectFees() public {
        _open(4e18);
        _repay(alice, _borrow(alice, agentId, 100 * USD, 30 days));
        vm.prank(admin);
        uint256 got = stockVault.collectFees(safe);
        assertEq(got, 250_000);
        assertEq(usdg.balanceOf(safe), 250_000);
        vm.prank(admin);
        assertEq(stockVault.collectFees(safe), 0);
        vm.prank(admin);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        stockVault.collectFees(address(0));
    }

    function test_admin() public {
        vm.startPrank(admin);
        vm.expectRevert(StockVault.InvalidParams.selector);
        stockVault.listToken(address(stock), IAggregatorV3(address(stockFeed)), 2499, StockVault.TokenStatus.Open);
        vm.expectRevert(StockVault.InvalidParams.selector);
        stockVault.listToken(address(stock), IAggregatorV3(address(stockFeed)), 7001, StockVault.TokenStatus.Open);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        stockVault.listToken(address(0), IAggregatorV3(address(stockFeed)), 5000, StockVault.TokenStatus.Open);
        vm.expectRevert(StockVault.TokenNotOpen.selector);
        stockVault.setTokenStatus(address(usdg), StockVault.TokenStatus.Open);

        StockVault.VaultParams memory vp = stockVault.vaultParams();
        assertEq(vp.maxLine, 500e6);
        assertEq(vp.maxAge, 2 days);
        assertEq(vp.maxMoveBps, 1000);
        assertEq(vp.seizeBps, 12_000);
        assertEq(vp.epochCap, 1_000e6);
        StockVault.VaultParams memory bad = abi.decode(abi.encode(vp), (StockVault.VaultParams));
        bad.seizeBps = 9_999;
        vm.expectRevert(StockVault.InvalidParams.selector);
        stockVault.setVaultParams(bad);
        bad = abi.decode(abi.encode(vp), (StockVault.VaultParams));
        bad.maxLine = 0;
        vm.expectRevert(StockVault.InvalidParams.selector);
        stockVault.setVaultParams(bad);

        stockVault.setTreasury(carol);
        assertEq(stockVault.treasury(), carol);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        stockVault.setTreasury(address(0));
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, bob));
        stockVault.listToken(address(stock), IAggregatorV3(address(stockFeed)), 5000, StockVault.TokenStatus.Open);
        vm.expectRevert(SponsorBase.ZeroAddress.selector);
        new StockVault(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), address(0), admin
        );
    }

    function test_views() public view {
        assertEq(stockVault.valueOf(address(stock), 3e18), 300 * USD);
        assertEq(stockVault.valueOf(address(usdg), 3e18), 0);
        assertEq(stockVault.sponsorId(), stockVaultId);
        (IAggregatorV3 feed, uint16 ltv,,,, bool listed) = stockVault.tokens(address(stock));
        assertEq(address(feed), address(stockFeed));
        assertEq(ltv, 5000);
        assertTrue(listed);
        assertEq(pool.sponsorInfo(stockVaultId).hook, address(stockVault));
    }
}
