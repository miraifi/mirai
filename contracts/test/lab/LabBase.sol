// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {LabStack} from "../../script/lab/LabStack.sol";
import {LabUSD} from "../../src/lab/LabUSD.sol";
import {LabIdentityRegistry} from "../../src/lab/LabIdentityRegistry.sol";
import {LabReputationRegistry} from "../../src/lab/LabReputationRegistry.sol";
import {LabDefaultRegistry} from "../../src/lab/LabDefaultRegistry.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {LabCreditBacker} from "../../src/lab/LabCreditBacker.sol";
import {LabFactory} from "../../src/lab/LabFactory.sol";
import {LabLaunchpad} from "../../src/lab/LabLaunchpad.sol";
import {LabLiquidityLocker} from "../../src/lab/LabLiquidityLocker.sol";
import {LabLaunchDeclarations} from "../../src/lab/LabLaunchDeclarations.sol";
import {LabLaunchDirectory} from "../../src/lab/LabLaunchDirectory.sol";
import {LabRangePositions} from "../../src/lab/LabRange.sol";

abstract contract LabBase is Test {
    LabStack.Lab internal lab;
    LabUSD internal usd;
    LabIdentityRegistry internal idr;
    LabReputationRegistry internal rep;
    LabDefaultRegistry internal dreg;
    LabFactory internal factory;
    LabLaunchpad internal pad;
    LabLiquidityLocker internal locker;
    LabLaunchDeclarations internal decl;
    LabLaunchDirectory internal dir;
    LabRangePositions internal pm;

    uint256 internal ownerPk = 0xA11CE;
    address internal owner;
    address internal lender = makeAddr("lender");
    address internal stranger = makeAddr("stranger");
    address internal payer = makeAddr("payer");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        owner = vm.addr(ownerPk);
        lab = LabStack.deploy(address(0), address(0));
        usd = LabUSD(lab.labUsd);
        idr = LabIdentityRegistry(lab.identity);
        rep = LabReputationRegistry(lab.reputation);
        dreg = LabDefaultRegistry(lab.defaultRegistry);
        factory = LabFactory(lab.factory);
        pad = LabLaunchpad(lab.launchpad);
        locker = LabLiquidityLocker(lab.locker);
        decl = LabLaunchDeclarations(lab.declarations);
        dir = LabLaunchDirectory(lab.directory);
        pm = LabRangePositions(lab.positions);
    }

    function _agent(address who) internal returns (uint256 id) {
        vm.prank(who);
        id = idr.register("data:application/json;base64,e30=");
    }

    function _usd(address who, uint256 amount) internal {
        deal(address(usd), who, usd.balanceOf(who) + amount, true);
    }

    /// @dev A line made by `lender` at 1% per 30 days, 3 days of grace, terms up to 30 days, funded with `funds`.
    function _line(uint256 funds) internal returns (LabCreditLine line) {
        vm.prank(lender);
        line = LabCreditLine(factory.createLine(100, 3 days, 30 days));
        _usd(address(line), funds);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}
