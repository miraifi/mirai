// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {StockVault3Test} from "./StockVault3.t.sol";
import {StockVault3} from "../../src/v3/StockVault3.sol";
import {StockVault3Fix} from "../../src/v3/StockVault3Fix.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";

/// @notice Every StockVault3 test again on StockVault3Fix, plus the stock F1 case of the 22 Dec 2026 review.
contract StockVault3FixTest is StockVault3Test {
    function _newVault() internal override returns (StockVault3) {
        return StockVault3(
            address(
                new StockVault3Fix(
                    IMiraiPool(address(pool)),
                    IERC20(address(usdg)),
                    IIdentityRegistry(address(registry)),
                    stockTreasury,
                    admin
                )
            )
        );
    }

    /// @dev Was test_FINDING_Q3_failedHookThenNextDefault_returnsFirstCollateral. The hook of the first default
    ///      fails (the issuer paused transfers); the borrower then marks the second loan first. The vault must keep
    ///      exactly what it keeps in the keeper's order, and hand back nothing early.
    function test_fix_failedHookThenNextDefault_keepsCollateralForBoth() public {
        _lock(alicePk, id, 4e18); // $400 -> a $200 line
        uint256 l1 = _draw(alice, id, 80 * USD, TERM);
        uint256 l2 = _draw(alice, id, 80 * USD, TERM);
        vm.warp(uint256(pool.loans(l2).defaultableAt) + 1);
        feed.setPrice(100e8);

        vm.mockCallRevert(address(tok), abi.encodeWithSelector(IERC20.transfer.selector), bytes("paused"));
        pool.markDefault(l1);
        assertFalse(vault.defaultProcessed(l1), "hook failed, the pool went on");
        vm.clearMockedCalls();

        uint256 snap = vm.snapshotState();
        vault.processDefault(l1); // the keeper's order
        pool.markDefault(l2);
        uint256 rightKept = tok.balanceOf(stockTreasury);
        uint256 rightBack = tok.balanceOf(alice);
        assertFalse(vault.positions(id).open);
        assertGt(rightKept, 0);
        vm.revertToState(snap);

        vm.prank(alice); // the borrower's order
        pool.markDefault(l2);
        assertTrue(vault.defaultProcessed(l2));
        assertTrue(vault.positions(id).open, "l1 is not settled yet: nothing goes back");
        vm.prank(alice);
        vm.expectRevert(StockVault3.DefaultPending.selector);
        vault.close(id);
        vault.processDefault(l1);
        assertFalse(vault.positions(id).open);
        assertEq(tok.balanceOf(stockTreasury), rightKept, "kept as in the keeper's order");
        assertEq(tok.balanceOf(alice), rightBack, "returned as in the keeper's order");
    }
}
