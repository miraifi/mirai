// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabUSD} from "../../src/lab/LabUSD.sol";
import {LabIdentityRegistry} from "../../src/lab/LabIdentityRegistry.sol";
import {LabReputationRegistry} from "../../src/lab/LabReputationRegistry.sol";
import {LabDefaultRegistry} from "../../src/lab/LabDefaultRegistry.sol";
import {LabCreditLine} from "../../src/lab/LabCreditLine.sol";
import {LabCreditBacker} from "../../src/lab/LabCreditBacker.sol";
import {LabRepayFirstPayee} from "../../src/lab/LabRepayFirstPayee.sol";
import {LabCreditMatchedLiquidity} from "../../src/lab/LabCreditMatchedLiquidity.sol";
import {LabRangePositions} from "../../src/lab/LabRange.sol";
import {LabLaunchKit} from "../../src/lab/LabLaunchKit.sol";
import {LabLiquidityLocker} from "../../src/lab/LabLiquidityLocker.sol";
import {LabLaunchDirectory} from "../../src/lab/LabLaunchDirectory.sol";
import {LabLaunchDeclarations} from "../../src/lab/LabLaunchDeclarations.sol";
import {LabLaunchpad} from "../../src/lab/LabLaunchpad.sol";
import {LabFactory} from "../../src/lab/LabFactory.sol";
import {LabIncomeVerifier, LabCreditLeafVerifier} from "../../src/lab/LabProofs.sol";

/// @title Deploys the whole MIRAI Lab with CREATE2 salts, so the same deployer factory gives the same addresses on
///        every chain. Used by DeployLab.s.sol and by the tests. Pass existing ERC-8004 registries to use them, or the
///        zero address to deploy the lab's own.
library LabStack {
    uint64 internal constant VOID_WINDOW = 1 days;

    struct Lab {
        address labUsd;
        address identity;
        address reputation;
        address defaultRegistry;
        address lineImpl;
        address backerImpl;
        address payeeImpl;
        address cmlImpl;
        address positions;
        address factory;
        address kit;
        address locker;
        address directory;
        address declarations;
        address launchpad;
        address incomeVerifier;
        address creditLeafVerifier;
    }

    function salt(string memory name) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("mirai.lab.v1.", name));
    }

    function deploy(address identity, address reputation) internal returns (Lab memory l) {
        l.labUsd = address(new LabUSD{salt: salt("LabUSD")}());
        l.identity = identity != address(0) ? identity : address(new LabIdentityRegistry{salt: salt("LabIdentityRegistry")}());
        l.reputation = reputation != address(0) ? reputation : address(new LabReputationRegistry{salt: salt("LabReputationRegistry")}(l.identity));
        l.defaultRegistry = address(new LabDefaultRegistry{salt: salt("LabDefaultRegistry")}(l.identity, VOID_WINDOW));
        l.lineImpl = address(new LabCreditLine{salt: salt("LabCreditLine")}());
        l.backerImpl = address(new LabCreditBacker{salt: salt("LabCreditBacker")}());
        l.payeeImpl = address(new LabRepayFirstPayee{salt: salt("LabRepayFirstPayee")}());
        l.cmlImpl = address(new LabCreditMatchedLiquidity{salt: salt("LabCreditMatchedLiquidity")}());
        l.positions = address(new LabRangePositions{salt: salt("LabRangePositions")}());
        l.factory = address(
            new LabFactory{salt: salt("LabFactory")}(
                l.lineImpl, l.backerImpl, l.payeeImpl, l.cmlImpl, l.identity, l.labUsd, l.defaultRegistry, l.positions
            )
        );
        l.kit = address(new LabLaunchKit{salt: salt("LabLaunchKit")}());
        l.locker = address(new LabLiquidityLocker{salt: salt("LabLiquidityLocker")}(l.positions));
        l.directory = address(new LabLaunchDirectory{salt: salt("LabLaunchDirectory")}());
        l.declarations = address(new LabLaunchDeclarations{salt: salt("LabLaunchDeclarations")}(l.directory));
        l.launchpad = address(new LabLaunchpad{salt: salt("LabLaunchpad")}(l.labUsd, l.kit, l.locker, l.directory, l.declarations));
        l.incomeVerifier = address(new LabIncomeVerifier{salt: salt("LabIncomeVerifier")}());
        l.creditLeafVerifier = address(new LabCreditLeafVerifier{salt: salt("LabCreditLeafVerifier")}());
    }
}
