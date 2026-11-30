// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPool} from "../src/MiraiPool.sol";
import {Consent, Loan, LoanStatus} from "../src/MiraiTypes.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IMiraiAgentPool} from "../src/v2/agent/interfaces/IMiraiAgentPool.sol";
import {AutoRepay} from "../src/v2/agent/AutoRepay.sol";
import {LineKey} from "../src/v2/agent/LineKey.sol";
import {AgentLease} from "../src/v2/agent/AgentLease.sol";
import {IncomeRouter} from "../src/v2/agent/IncomeRouter.sol";
import {MockRegistry} from "../test/mocks/MockRegistry.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";

/// @notice Deploys the agent-side v2 contracts (AutoRepay, LineKey, AgentLease, IncomeRouter) next to an existing
///         MiraiPool. Nothing in the pool changes; see contracts/docs-v2-agent.md for the owner calls that follow.
/// @dev Environment:
///        V2A_POOL           the MiraiPool address (required)
///        V2A_GUARDIAN       the address that may halt AutoRepay / IncomeRouter / AgentLease for <= 14 days (required)
///        V2A_REPAY_WINDOW   seconds before a due time the repay window opens (default 21600 = 6 hours)
///        PRIVATE_KEY        optional; otherwise pass --account / --private-key / --ledger to forge
///      Robinhood Chain mainnet (4663) is refused unless V2A_ALLOW_MAINNET=true, which only the protocol owner may
///      decide to set.
///        forge script script/DeployV2Agent.s.sol:DeployV2Agent --rpc-url <rpc> --broadcast
contract DeployV2Agent is Script {
    function run() external returns (AutoRepay ar, LineKey lk, AgentLease al, IncomeRouter ir) {
        if (block.chainid == 4663) {
            require(vm.envOr("V2A_ALLOW_MAINNET", false), "DeployV2Agent: mainnet needs V2A_ALLOW_MAINNET=true");
        }
        IMiraiAgentPool pool = IMiraiAgentPool(vm.envAddress("V2A_POOL"));
        address guardian = vm.envAddress("V2A_GUARDIAN");
        uint256 window = vm.envOr("V2A_REPAY_WINDOW", uint256(6 hours));
        require(address(pool).code.length != 0, "DeployV2Agent: no pool code");

        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        ar = new AutoRepay(pool, guardian, window);
        lk = new LineKey(pool);
        al = new AgentLease(pool, guardian);
        ir = new IncomeRouter(pool, guardian, window);
        vm.stopBroadcast();

        console2.log("chainId      ", block.chainid);
        console2.log("pool         ", address(pool));
        console2.log("guardian     ", guardian);
        console2.log("window (s)   ", window);
        console2.log("AutoRepay    ", address(ar));
        console2.log("LineKey      ", address(lk));
        console2.log("AgentLease   ", address(al));
        console2.log("IncomeRouter ", address(ir));
        console2.log("next (pool owner, recommended): pool.setCustodian(AgentLease, true)");
    }
}

/// @notice Local anvil run: deploys mocks + MiraiPool + the v2 agent contracts and walks one full flow in two phases
///         (anvil's clock is moved between them). Uses anvil's public development keys. Anvil only.
/// @dev Phase 1:  forge script script/DeployV2Agent.s.sol:DeployV2AgentLocal --rpc-url http://127.0.0.1:8551 --broadcast
///      then:     cast rpc evm_increaseTime 68400 --rpc-url http://127.0.0.1:8551 && cast rpc evm_mine --rpc-url ...
///      Phase 2:  V2A_POOL=.. V2A_AUTOREPAY=.. V2A_LINEKEY=.. V2A_LEASE=.. V2A_ROUTER=.. V2A_AGENT_A=.. V2A_AGENT_B=..
///                forge script script/DeployV2Agent.s.sol:DeployV2AgentLocal --sig "phase2()" --rpc-url ... --broadcast
///      Phase 1 prints the exports for phase 2.
contract DeployV2AgentLocal is Script {
    string internal constant ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

    struct Actors {
        uint256 deployer; // pool owner, lender, sponsor, keeper, guardian
        uint256 alice; // agent owner
        uint256 holder; // the agent's hot key (LineKey holder)
        uint256 wallet; // the agent's declared wallet (AutoRepay wallet plan)
        uint256 renter; // renter and x402 client and merchant
    }

    struct Deployed {
        MockRegistry registry;
        MockUSDG usdg;
        MiraiPool pool;
        AutoRepay ar;
        LineKey lk;
        AgentLease al;
        IncomeRouter ir;
        uint256 sponsorId;
        uint256 agentA;
        uint256 agentB;
    }

    function _actors() internal pure returns (Actors memory a) {
        a.deployer = vm.deriveKey(ANVIL_MNEMONIC, 0);
        a.alice = vm.deriveKey(ANVIL_MNEMONIC, 1);
        a.holder = vm.deriveKey(ANVIL_MNEMONIC, 2);
        a.wallet = vm.deriveKey(ANVIL_MNEMONIC, 3);
        a.renter = vm.deriveKey(ANVIL_MNEMONIC, 4);
    }

    // ---------------------------------------------------------------------------------------------
    // Phase 1: deploy, wire, borrow, draw, pay income, rent
    // ---------------------------------------------------------------------------------------------

    function run() external {
        require(block.chainid == 31337, "DeployV2AgentLocal: anvil only");
        Actors memory k = _actors();
        Deployed memory d = _deployAll(k);
        (uint256 l1, uint256 lkLoan) = _wireAgentA(d, k);
        uint256 leaseLoan = _rentAgentB(d, k);
        address alice = vm.addr(k.alice);

        console2.log("== phase 1 done ==");
        console2.log("loan (owner, agent A)    ", l1);
        console2.log("loan (LineKey draw)      ", lkLoan);
        console2.log("loan (renter, agent B)   ", leaseLoan);
        console2.log("box of agent A           ", d.ir.boxOf(d.agentA));
        console2.log("set aside in box         ", d.ir.setAsideOf(d.agentA, alice));
        console2.log("forwarded to alice       ", d.usdg.balanceOf(alice) - 50e6);
        console2.log("agent B escrowed by lease", d.registry.ownerOf(d.agentB) == address(d.al));
        console2.log("agent B user (renter)    ", d.al.userOf(d.agentB));
        _logExports(d);
    }

    /// @dev Mocks, the pool, the four contracts; a lender, a root sponsor; alice's two agents with lines.
    function _deployAll(Actors memory k) internal returns (Deployed memory d) {
        address deployer = vm.addr(k.deployer);
        vm.startBroadcast(k.deployer);
        d.registry = new MockRegistry();
        d.usdg = new MockUSDG();
        d.pool = new MiraiPool(IERC20(address(d.usdg)), IIdentityRegistry(address(d.registry)), deployer);
        IMiraiAgentPool ip = IMiraiAgentPool(address(d.pool));
        d.ar = new AutoRepay(ip, deployer, 6 hours);
        d.lk = new LineKey(ip);
        d.al = new AgentLease(ip, deployer);
        d.ir = new IncomeRouter(ip, deployer, 6 hours);
        d.usdg.mint(deployer, 20_000e6);
        d.usdg.mint(vm.addr(k.wallet), 500e6);
        d.usdg.mint(vm.addr(k.renter), 2_000e6);
        d.usdg.approve(address(d.pool), type(uint256).max);
        d.pool.deposit(10_000e6, deployer, 0);
        d.sponsorId = d.registry.register();
        d.pool.enrollRoot(d.sponsorId, 5_000e6);
        d.pool.setCustodian(address(d.al), true);
        vm.stopBroadcast();

        vm.startBroadcast(k.alice);
        d.agentA = d.registry.register();
        d.agentB = d.registry.register();
        vm.stopBroadcast();
        _vouch(d, k, d.agentA, 1_000e6);
        _vouch(d, k, d.agentB, 500e6);
    }

    /// @dev Agent A: a declared wallet, LineKey as operator with a bounded key, an income plan, an owner loan, a key
    ///      draw to the merchant, the wallet's Repay-on-time plan, client income and a poke.
    function _wireAgentA(Deployed memory d, Actors memory k) internal returns (uint256 l1, uint256 lkLoan) {
        address alice = vm.addr(k.alice);
        address merchant = vm.addr(k.renter);
        vm.startBroadcast(k.alice);
        d.registry.setAgentWallet(d.agentA, vm.addr(k.wallet));
        d.pool.setOperator(d.agentA, address(d.lk), true);
        address[] memory allow = new address[](1);
        allow[0] = merchant;
        d.lk.configure(
            d.agentA,
            LineKey.Config({
                holder: vm.addr(k.holder),
                expiry: uint64(block.timestamp + 30 days),
                minTerm: uint32(1 days),
                maxTerm: uint32(7 days),
                maxFeeBps: 100,
                perLoan: uint96(25e6),
                perDay: uint96(60e6)
            }),
            allow
        );
        d.ir.enroll(d.agentA, 5_000, alice, 200e6, false);
        l1 = d.pool.borrow(d.agentA, 50e6, 1 days, alice, type(uint256).max);
        vm.stopBroadcast();

        vm.broadcast(k.holder);
        // forge-lint: disable-next-line(unsafe-typecast)
        lkLoan = d.lk.draw(d.agentA, 20e6, 1 days, merchant, type(uint256).max, bytes32("invoice-1"));

        vm.startBroadcast(k.wallet);
        d.usdg.approve(address(d.ar), 400e6);
        d.ar.setWalletPlan(d.agentA, 100e6, 400e6, true);
        vm.stopBroadcast();

        address box = d.ir.boxOf(d.agentA);
        vm.broadcast(k.renter);
        d.usdg.transfer(box, 120e6);
        vm.broadcast(k.deployer);
        d.ir.poke(d.agentA, _two(l1, lkLoan));
    }

    /// @dev Agent B: listed for rent with a borrow deposit; the renter rents 3 days and borrows against it.
    function _rentAgentB(Deployed memory d, Actors memory k) internal returns (uint256 leaseLoan) {
        vm.startBroadcast(k.alice);
        d.registry.approve(address(d.al), d.agentB);
        d.al.list(
            d.agentB,
            AgentLease.Terms({
                dayPrice: uint96(5e6),
                minDays: 1,
                maxDays: 10,
                expiry: uint64(block.timestamp + 30 days),
                renter: address(0),
                borrowCap: uint96(100e6)
            })
        );
        vm.stopBroadcast();
        address renter = vm.addr(k.renter);
        vm.startBroadcast(k.renter);
        d.usdg.approve(address(d.al), type(uint256).max);
        d.al.rent(d.agentB, 3, 115e6);
        leaseLoan = d.al.leaseBorrow(d.agentB, 20e6, 1 days, renter, type(uint256).max);
        vm.stopBroadcast();
    }

    function _logExports(Deployed memory d) internal pure {
        string memory a = string.concat(
            "export V2A_POOL=",
            vm.toString(address(d.pool)),
            " V2A_AUTOREPAY=",
            vm.toString(address(d.ar)),
            " V2A_LINEKEY=",
            vm.toString(address(d.lk))
        );
        string memory b = string.concat(
            " V2A_LEASE=",
            vm.toString(address(d.al)),
            " V2A_ROUTER=",
            vm.toString(address(d.ir)),
            " V2A_AGENT_A=",
            vm.toString(d.agentA),
            " V2A_AGENT_B=",
            vm.toString(d.agentB)
        );
        console2.log(string.concat(a, b));
    }

    // ---------------------------------------------------------------------------------------------
    // Phase 2 (after anvil's clock moved ~19 hours): income repays, AutoRepay repays, the lease settles and ends
    // ---------------------------------------------------------------------------------------------

    struct Live {
        MiraiPool pool;
        AutoRepay ar;
        AgentLease al;
        IncomeRouter ir;
        IERC20 usdg;
        uint256 agentA;
        uint256 agentB;
    }

    function phase2() external {
        require(block.chainid == 31337, "DeployV2AgentLocal: anvil only");
        Actors memory k = _actors();
        Live memory x;
        x.pool = MiraiPool(vm.envAddress("V2A_POOL"));
        x.ar = AutoRepay(vm.envAddress("V2A_AUTOREPAY"));
        x.al = AgentLease(vm.envAddress("V2A_LEASE"));
        x.ir = IncomeRouter(vm.envAddress("V2A_ROUTER"));
        x.agentA = vm.envUint("V2A_AGENT_A");
        x.agentB = vm.envUint("V2A_AGENT_B");
        x.usdg = IERC20(address(x.pool.asset()));
        console2.log("== phase 2 ==");
        _phase2Repay(x, k);
        _phase2Lease(x, k);
        console2.log("agent A repaid / late    ", x.pool.agentRecord(x.agentA).repaidCount, x.pool.agentRecord(x.agentA).lateCount);
        console2.log("agent B repaid / open    ", x.pool.agentRecord(x.agentB).repaidCount, x.pool.agentRecord(x.agentB).openLoans);
        console2.log("contracts hold (AR, IR)  ", x.usdg.balanceOf(address(x.ar)), x.usdg.balanceOf(address(x.ir)));
        console2.log("lease holds              ", x.usdg.balanceOf(address(x.al)));
    }

    /// @dev Income repays the first loan in repay order (earliest due, lower id on a tie) from its set-aside, AutoRepay
    ///      repays the other from the agent wallet, then the rest of the set-aside goes to alice's payout.
    function _phase2Repay(Live memory x, Actors memory k) internal {
        uint256[] memory openA = _openLoans(x.pool, x.agentA);
        require(openA.length == 2, "phase2: expected two open loans on agent A");
        address wallet = vm.addr(k.wallet);
        address alice = vm.addr(k.alice);

        vm.broadcast(k.deployer);
        x.ir.poke(x.agentA, openA);
        uint256[] memory stillOpen = _openLoans(x.pool, x.agentA);
        require(stillOpen.length == 1, "phase2: income should have repaid one loan");
        console2.log("income repaid loan       ", openA[0] == stillOpen[0] ? openA[1] : openA[0]);

        uint256 walletBefore = x.usdg.balanceOf(wallet);
        vm.broadcast(k.deployer);
        uint256 paid = x.ar.run(stillOpen[0]);
        require(_openLoans(x.pool, x.agentA).length == 0, "phase2: AutoRepay should have repaid the last loan");
        console2.log("AutoRepay repaid loan    ", stillOpen[0]);
        console2.log("  due / pulled from wallet", paid, walletBefore - x.usdg.balanceOf(wallet));

        uint256 aliceBefore = x.usdg.balanceOf(alice);
        vm.broadcast(k.deployer);
        (,,, uint256 released) = x.ir.poke(x.agentA, new uint256[](0));
        console2.log("released to alice        ", released, x.usdg.balanceOf(alice) - aliceBefore);
    }

    /// @dev The renter loan is repaid from the deposit in its last hours; the renter ends early; alice takes agent B
    ///      back.
    function _phase2Lease(Live memory x, Actors memory k) internal {
        uint256[] memory openB = _openLoans(x.pool, x.agentB);
        require(openB.length == 1, "phase2: expected one renter loan on agent B");
        address renter = vm.addr(k.renter);
        address alice = vm.addr(k.alice);

        vm.broadcast(k.deployer);
        x.al.settleLoan(x.agentB, openB[0]);
        uint256 renterBefore = x.usdg.balanceOf(renter);
        vm.broadcast(k.renter);
        x.al.endLease(x.agentB);
        vm.broadcast(k.alice);
        x.al.delist(x.agentB);
        console2.log("renter loan settled      ", openB[0]);
        console2.log("renter refund at end     ", x.usdg.balanceOf(renter) - renterBefore);
        console2.log("agent B back with alice  ", x.pool.registry().ownerOf(x.agentB) == alice);
    }

    // ---------------------------------------------------------------------------------------------
    // helpers
    // ---------------------------------------------------------------------------------------------

    function _vouch(Deployed memory d, Actors memory k, uint256 agentId, uint256 amount) internal {
        Consent memory c = Consent({
            agentId: agentId,
            sponsorId: d.sponsorId,
            owner: vm.addr(k.alice),
            maxPremiumBps: 0,
            nonce: agentId + 1,
            deadline: block.timestamp + 1 days
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k.alice, d.pool.hashConsent(c));
        vm.broadcast(k.deployer);
        d.pool.vouchWithConsent(d.sponsorId, agentId, amount, 0, c, abi.encodePacked(r, s, v));
    }

    function _openLoans(MiraiPool pool, uint256 agentId) internal view returns (uint256[] memory out) {
        uint256 n = pool.loanCount();
        uint256[] memory tmp = new uint256[](n);
        uint256 m;
        for (uint256 id = 1; id <= n; ++id) {
            Loan memory ln = pool.loans(id);
            if (ln.agentId == agentId && ln.status == LoanStatus.Open) tmp[m++] = id;
        }
        out = new uint256[](m);
        for (uint256 i; i < m; ++i) {
            out[i] = tmp[i];
        }
    }

    function _two(uint256 a, uint256 b) internal pure returns (uint256[] memory x) {
        x = new uint256[](2);
        (x[0], x[1]) = a < b ? (a, b) : (b, a);
    }
}
