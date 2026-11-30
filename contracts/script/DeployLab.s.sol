// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LabStack} from "./lab/LabStack.sol";
import {LabUSD} from "../src/lab/LabUSD.sol";
import {LabIdentityRegistry} from "../src/lab/LabIdentityRegistry.sol";
import {LabDefaultRegistry} from "../src/lab/LabDefaultRegistry.sol";
import {LabCreditLine} from "../src/lab/LabCreditLine.sol";
import {LabCreditBacker} from "../src/lab/LabCreditBacker.sol";
import {LabRepayFirstPayee} from "../src/lab/LabRepayFirstPayee.sol";
import {LabFactory} from "../src/lab/LabFactory.sol";
import {LabLaunchpad} from "../src/lab/LabLaunchpad.sol";
import {LabLiquidityLocker} from "../src/lab/LabLiquidityLocker.sol";
import {LabCreditMatchedLiquidity} from "../src/lab/LabCreditMatchedLiquidity.sol";
import {LabRangePool} from "../src/lab/LabRange.sol";
import {LabIncomeVerifier, LabCreditLeafVerifier} from "../src/lab/LabProofs.sol";
import {IIncomeStatementVerifier} from "../src/lab/interfaces/IIncomeStatementVerifier.sol";

/// @title Deploys MIRAI Lab (ERC-8458 to ERC-8467 reference contracts) with CREATE2 salts.
/// @notice Chains: the Robinhood Chain testnet (46630) or a local anvil (31337). It refuses any other chain, and on
///         anvil it then runs each draft's flow once with anvil's well-known test keys. It writes the addresses to
///         contracts/deployments/lab-<chainId>.json. See lab/DEPLOY.md.
///
///         Optional env: LAB_IDENTITY_REGISTRY and LAB_REPUTATION_REGISTRY to use existing ERC-8004 registries
///         instead of the lab's own; LAB_DEMO=0 to skip the anvil demo.
contract DeployLab is Script {
    // anvil test keys (accounts 1 to 3) and a fixed test key for the writer; used only when block.chainid == 31337
    uint256 internal constant OWNER_PK = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    uint256 internal constant BACKER_PK = 0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a;
    uint256 internal constant PAYER_PK = 0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6;
    uint256 internal constant WRITER_PK = 0x47e179ec197488593b187f8a79e8758113d3ae9e0d8e4f2f1d6b9b2f3c0b8f4e;

    LabStack.Lab internal lab;

    function run() external {
        require(block.chainid == 46630 || block.chainid == 31337, "DeployLab: testnet 46630 or anvil 31337 only");
        address predicted = vm.computeCreate2Address(LabStack.salt("LabUSD"), keccak256(type(LabUSD).creationCode));
        require(predicted.code.length == 0, "DeployLab: the lab is already deployed on this chain (see lab-<chainId>.json)");

        address identity = vm.envOr("LAB_IDENTITY_REGISTRY", address(0));
        address reputation = vm.envOr("LAB_REPUTATION_REGISTRY", address(0));
        uint256 fromBlock = block.number;

        vm.startBroadcast();
        lab = LabStack.deploy(identity, reputation);
        vm.stopBroadcast();

        _write(fromBlock);
        if (block.chainid == 31337 && vm.envOr("LAB_DEMO", uint256(1)) == 1) _demo();
    }

    function _write(uint256 fromBlock) internal {
        string memory k = "lab";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "fromBlock", fromBlock);
        vm.serializeAddress(k, "labUsd", lab.labUsd);
        vm.serializeAddress(k, "identity", lab.identity);
        vm.serializeAddress(k, "reputation", lab.reputation);
        vm.serializeAddress(k, "defaultRegistry", lab.defaultRegistry);
        vm.serializeAddress(k, "lineImpl", lab.lineImpl);
        vm.serializeAddress(k, "backerImpl", lab.backerImpl);
        vm.serializeAddress(k, "payeeImpl", lab.payeeImpl);
        vm.serializeAddress(k, "cmlImpl", lab.cmlImpl);
        vm.serializeAddress(k, "positions", lab.positions);
        vm.serializeAddress(k, "factory", lab.factory);
        vm.serializeAddress(k, "kit", lab.kit);
        vm.serializeAddress(k, "locker", lab.locker);
        vm.serializeAddress(k, "directory", lab.directory);
        vm.serializeAddress(k, "declarations", lab.declarations);
        vm.serializeAddress(k, "launchpad", lab.launchpad);
        vm.serializeAddress(k, "incomeVerifier", lab.incomeVerifier);
        string memory json = vm.serializeAddress(k, "creditLeafVerifier", lab.creditLeafVerifier);
        string memory path = string.concat(vm.projectRoot(), "/deployments/lab-", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);
        console2.log("MIRAI Lab deployed; addresses in", path);
    }

    // ───────────────────────── anvil demo: each draft once ─────────────────────────

    uint256 internal agent;
    LabCreditLine internal line;
    uint256 internal firstLoan;

    function _demo() internal {
        _identity();
        _creditLine();
        _backer();
        _payee();
        _defaults();
        _launch();
        _cml();
        _proofs();
    }

    function _identity() internal {
        // ERC-8004 identity for the test agent, owned by OWNER; it names the income writer (ERC-8458)
        vm.startBroadcast(OWNER_PK);
        agent = LabIdentityRegistry(lab.identity).register("data:application/json;base64,eyJuYW1lIjoibGFiLWFnZW50In0=");
        LabIdentityRegistry(lab.identity).setMetadata(agent, "incomeWriter", abi.encode(vm.addr(WRITER_PK)));
        vm.stopBroadcast();
        console2.log("agent", agent);
    }

    function _creditLine() internal {
        // ERC-8460: the lender (deployer) makes a line, funds it and sets the agent's limit; the agent borrows, repays
        LabUSD usd = LabUSD(lab.labUsd);
        vm.startBroadcast();
        line = LabCreditLine(LabFactory(lab.factory).createLine(100, 60, 30 days));
        usd.mint(address(line), 5e6);
        line.setCreditLimit(agent, 5e6);
        vm.stopBroadcast();
        vm.startBroadcast(OWNER_PK);
        firstLoan = line.borrow(agent, 2e6, 1 days, vm.addr(OWNER_PK), line.quote(agent, 2e6, 1 days));
        usd.mint(vm.addr(OWNER_PK), 1e6);
        usd.approve(address(line), line.amountDue(firstLoan));
        line.repay(firstLoan, line.amountDue(firstLoan));
        vm.stopBroadcast();
        console2.log("ERC-8460 loan repaid", firstLoan);
    }

    function _backer() internal {
        // ERC-8467: a backer stands behind the agent's line with the owner's signed consent
        LabUSD usd = LabUSD(lab.labUsd);
        vm.startBroadcast(BACKER_PK);
        LabCreditBacker backer = LabCreditBacker(LabFactory(lab.factory).createBacker(5e6, 30 days));
        usd.mint(address(backer), 5e6);
        backer.approveLender(address(line), 3e6);
        vm.stopBroadcast();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 digest = line.consentDigest(agent, address(backer), 3e6, line.consentNonce(agent), deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        vm.startBroadcast(BACKER_PK);
        backer.back(address(line), agent, 3e6, deadline, abi.encodePacked(r, s, v));
        vm.stopBroadcast();
        vm.startBroadcast(OWNER_PK);
        uint256 backed = line.borrow(agent, 1e6, 1 days, vm.addr(OWNER_PK), line.quote(agent, 1e6, 1 days));
        usd.approve(address(line), line.amountDue(backed));
        line.repay(backed, line.amountDue(backed));
        vm.stopBroadcast();
        console2.log("ERC-8467 backed loan repaid", backed);
    }

    function _payee() internal {
        // ERC-8464: the agent's payee repays the line from revenue first, then forwards the rest to the owner
        vm.startBroadcast(OWNER_PK);
        LabRepayFirstPayee payee = LabRepayFirstPayee(LabFactory(lab.factory).createPayee(agent));
        payee.addCreditor{gas: 1_000_000}(address(line), 5_000);
        line.borrow(agent, 1e6, 1 days, vm.addr(OWNER_PK), line.quote(agent, 1e6, 1 days));
        vm.stopBroadcast();
        vm.startBroadcast(PAYER_PK);
        LabUSD(lab.labUsd).payAsCustomer(address(payee), 5e6);
        payee.sweep{gas: 3_000_000}(lab.labUsd);
        vm.stopBroadcast();
        console2.log("ERC-8464 swept; open loan now", line.openLoanOf(agent));
    }

    function _defaults() internal {
        // ERC-8461: a reporter records a default and cures it; another record is voided within the window
        LabDefaultRegistry dreg = LabDefaultRegistry(lab.defaultRegistry);
        address owner = vm.addr(OWNER_PK);
        vm.startBroadcast(BACKER_PK);
        uint256 rec = dreg.recordDefault(agent, owner, lab.labUsd, 1e6, keccak256(abi.encode(block.chainid, address(0xdead), uint256(1))));
        dreg.recordCure(rec, 1e6);
        uint256 rec2 = dreg.recordDefault(agent, owner, lab.labUsd, 1e6, keccak256(abi.encode(block.chainid, address(0xdead), uint256(2))));
        dreg.voidRecord(rec2);
        vm.stopBroadcast();
        console2.log("ERC-8461 records", rec, rec2);
    }

    function _launch() internal {
        // ERC-8459 / ERC-8462 / ERC-8463: launch a token, lock its liquidity, trade, claim the creator fees
        LabUSD usd = LabUSD(lab.labUsd);
        LabLaunchpad pad = LabLaunchpad(lab.launchpad);
        vm.startBroadcast(OWNER_PK);
        usd.mint(vm.addr(OWNER_PK), 5e6);
        usd.approve(address(pad), 5e6);
        LabLaunchpad.LaunchParams memory p;
        p.name = "Lab Demo";
        p.symbol = "LDEMO";
        p.quoteIn = 5e6;
        p.lockSeconds = 1 days;
        (address token,, uint256 lockId,) = pad.launch(p);
        LabLiquidityLocker(lab.locker).extendLiquidityLock(lockId, uint64(block.timestamp + 2 days));
        vm.stopBroadcast();
        vm.startBroadcast(PAYER_PK);
        usd.mint(vm.addr(PAYER_PK), 2e6);
        usd.approve(address(pad), 2e6);
        pad.buy(token, 2e6, 1, vm.addr(PAYER_PK));
        pad.claim(token, lab.labUsd);
        vm.stopBroadcast();
        console2.log("ERC-8459 launched token", token);
        console2.log("ERC-8463 lock", lockId);
    }

    function _cml() internal {
        // ERC-8465: the lender makes a mock market and an escrow; the holder opens, fees apply, the holder closes
        LabUSD usd = LabUSD(lab.labUsd);
        vm.startBroadcast();
        (address base, address feed,, address pool) = LabFactory(lab.factory).createMarket("Lab Stock", "LSTK", 1e6);
        LabCreditMatchedLiquidity cml = LabCreditMatchedLiquidity(LabFactory(lab.factory).createCml(address(0), _terms()));
        usd.mint(address(cml), 5e6);
        cml.setPool{gas: 1_000_000}(pool, feed, address(0));
        IERC20(base).transfer(vm.addr(OWNER_PK), 1_000e18);
        vm.stopBroadcast();
        vm.startBroadcast(OWNER_PK);
        IERC20(base).approve(address(cml), 400e18);
        uint256 pid = cml.open{gas: 3_000_000}(pool, 400e18, 2e6, -887272, 887272, agent);
        vm.stopBroadcast();
        vm.startBroadcast(PAYER_PK);
        usd.mint(vm.addr(PAYER_PK), 3e6);
        usd.approve(pool, 3e6);
        LabRangePool(pool).swap(false, 3e6, 1, vm.addr(PAYER_PK));
        cml.applyFees(pid);
        vm.stopBroadcast();
        vm.startBroadcast(OWNER_PK);
        usd.mint(vm.addr(OWNER_PK), 5e6);
        usd.approve(address(cml), cml.position(pid).owed);
        cml.close(pid);
        vm.stopBroadcast();
        console2.log("ERC-8465 position closed", pid);
    }

    function _terms() internal pure returns (LabCreditMatchedLiquidity.Terms memory) {
        return LabCreditMatchedLiquidity.Terms({
            maxPriceAge: 1 days,
            unwindBps: 11_000,
            gapBps: 1_000,
            ltvBps: 5_000,
            chargeBps: 100,
            term: 7 days,
            handoverDelay: 14 days
        });
    }

    function _proofs() internal {
        // ERC-8458 / ERC-8466: check one payment and one loan leaf against roots on chain
        IIncomeStatementVerifier.Payment memory pay = IIncomeStatementVerifier.Payment(
            block.chainid, lab.labUsd, agent, vm.addr(OWNER_PK), vm.addr(PAYER_PK), vm.addr(OWNER_PK), 5e6, uint64(block.timestamp), bytes32(uint256(1)), 0
        );
        LabIncomeVerifier iv = LabIncomeVerifier(lab.incomeVerifier);
        vm.startBroadcast(PAYER_PK);
        bool ok = iv.verifyPayment(iv.leafHash(pay), new bytes32[](0), pay);
        vm.stopBroadcast();
        require(ok, "income proof");
        LabCreditLeafVerifier.CreditLeaf memory leaf = LabCreditLeafVerifier.CreditLeaf(
            block.chainid, address(line), agent, firstLoan, 2e6, uint64(block.timestamp), uint64(block.timestamp), 1, bytes32(uint256(2)), 0
        );
        LabCreditLeafVerifier cv = LabCreditLeafVerifier(lab.creditLeafVerifier);
        require(cv.verifyLoan(cv.leafHash(leaf), new bytes32[](0), leaf), "credit proof");
        console2.log("ERC-8458 and ERC-8466 proofs checked");
    }
}
