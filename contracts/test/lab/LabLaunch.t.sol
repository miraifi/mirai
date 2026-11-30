// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabLaunchpad} from "../../src/lab/LabLaunchpad.sol";
import {LabPair} from "../../src/lab/LabLaunchKit.sol";
import {LabLiquidityLocker} from "../../src/lab/LabLiquidityLocker.sol";
import {LabLaunchDeclarations} from "../../src/lab/LabLaunchDeclarations.sol";
import {ILiquidityLocks} from "../../src/lab/interfaces/ILiquidityLocks.sol";
import {ILaunchDeclarations} from "../../src/lab/interfaces/ILaunchDeclarations.sol";
import {ICreatorFeeRights} from "../../src/lab/interfaces/ICreatorFeeRights.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// ERC-8459 creator fees, ERC-8462 declarations and ERC-8463 locks, through a lab launch.
contract LabLaunchTest is LabBase {
    function _params(uint256 quoteIn, uint64 lockSeconds) internal pure returns (LabLaunchpad.LaunchParams memory p) {
        p.name = "Lab Coin";
        p.symbol = "LABC";
        p.quoteIn = quoteIn;
        p.lockSeconds = lockSeconds;
    }

    function _launch(uint64 lockSeconds) internal returns (address token, address pair, uint256 lockId, bytes32 launchId) {
        _usd(owner, 5e6);
        vm.startPrank(owner);
        usd.approve(address(pad), 5e6);
        (token, pair, lockId, launchId) = pad.launch(_params(5e6, lockSeconds));
        vm.stopPrank();
    }

    function test_launchLocksDeclaresAndRegisters() public {
        (address token, address pair, uint256 lockId, bytes32 launchId) = _launch(1 days);
        assertTrue(pad.madeHere(token));
        assertTrue(pad.madeHere(pair));
        assertEq(pad.feeRecipient(token), owner);
        assertEq(IERC20(token).balanceOf(owner), 20_000e18, "2% allocation");
        ILiquidityLocks.LiquidityLock memory l = locker.getLiquidityLock(lockId);
        assertEq(l.pool, pair);
        assertEq(l.position, pair);
        assertEq(l.positionId, 0);
        assertEq(l.beneficiary, owner);
        assertEq(l.feeRecipient, address(0));
        assertEq(l.amount, LabPair(pair).balanceOf(address(locker)));
        (uint256 perm, uint256 timed, uint64 earliest) = locker.lockedLiquidity(pair, bytes32(0));
        assertEq(perm, 0);
        assertEq(timed, l.amount);
        assertEq(earliest, block.timestamp + 1 days);

        ILaunchDeclarations.Declaration memory d = decl.getDeclaration(launchId);
        assertEq(uint8(d.kind), uint8(ILaunchDeclarations.IdKind.Erc8376));
        assertEq(d.creator, owner);
        assertEq(d.venue, address(pad));
        assertEq(d.token, token);
        assertEq(decl.allocationsOf(launchId, 0, 10)[0].amount, 20_000e18);
        assertEq(decl.liquidityOf(launchId, 0, 10)[0].lockId, lockId);
        assertEq(decl.feeRecipientsOf(launchId, 0, 10)[0].recipient, owner);
        assertEq(decl.declarationIdsOf(token, 0, 10)[0], launchId);
        assertEq(dir.deployerOf(launchId), owner);
    }

    function test_launchCapsQuoteAtFive() public {
        _usd(owner, 6e6);
        vm.startPrank(owner);
        usd.approve(address(pad), 6e6);
        vm.expectRevert(abi.encodeWithSelector(LabLaunchpad.LabAboveStepCap.selector, 6e6, 5e6));
        pad.launch(_params(6e6, 1 days));
        vm.expectRevert(LabLaunchpad.LabBadLock.selector);
        pad.launch(_params(1e6, 10));
        vm.stopPrank();
    }

    function test_tradesAccrueFeesAnyoneClaimsToRecipient() public {
        (address token,,,) = _launch(1 days);
        _usd(payer, 5e6);
        vm.startPrank(payer);
        usd.approve(address(pad), 2e6);
        vm.expectEmit(true, true, false, true, address(pad));
        emit ICreatorFeeRights.CreatorFeesAccrued(token, address(usd), 20_000);
        uint256 got = pad.buy(token, 2e6, 1, payer);
        IERC20(token).approve(address(pad), got);
        pad.sell(token, got, 1, payer);
        vm.stopPrank();
        uint256 accrued = pad.accruedTotal(token, address(usd));
        assertGt(accrued, 20_000);
        assertEq(pad.claimable(token, address(usd)), accrued);
        uint256 before = usd.balanceOf(owner);
        vm.prank(stranger);
        assertEq(pad.claim(token, address(usd)), accrued);
        assertEq(usd.balanceOf(owner) - before, accrued);
        assertEq(pad.claimable(token, address(usd)), 0);
        vm.recordLogs();
        assertEq(pad.claim(token, address(usd)), 0);
        assertEq(vm.getRecordedLogs().length, 0, "an empty claim emits nothing");
    }

    function test_onlyRecipientNamesRecipient() public {
        (address token,,,) = _launch(1 days);
        vm.prank(stranger);
        vm.expectRevert(LabLaunchpad.LabNotRecipient.selector);
        pad.setFeeRecipient(token, stranger);
        vm.prank(owner);
        pad.setFeeRecipient(token, payer);
        assertEq(pad.feeRecipient(token), payer);
        vm.prank(owner);
        vm.expectRevert(LabLaunchpad.LabNotRecipient.selector);
        pad.setFeeRecipient(token, owner);
    }

    function test_directTransfersAreNotCredited() public {
        (address token,,,) = _launch(1 days);
        _usd(address(pad), 3e6);
        assertEq(pad.accruedTotal(token, address(usd)), 0);
    }

    function test_releaseOnlyFromUnlockToBeneficiary() public {
        (, address pair, uint256 lockId,) = _launch(1 days);
        uint256 amount = locker.getLiquidityLock(lockId).amount;
        vm.warp(block.timestamp + 1 days - 1);
        vm.expectRevert();
        locker.releaseLiquidityLock(lockId);
        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        locker.releaseLiquidityLock(lockId);
        assertEq(LabPair(pair).balanceOf(owner), amount);
        assertEq(locker.getLiquidityLock(lockId).amount, 0);
        (, uint256 timed, uint64 e) = locker.lockedLiquidity(pair, bytes32(0));
        assertEq(timed, 0);
        assertEq(e, 0);
        vm.expectRevert(abi.encodeWithSelector(LabLiquidityLocker.LabReleased.selector, lockId));
        locker.releaseLiquidityLock(lockId);
    }

    function test_extendAndPermanent() public {
        (, address pair, uint256 lockId,) = _launch(1 days);
        uint64 u = locker.getLiquidityLock(lockId).unlockAt;
        vm.prank(stranger);
        vm.expectRevert(LabLiquidityLocker.LabNotBeneficiary.selector);
        locker.extendLiquidityLock(lockId, u + 1);
        vm.startPrank(owner);
        vm.expectRevert(LabLiquidityLocker.LabUnlockNotLater.selector);
        locker.extendLiquidityLock(lockId, u);
        locker.extendLiquidityLock(lockId, type(uint64).max);
        vm.stopPrank();
        (uint256 perm, uint256 timed,) = locker.lockedLiquidity(pair, bytes32(0));
        assertGt(perm, 0);
        assertEq(timed, 0);
        vm.warp(type(uint64).max);
        vm.expectRevert(LabLiquidityLocker.LabPermanentLock.selector);
        locker.releaseLiquidityLock(lockId);
    }

    function test_lockRejectsBadInput() public {
        (, address pair,,) = _launch(1 days);
        vm.expectRevert(LabLiquidityLocker.LabZeroAmount.selector);
        locker.lockPoolTokens(pair, 0, uint64(block.timestamp + 1), owner);
        vm.expectRevert(LabLiquidityLocker.LabUnlockNotLater.selector);
        locker.lockPoolTokens(pair, 1, uint64(block.timestamp), owner);
        vm.expectRevert(LabLiquidityLocker.LabZeroBeneficiary.selector);
        locker.lockPoolTokens(pair, 1, uint64(block.timestamp + 1), address(0));
        vm.expectRevert(abi.encodeWithSelector(LabLiquidityLocker.LabNoSuchLock.selector, 0));
        locker.getLiquidityLock(0);
    }

    /// The pool's earliest unlock always equals the minimum over its live timed locks.
    function testFuzz_earliestUnlockMatchesBruteForce(uint64[6] memory offsets, uint8 extendMask, uint8 releaseMask) public {
        (, address pair,,) = _launch(MIN());
        uint256 lpTotal = LabPair(pair).totalSupply();
        // fresh pool tokens for extra locks: mint some LP by adding liquidity directly
        _usd(address(this), 5e6);
        deal(LabPair(pair).token0(), address(this), 1_000e18);
        IERC20(LabPair(pair).token0()).transfer(pair, 1_000e18);
        usd.transfer(pair, 5e6);
        LabPair(pair).mint(address(this));
        assertGt(LabPair(pair).totalSupply(), lpTotal);
        IERC20(pair).approve(address(locker), type(uint256).max);
        uint256[] memory ids = new uint256[](6);
        for (uint256 i; i < 6; ++i) {
            uint64 u = uint64(block.timestamp + bound(offsets[i], 1, 365 days));
            ids[i] = locker.lockPoolTokens(pair, 1e6, u, address(this));
        }
        for (uint256 i; i < 6; ++i) {
            if (extendMask & (1 << i) != 0) {
                uint64 cur = locker.getLiquidityLock(ids[i]).unlockAt;
                locker.extendLiquidityLock(ids[i], i % 3 == 0 ? type(uint64).max : cur + 1 days);
            }
        }
        vm.warp(block.timestamp + 200 days);
        for (uint256 i; i < 6; ++i) {
            ILiquidityLocks.LiquidityLock memory l = locker.getLiquidityLock(ids[i]);
            if (releaseMask & (1 << i) != 0 && l.unlockAt <= block.timestamp) locker.releaseLiquidityLock(ids[i]);
        }
        uint64 want;
        uint256 timedSum;
        uint256 n = locker.lockCount();
        for (uint256 id = 1; id <= n; ++id) {
            ILiquidityLocks.LiquidityLock memory l = locker.getLiquidityLock(id);
            if (l.pool != pair || l.amount == 0 || l.unlockAt == type(uint64).max) continue;
            timedSum += l.amount;
            if (want == 0 || l.unlockAt < want) want = l.unlockAt;
        }
        (, uint256 timed, uint64 e) = locker.lockedLiquidity(pair, bytes32(0));
        assertEq(e, want);
        assertEq(timed, timedSum);
    }

    function MIN() internal pure returns (uint64) {
        return 60;
    }

    // ── ERC-8462 authorizations ──

    function test_launchWithIdentityNeedsCreatorSignature() public {
        uint256 agent = _agent(owner);
        LabLaunchpad.LaunchParams memory p = _params(5e6, 1 days);
        (address token,, bytes32 launchId) = pad.predictLaunch(owner, p.name, p.symbol);
        p.identityRegistry = address(idr);
        p.agentId = agent;
        p.deadline = block.timestamp + 1 hours;
        p.creatorSignature = _sign(0xBEEF, decl.authorizationDigest(launchId, address(pad), token, owner, address(idr), agent, p.deadline));
        _usd(owner, 5e6);
        vm.startPrank(owner);
        usd.approve(address(pad), 5e6);
        vm.expectRevert(LabLaunchDeclarations.LabNotAuthorized.selector);
        pad.launch(p);
        p.creatorSignature = _sign(ownerPk, decl.authorizationDigest(launchId, address(pad), token, owner, address(idr), agent, p.deadline));
        (address t,,, bytes32 id) = pad.launch(p);
        vm.stopPrank();
        assertEq(t, token);
        assertEq(id, launchId);
        assertEq(decl.getDeclaration(id).agentId, agent);
    }

    function test_venueScopedNoncesAndAuthorization() public {
        address token = makeAddr("someToken");
        vm.prank(stranger);
        vm.expectRevert(LabLaunchDeclarations.LabNotAuthorized.selector);
        decl.declareVenueCreator(token, owner, address(0), 0, block.timestamp, "");
        assertEq(decl.declarationIdsBy(owner, 0, 10).length, 0);
        // the creator as its own venue needs no signature
        vm.startPrank(owner);
        bytes32 a = decl.declareVenueCreator(token, owner, address(0), 0, 0, "");
        assertEq(decl.venueNonce(owner, token, owner), 1);
        bytes32 b = decl.declareVenueCreator(token, owner, address(0), 0, 0, "");
        vm.stopPrank();
        assertEq(a, decl.venueScopedId(owner, token, owner, 0));
        assertEq(b, decl.venueScopedId(owner, token, owner, 1));
        // a venue with the creator's signature
        uint256 deadline = block.timestamp + 1;
        bytes32 next = decl.venueScopedId(stranger, token, owner, 0);
        bytes memory sig = _sign(ownerPk, decl.authorizationDigest(next, stranger, token, owner, address(0), 0, deadline));
        vm.prank(stranger);
        assertEq(decl.declareVenueCreator(token, owner, address(0), 0, deadline, sig), next);
        // nobody else can add facts to it, and the venue cannot reuse the signature
        vm.prank(owner);
        vm.expectRevert(LabLaunchDeclarations.LabNotVenue.selector);
        decl.declareAllocation(next, owner, 1, 0, 0);
        vm.prank(stranger);
        vm.expectRevert(LabLaunchDeclarations.LabNotAuthorized.selector);
        decl.declareVenueCreator(token, owner, address(0), 0, deadline, sig);
    }

    function test_listedLaunchOnlyByVenue() public {
        (,,, bytes32 launchId) = _launch(1 days);
        vm.prank(owner);
        vm.expectRevert(LabLaunchDeclarations.LabNotVenue.selector);
        decl.declareListedCreator(launchId, address(0), 0, 0, "");
        vm.prank(stranger);
        vm.expectRevert(LabLaunchDeclarations.LabNotVenue.selector);
        decl.declareListedCreator(keccak256("not listed"), address(0), 0, 0, "");
    }

    function test_liquidityFactRules() public {
        vm.startPrank(owner);
        bytes32 id = decl.declareVenueCreator(makeAddr("t"), owner, address(0), 0, 0, "");
        vm.expectRevert(LabLaunchDeclarations.LabBadLiquidity.selector);
        decl.declareLiquidity(id, address(0), 0, address(0), address(0), 0, 0);
        vm.expectRevert(LabLaunchDeclarations.LabBadLiquidity.selector);
        decl.declareLiquidity(id, address(0), 1, stranger, address(usd), 1, 0);
        vm.expectRevert(LabLaunchDeclarations.LabBadLiquidity.selector);
        decl.declareLiquidity(id, address(locker), 1, address(0), address(usd), 0, 0);
        vm.expectRevert(LabLaunchDeclarations.LabBadLiquidity.selector);
        decl.declareLiquidity(id, address(locker), 1, stranger, address(usd), 0, 0);
        decl.declareLiquidity(id, address(0), 0, stranger, address(usd), 5e6, uint64(block.timestamp + 7 days));
        vm.stopPrank();
        assertEq(decl.liquidityOf(id, 0, 5)[0].financed, 5e6);
    }

    function test_interfaceIds() public view {
        assertTrue(pad.supportsInterface(type(ICreatorFeeRights).interfaceId));
        assertTrue(locker.supportsInterface(type(ILiquidityLocks).interfaceId));
        assertTrue(decl.supportsInterface(type(ILaunchDeclarations).interfaceId));
    }
}
