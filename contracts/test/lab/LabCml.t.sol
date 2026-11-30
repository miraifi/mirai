// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabCreditMatchedLiquidity} from "../../src/lab/LabCreditMatchedLiquidity.sol";
import {LabRangePool, LabRangePositions} from "../../src/lab/LabRange.sol";
import {LabPriceFeed, LabTradingStatus, LabBaseToken} from "../../src/lab/LabMarket.sol";
import {ICreditMatchedLiquidity, ITradingStatus} from "../../src/lab/interfaces/ICreditMatchedLiquidity.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// ERC-8465 on the lab's full-range positions: open, fees to the lender first, close, unwind and hand-over.
contract LabCmlTest is LabBase {
    LabCreditMatchedLiquidity internal cml;
    LabBaseToken internal base;
    LabPriceFeed internal feed;
    LabTradingStatus internal status;
    LabRangePool internal pool;
    address internal holder;
    address internal fallbackAddr = makeAddr("fallback");
    int24 internal constant LO = -887272;
    int24 internal constant HI = 887272;

    function setUp() public override {
        super.setUp();
        holder = owner;
        // base at 0.01 quote each: answer 1e6 with 8 decimals
        vm.startPrank(lender);
        (address b, address f, address s, address p) = factory.createMarket("Lab Stock", "LSTK", 1e6);
        base = LabBaseToken(b);
        feed = LabPriceFeed(f);
        status = LabTradingStatus(s);
        pool = LabRangePool(p);
        cml = LabCreditMatchedLiquidity(
            factory.createCml(
                fallbackAddr,
                LabCreditMatchedLiquidity.Terms({
                    maxPriceAge: 1 hours,
                    unwindBps: 11_000,
                    gapBps: 1_000,
                    ltvBps: 5_000,
                    chargeBps: 100,
                    term: 7 days,
                    handoverDelay: 14 days
                })
            )
        );
        cml.setPool(p, f, address(0));
        base.transfer(holder, 10_000e18);
        vm.stopPrank();
        _usd(address(cml), 5e6);
    }

    function _open(uint256 baseIn, uint256 quote) internal returns (uint256 id) {
        vm.startPrank(holder);
        base.approve(address(cml), baseIn);
        id = cml.open(address(pool), baseIn, quote, LO, HI, 0);
        vm.stopPrank();
    }

    function test_quoteLimitFromFeedNotPool() public {
        // 400 base * 0.01 = 4 quote; half of it
        assertEq(cml.quoteLimit(address(pool), 400e18), 2e6);
        assertEq(cml.quoteLimit(makeAddr("nopool"), 400e18), 0);
    }

    function test_openRecordsAndHoldsPosition() public {
        uint256 id = _open(400e18, 2e6);
        ICreditMatchedLiquidity.Position memory p = cml.position(id);
        assertEq(p.holder, holder);
        assertEq(p.quoteLent, 2e6);
        assertEq(p.owed, 2e6 + 20_000);
        assertEq(p.baseIn, 400e18);
        assertEq(uint8(p.status), uint8(ICreditMatchedLiquidity.Status.Open));
        assertEq(LabRangePositions(lab.positions).ownerOf(p.tokenId), address(cml));
        assertEq(p.handoverDelay, 14 days);
        (uint256 v, uint256 o, bool u) = cml.health(id);
        assertEq(o, p.owed);
        assertFalse(u);
        assertGt(v, o);
    }

    function test_openAboveLimitOrWithoutTicksReverts() public {
        vm.startPrank(holder);
        base.approve(address(cml), 400e18);
        vm.expectRevert(abi.encodeWithSelector(LabCreditMatchedLiquidity.LabAboveQuoteLimit.selector, 3e6, 2e6));
        cml.open(address(pool), 400e18, 3e6, LO, HI, 0);
        vm.expectRevert(LabRangePositions.LabFullRangeOnly.selector);
        cml.open(address(pool), 400e18, 1e6, -60, 60, 0);
        vm.stopPrank();
    }

    function test_feesPayLenderFirstThenHolder() public {
        uint256 id = _open(400e18, 2e6);
        // trades in the pool earn quote fees
        _usd(payer, 5e6);
        vm.startPrank(payer);
        usd.approve(address(pool), 5e6);
        pool.swap(false, 5e6, 1, payer);
        vm.stopPrank();
        uint256 owedBefore = cml.position(id).owed;
        (uint256 toLender, uint256 toHolder) = cml.applyFees(id);
        assertGt(toLender, 0);
        assertEq(toHolder, 0);
        assertEq(cml.position(id).owed, owedBefore - toLender);
    }

    function test_closeRepaysAndReturnsToken() public {
        uint256 id = _open(400e18, 2e6);
        uint256 owed = cml.position(id).owed;
        _usd(holder, owed);
        vm.startPrank(holder);
        usd.approve(address(cml), owed);
        vm.expectRevert(LabCreditMatchedLiquidity.LabNotHolder.selector);
        vm.stopPrank();
        vm.prank(stranger);
        cml.close(id);
        vm.prank(holder);
        cml.close(id);
        assertEq(LabRangePositions(lab.positions).ownerOf(cml.position(id).tokenId), holder);
        assertEq(uint8(cml.position(id).status), uint8(ICreditMatchedLiquidity.Status.Closed));
    }

    function test_unwindOnPriceDropPaysLenderAndFallback() public {
        uint256 id = _open(400e18, 2e6);
        vm.expectRevert(LabCreditMatchedLiquidity.LabNotUnwindable.selector);
        cml.unwind(id);
        vm.prank(lender);
        feed.setAnswer(5e4); // price falls to a twentieth
        (,, bool u) = cml.health(id);
        assertTrue(u);
        uint256 lenderQuote0 = usd.balanceOf(address(cml));
        vm.prank(stranger);
        cml.unwind(id);
        ICreditMatchedLiquidity.Position memory p = cml.position(id);
        assertEq(uint8(p.status), uint8(ICreditMatchedLiquidity.Status.Unwound));
        assertEq(p.owed, 0);
        assertGt(usd.balanceOf(address(cml)), lenderQuote0, "quote came back");
        assertGt(base.balanceOf(fallbackAddr), 0, "the rest in base went straight to the fallback");
        assertEq(LabRangePositions(lab.positions).ownerOf(p.tokenId), holder);
    }

    function test_unwindAtDueDate() public {
        uint256 id = _open(400e18, 2e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(lender);
        feed.setAnswer(1e6);
        (,, bool u) = cml.health(id);
        assertTrue(u);
        cml.unwind(id);
        assertEq(uint8(cml.position(id).status), uint8(ICreditMatchedLiquidity.Status.Unwound));
    }

    function test_handOverAfterSilentFeed() public {
        uint256 id = _open(400e18, 2e6);
        vm.warp(block.timestamp + 7 days + 14 days - 1);
        vm.expectRevert(LabCreditMatchedLiquidity.LabHandoverNotDue.selector);
        cml.unwind(id);
        vm.warp(block.timestamp + 1 days);
        assertTrue(cml.handoverDue(id));
        cml.unwind(id);
        ICreditMatchedLiquidity.Position memory p = cml.position(id);
        assertEq(uint8(p.status), uint8(ICreditMatchedLiquidity.Status.HandedOver));
    }

    function test_sessionBreakNeverHandsOver() public {
        vm.prank(lender);
        cml.setPool(address(pool), address(feed), address(status));
        uint256 id = _open(400e18, 2e6);
        vm.prank(lender);
        status.setStatus(ITradingStatus.TradingStatus.SessionBreak);
        vm.warp(block.timestamp + 60 days);
        assertFalse(cml.handoverDue(id));
        vm.expectRevert(LabCreditMatchedLiquidity.LabPriceNotUsable.selector);
        cml.health(id);
    }

    function test_terminalHandsOverAfterGrace() public {
        vm.prank(lender);
        cml.setPool(address(pool), address(feed), address(status));
        uint256 id = _open(400e18, 2e6);
        vm.prank(lender);
        status.setStatus(ITradingStatus.TradingStatus.Terminal);
        vm.warp(block.timestamp + 1 days - 1);
        assertFalse(cml.handoverDue(id));
        vm.warp(block.timestamp + 1);
        assertTrue(cml.handoverDue(id));
        cml.unwind(id);
        assertEq(uint8(cml.position(id).status), uint8(ICreditMatchedLiquidity.Status.HandedOver));
    }

    function test_badFeedAnswersNeverRevertHealthWithArithmetic() public {
        uint256 id = _open(400e18, 2e6);
        vm.startPrank(lender);
        feed.setAnswer(type(int256).max);
        vm.expectRevert(LabCreditMatchedLiquidity.LabPriceNotUsable.selector);
        cml.health(id);
        feed.setAnswer(-1);
        vm.expectRevert(LabCreditMatchedLiquidity.LabPriceNotUsable.selector);
        cml.health(id);
        vm.stopPrank();
    }

    function testFuzz_valueGrowsWithPrice(uint256 a, uint256 b) public {
        uint256 id = _open(400e18, 2e6);
        a = bound(a, 1e4, 1e9);
        b = bound(b, a, 1e10);
        vm.prank(lender);
        feed.setAnswer(int256(a));
        (uint256 va,,) = cml.health(id);
        vm.prank(lender);
        feed.setAnswer(int256(b));
        (uint256 vb,,) = cml.health(id);
        assertGe(vb + 2, va);
    }

    function test_interface() public view {
        assertTrue(cml.supportsInterface(type(ICreditMatchedLiquidity).interfaceId));
        assertEq(cml.lenderFallback(), fallbackAddr);
        assertEq(cml.oracleOf(address(pool)), address(feed));
    }

    function test_onlyLenderSetsPoolsAndWithdraws() public {
        vm.expectRevert(LabCreditMatchedLiquidity.LabNotLender.selector);
        cml.setPool(address(pool), address(feed), address(0));
        vm.expectRevert(LabCreditMatchedLiquidity.LabNotLender.selector);
        cml.withdraw(stranger, 1);
        vm.prank(lender);
        cml.withdraw(lender, 5e6);
        assertEq(IERC20(address(usd)).balanceOf(lender), 5e6);
    }
}
