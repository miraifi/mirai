// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabDefaultRegistry} from "../../src/lab/LabDefaultRegistry.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {IAgentDefaultRegistry} from "../../src/lab/interfaces/IAgentDefaultRegistry.sol";

/// ERC-8461: records, voids, cures, primaries and counts under trusted primaries.
contract LabDefaultRegistryTest is LabBase {
    address internal reporter = makeAddr("reporter");
    address internal servicer = makeAddr("servicer");
    address internal other = makeAddr("other");
    bytes32 internal constant REF = keccak256("loan-1");

    function _trusted(address a) internal pure returns (address[] memory t) {
        t = new address[](1);
        t[0] = a;
    }

    function test_recordAndCountProvisionalThenOpen() public {
        vm.prank(reporter);
        uint256 id = dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        assertEq(id, 1);
        (uint256 o, uint256 c, uint256 p) = dreg.agentDefaults(7, _trusted(reporter));
        assertEq(o + c, 0);
        assertEq(p, 1);
        vm.warp(block.timestamp + 1 days);
        (o, c, p) = dreg.agentDefaults(7, _trusted(reporter));
        assertEq(o, 1);
        assertEq(p, 0);
        (o,,) = dreg.ownerDefaults(owner, _trusted(reporter));
        assertEq(o, 1);
        (o, c, p) = dreg.agentDefaults(7, _trusted(other));
        assertEq(o + c + p, 0, "records under other primaries are not counted");
    }

    function test_rejectsBadInputAndDuplicateRef() public {
        vm.startPrank(reporter);
        vm.expectRevert(LabDefaultRegistry.LabZeroOwner.selector);
        dreg.recordDefault(7, address(0), address(usd), 5e6, REF);
        vm.expectRevert(LabDefaultRegistry.LabZeroPrincipal.selector);
        dreg.recordDefault(7, owner, address(usd), 0, REF);
        vm.expectRevert(LabDefaultRegistry.LabZeroLoanRef.selector);
        dreg.recordDefault(7, owner, address(usd), 5e6, bytes32(0));
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        vm.expectRevert(abi.encodeWithSelector(LabDefaultRegistry.LabDuplicateLoanRef.selector, 1));
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        vm.stopPrank();
    }

    function test_voidWithinWindowFreesRef() public {
        vm.prank(reporter);
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        vm.prank(stranger);
        vm.expectRevert(LabDefaultRegistry.LabNotReporterOrPrimary.selector);
        dreg.voidRecord(1);
        vm.prank(reporter);
        dreg.voidRecord(1);
        (uint256 o, uint256 c, uint256 p) = dreg.agentDefaults(7, _trusted(reporter));
        assertEq(o + c + p, 0);
        vm.prank(reporter);
        assertEq(dreg.recordDefault(7, owner, address(usd), 5e6, REF), 2);
        vm.warp(block.timestamp + 1 days);
        vm.prank(reporter);
        vm.expectRevert(LabDefaultRegistry.LabVoidWindowOver.selector);
        dreg.voidRecord(2);
    }

    function test_cureOnceThenFixed() public {
        vm.prank(reporter);
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        vm.prank(reporter);
        dreg.recordCure(1, 5e6);
        IAgentDefaultRegistry.DefaultRecord memory r = dreg.getRecord(1);
        assertEq(r.recovered, 5e6);
        assertGt(r.curedAt, 0);
        (, uint256 c,) = dreg.agentDefaults(7, _trusted(reporter));
        assertEq(c, 1);
        vm.prank(reporter);
        vm.expectRevert(LabDefaultRegistry.LabAlreadyCured.selector);
        dreg.recordCure(1, 1);
        vm.prank(reporter);
        vm.expectRevert(LabDefaultRegistry.LabAlreadyCured.selector);
        dreg.voidRecord(1);
    }

    function test_primaryNeedsAcceptanceAndRecordsDoNotMove() public {
        vm.prank(reporter);
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        vm.prank(reporter);
        dreg.setPrimary(servicer);
        assertEq(dreg.primaryOf(reporter), reporter, "a proposal changes nothing");
        vm.prank(other);
        vm.expectRevert(LabDefaultRegistry.LabNotProposed.selector);
        dreg.acceptPrimary(reporter);
        vm.prank(servicer);
        dreg.acceptPrimary(reporter);
        assertEq(dreg.primaryOf(reporter), servicer);
        vm.prank(reporter);
        dreg.recordDefault(8, owner, address(usd), 1e6, keccak256("loan-2"));
        assertEq(dreg.getRecord(1).primary, reporter);
        assertEq(dreg.getRecord(2).primary, servicer);
        // the primary may cure its reporter's record, and drop the reporter
        vm.prank(servicer);
        dreg.recordCure(2, 0);
        vm.prank(servicer);
        dreg.dropReporter(reporter);
        assertEq(dreg.primaryOf(reporter), reporter);
    }

    function test_trustedListedTwiceCountsOnce() public {
        vm.prank(reporter);
        dreg.recordDefault(7, owner, address(usd), 5e6, REF);
        address[] memory t = new address[](2);
        t[0] = reporter;
        t[1] = reporter;
        (,, uint256 p) = dreg.agentDefaults(7, t);
        assertEq(p, 1);
    }

    function test_listingPages() public {
        vm.startPrank(reporter);
        for (uint256 i; i < 5; ++i) dreg.recordDefault(7, owner, address(usd), 1e6, keccak256(abi.encode(i)));
        vm.stopPrank();
        uint256[] memory page = dreg.recordsOfAgent(7, 1, 2);
        assertEq(page.length, 2);
        assertEq(page[0], 2);
        assertEq(page[1], 3);
        assertEq(dreg.recordsOfAgent(7, 5, 2).length, 0);
        assertEq(dreg.recordsOfOwner(owner, 3, 10).length, 2);
        vm.expectRevert(abi.encodeWithSelector(LabDefaultRegistry.LabNoSuchRecord.selector, 99));
        dreg.getRecord(99);
    }

    function test_lineReportsItsDefaultAndAdminCures() public {
        LabCreditLine line = _line(10e6);
        uint256 agent = _agent(owner);
        vm.prank(lender);
        line.setCreditLimit(agent, 5e6);
        vm.prank(owner);
        uint256 loan = line.borrow(agent, 2e6, 7 days, owner, type(uint256).max);
        vm.warp(line.loanInfo(loan).defaultableAt);
        line.markDefault(loan);
        uint256 rid = line.defaultRecordOf(loan);
        IAgentDefaultRegistry.DefaultRecord memory r = dreg.getRecord(rid);
        assertEq(r.reporter, address(line));
        assertEq(r.owner, owner);
        assertEq(r.principal, 2e6);
        assertEq(r.loanRef, keccak256(abi.encode(block.chainid, address(line), loan)));
        vm.prank(lender);
        line.cureDefault(loan);
        assertGt(dreg.getRecord(rid).curedAt, 0);
    }

    function testFuzz_countsSplitEveryLiveRecord(uint8 n, uint8 cures, uint32 elapsed) public {
        n = uint8(bound(n, 1, 20));
        cures = uint8(bound(cures, 0, n));
        vm.startPrank(reporter);
        for (uint256 i; i < n; ++i) dreg.recordDefault(9, owner, address(usd), 1e6, keccak256(abi.encode("r", i)));
        for (uint256 i; i < cures; ++i) dreg.recordCure(i + 1, 0);
        vm.stopPrank();
        vm.warp(block.timestamp + elapsed);
        (uint256 o, uint256 c, uint256 p) = dreg.agentDefaults(9, _trusted(reporter));
        assertEq(o + c + p, n);
        assertEq(c, cures);
        if (elapsed >= 1 days) assertEq(p, 0);
        else assertEq(o, 0);
    }
}
