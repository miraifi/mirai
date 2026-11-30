// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IAgentCreditLine} from "../../src/lab/interfaces/IAgentCreditLine.sol";
import {IBackedCreditLine, ICreditBacker} from "../../src/lab/interfaces/IBackedCreditLine.sol";
import {IAgentDefaultRegistry} from "../../src/lab/interfaces/IAgentDefaultRegistry.sol";
import {ICreatorFeeRights} from "../../src/lab/interfaces/ICreatorFeeRights.sol";
import {ILiquidityLocks} from "../../src/lab/interfaces/ILiquidityLocks.sol";
import {ILaunchDeclarations} from "../../src/lab/interfaces/ILaunchDeclarations.sol";
import {IRepayFirstPayee} from "../../src/lab/interfaces/IRepayFirst.sol";
import {ICreditMatchedLiquidity} from "../../src/lab/interfaces/ICreditMatchedLiquidity.sol";
import {IIncomeStatementVerifier} from "../../src/lab/interfaces/IIncomeStatementVerifier.sol";

/// The ERC-165 ids of the drafts' interfaces. The same values are in server/lab/actions.mjs (INTERFACE_IDS), so the
/// lab's interface check and the contracts agree.
contract LabInterfaceIdsTest is Test {
    function test_ids() public pure {
        assertEq(type(IAgentCreditLine).interfaceId, bytes4(0x34fe3856));
        assertEq(type(IBackedCreditLine).interfaceId, bytes4(0x9a4b754b));
        assertEq(type(ICreditBacker).interfaceId, bytes4(0xf9e9ae69));
        assertEq(type(IAgentDefaultRegistry).interfaceId, bytes4(0x95030b12));
        assertEq(type(ICreatorFeeRights).interfaceId, bytes4(0xaae48ac7));
        assertEq(type(ILiquidityLocks).interfaceId, bytes4(0x15d36c4a));
        assertEq(type(ILaunchDeclarations).interfaceId, bytes4(0x84164db3));
        assertEq(type(IRepayFirstPayee).interfaceId, bytes4(0xb5649e43));
        assertEq(type(ICreditMatchedLiquidity).interfaceId, bytes4(0x5ff5a6f0));
        assertEq(type(IIncomeStatementVerifier).interfaceId, bytes4(0xcc3df75f));
    }
}
