// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SeatVault2Test} from "./SeatVault2.t.sol";
import {SeatInvariantTest} from "./SeatInvariant.t.sol";
import {SeatVault2} from "../../src/v3/SeatVault2.sol";
import {SeatVault2Fix} from "../../src/v3/SeatVault2Fix.sol";
import {ISeatMarket} from "../../src/interfaces/ISeatMarket.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {LoanStatus} from "../../src/MiraiTypes.sol";

/// @notice Every SeatVault2 test again on SeatVault2Fix, plus the seat M-1 cases of the 22 Dec 2026 review: a call
///         ends only when the stake covers its loans at the LOWER of the posted and the live price.
contract SeatVault2FixTest is SeatVault2Test {
    function _newVault() internal override returns (SeatVault2) {
        return SeatVault2(
            address(
                new SeatVault2Fix(
                    IMiraiPool(address(pool)),
                    IERC20(address(usdg)),
                    IIdentityRegistry(address(registry)),
                    IERC20(address(token)),
                    ISeatMarket(address(market)),
                    operator,
                    admin
                )
            )
        );
    }

    function _called(uint256 p) internal returns (uint256 id, uint256 loanId) {
        id = _open(alicePk, 250e18, 50 * USD);
        loanId = _draw(alice, id, 50 * USD, TERM);
        _move(p);
        vault.callStake(id);
        assertGt(vault.books(id).calledAt, 0);
    }

    function _rescueOnTime(uint256 loanId, uint256 p) internal {
        skip(31 minutes);
        _post(p);
        seller.setRate(p * 97 / 100);
        vm.prank(operator);
        vault.rescue(loanId, 140e18, 0);
        assertEq(uint8(pool.loans(loanId).status), uint8(LoanStatus.Repaid));
        _assertVaultSound();
    }

    /// @dev Was test_FINDING_dustStakeBlocksTheRescue: 1 wei no longer ends the call, the rescue runs on time.
    function test_fix_dustStakeKeepsTheCall() public {
        uint256 p = P1 * 38 / 100;
        (uint256 id, uint256 loanId) = _called(p);
        token.mint(alice, 1);
        vm.startPrank(alice);
        token.approve(address(vault), 1);
        vault.stake(id, 1);
        vm.stopPrank();
        assertGt(vault.books(id).calledAt, 0, "a dust stake leaves the call");
        _rescueOnTime(loanId, p);
    }

    /// @dev Was test_FINDING_flashPumpClearsTheCall: the pool alone pumped above the post cannot end the call.
    function test_fix_poolPumpCannotClearTheCall() public {
        uint256 p = P1 * 38 / 100;
        (uint256 id, uint256 loanId) = _called(p);
        _spot(P1); // someone buys the pool up; the keeper's post is still low
        (,, bool thin) = vault.health(id);
        assertFalse(thin, "not thin at the higher price");
        vm.expectRevert(SeatVault2Fix.CallStands.selector);
        vault.callStake(id);
        token.mint(alice, 1);
        vm.startPrank(alice);
        token.approve(address(vault), 1);
        vault.stake(id, 1);
        vm.stopPrank();
        assertGt(vault.books(id).calledAt, 0, "the call stands");
        _spot(p); // and sells back
        _rescueOnTime(loanId, p);
    }

    /// @dev A keeper post alone above the pool cannot end it either.
    function test_fix_highPostAloneCannotClearTheCall() public {
        uint256 p = P1 * 38 / 100;
        (uint256 id,) = _called(p);
        skip(6 minutes);
        _post(p * 14 / 10); // the most one post may lift (+50%), well above the stake's need
        vm.expectRevert(SeatVault2Fix.CallStands.selector);
        vault.callStake(id);
    }

    /// @dev Once both prices are back, anyone can end the call, as before.
    function test_fix_callEndsWhenBothPricesRecover() public {
        uint256 p = P1 * 38 / 100;
        (uint256 id,) = _called(p);
        _move(p * 14 / 10); // 250 tokens at $0.532 cover $50.2 by 2.65x, over the 2x mark
        vault.callStake(id);
        assertEq(vault.books(id).calledAt, 0);
    }

    /// @dev Without a posted price from the last day the call cannot end (the stake is still taken).
    function test_fix_stalePostKeepsTheCall() public {
        uint256 p = P1 * 38 / 100;
        (uint256 id,) = _called(p);
        vm.warp(block.timestamp + 1 days + 1);
        _spot(p * 14 / 10);
        token.mint(alice, 1_000e18);
        vm.startPrank(alice);
        token.approve(address(vault), 1_000e18);
        try vault.stake(id, 1_000e18) {
            assertGt(vault.books(id).calledAt, 0, "no fresh post: the call stands");
        } catch {
            // a stale post may stop the stake itself (the line cannot be priced): the call is untouched either way
            assertGt(vault.books(id).calledAt, 0);
        }
        vm.stopPrank();
        _post(p * 14 / 10);
        vault.callStake(id);
        assertEq(vault.books(id).calledAt, 0, "fresh post, healthy at both prices");
    }
}

/// @notice The random runs again on SeatVault2Fix: books add up, lenders lose nothing.
contract SeatInvariantFixTest is SeatInvariantTest {
    function _newVault() internal override returns (SeatVault2) {
        return SeatVault2(
            address(
                new SeatVault2Fix(
                    IMiraiPool(address(pool)),
                    IERC20(address(usdg)),
                    IIdentityRegistry(address(registry)),
                    IERC20(address(token)),
                    ISeatMarket(address(market)),
                    operator,
                    admin
                )
            )
        );
    }
}
