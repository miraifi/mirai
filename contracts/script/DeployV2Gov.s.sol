// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiDeployer} from "./Deploy.s.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {Consent, Params, Loan, LoanStatus} from "../src/MiraiTypes.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";
import {TreasurySponsor} from "../src/TreasurySponsor.sol";
import {PoolSteward} from "../src/v2/gov/PoolSteward.sol";
import {RevenueRouter} from "../src/v2/gov/RevenueRouter.sol";
import {BuyAndBack} from "../src/v2/gov/BuyAndBack.sol";
import {EthosLane} from "../src/v2/gov/EthosLane.sol";
import {TokenSeatVault} from "../src/v2/gov/TokenSeatVault.sol";
import {IStewardPool, IReserveFunder, IMiraiSwapRouter, IBuyPrice} from "../src/v2/gov/interfaces/IGovDeps.sol";
import {MockUSDG} from "../test/mocks/MockUSDG.sol";
import {MockERC20} from "../test/mocks/MockERC20.sol";
import {MockRegistry} from "../test/mocks/MockRegistry.sol";
import {MockPriceOracle} from "../test/mocks/MockPriceOracle.sol";
import {MockSwapRouter, MockBuyPrice} from "../test/v2/gov/mocks/GovMocks.sol";

/// @title DeployV2Gov
/// @notice Deploys MIRAI's v2 governance set: a TimelockController (the Safe proposes, executes and cancels; no admin),
///         PoolSteward, RevenueRouter, BuyAndBack, EthosLane and TokenSeatVault, every one owned by the timelock.
///
///         It refuses Robinhood Chain mainnet (4663) outright. A mainnet deployment is a separate, reviewed step (see
///         contracts/docs-v2-gov.md); this script is for local chains and testnets.
///
///         `run()` against an existing pool (env POOL, USDG, REGISTRY, TREASURY, SAFE, ATTESTER, ...), or, on a local
///         chain with no POOL set, against a fresh pool on mocks. The sponsor roots are bootstrapped by the deployer
///         (identity, payout lock, fee recipient, sizing) and then offered to the timelock, which accepts in a
///         timelocked batch. The pool's handover (pool owner: transferOwnership(steward); anyone: acceptPoolOwnership)
///         is printed as a next step for an existing pool and done at once for a local one.
///
///         Local end to end on anvil (three phases, with time moved between them by `cast rpc evm_increaseTime`):
///         `e2ePhase1()` deploys everything and schedules the timelock batch; `e2ePhase2()` executes it, opens an Ethos
///         line and a token seat, borrows and pauses through the guardian; `e2ePhase3()` settles a default, syncs the
///         pool, sweeps the reserve, splits the revenue and buys $MIRAI. Phases 2 and 3 read the addresses phase 1
///         prints (env E2E_*).
/// @dev env for run(): PRIVATE_KEY (default anvil key 0); POOL, USDG, REGISTRY, TREASURY (all or none); SAFE;
///      GUARDIAN (default SAFE); ATTESTER; PAYOUT (default SAFE); MIRAI_TOKEN, PRICE_ORACLE, SWAP_ROUTER (optional, 0
///      until $MIRAI launches); BUY_RECIPIENT, SLASH_SINK (default 0x...dEaD); TIMELOCK_DELAY (default 2 days);
///      STAKE_PER_USD, MIN_STAKE_PER_USD, MAX_STAKE_PER_USD (optional sizing of the seat vault).
contract DeployV2Gov is MiraiDeployer {
    uint256 internal constant ROBINHOOD_MAINNET = 4663;
    uint256 internal constant ANVIL = 31337;
    uint256 internal constant K0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 internal constant K1 = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    uint256 internal constant K2 = 0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a;
    uint256 internal constant K3 = 0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6;
    uint256 internal constant K4 = 0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a;
    bytes32 internal constant E2E_SALT = keccak256("mirai-v2-gov-e2e");

    struct Cfg {
        uint256 pk;
        address deployer;
        address pool;
        address usdg;
        address registry;
        address treasury;
        address safe;
        address guardian;
        address attester;
        address payout;
        address token;
        address oracle;
        address swapRouter;
        address buyRecipient;
        address slashSink;
        uint256 delay;
        uint256 stakePerUsd;
        uint256 minStakePerUsd;
        uint256 maxStakePerUsd;
    }

    struct Gov {
        TimelockController timelock;
        PoolSteward steward;
        RevenueRouter router;
        BuyAndBack buyBack;
        EthosLane lane;
        TokenSeatVault vault;
    }

    // ---------------------------------------------------------------------------------------------
    // Deployment
    // ---------------------------------------------------------------------------------------------

    function run() external returns (Gov memory g) {
        _forbidMainnet();
        Cfg memory c = _cfg();
        vm.startBroadcast(c.pk);
        if (c.pool == address(0)) _deployLocalCore(c);
        g = _deployGov(c);
        vm.stopBroadcast();
        _log(c, g);
        _printNextSteps(c, g);
    }

    function _cfg() internal view returns (Cfg memory c) {
        c.pk = vm.envOr("PRIVATE_KEY", K0);
        c.deployer = vm.addr(c.pk);
        c.pool = vm.envOr("POOL", address(0));
        c.usdg = vm.envOr("USDG", address(0));
        c.registry = vm.envOr("REGISTRY", address(0));
        c.treasury = vm.envOr("TREASURY", address(0));
        bool local = c.pool == address(0);
        if (local) {
            require(block.chainid == ANVIL, "DeployV2Gov: mocks only on a local chain; set POOL");
        } else {
            require(c.usdg != address(0) && c.registry != address(0), "DeployV2Gov: set USDG and REGISTRY");
        }
        c.safe = vm.envOr("SAFE", local ? c.deployer : address(0));
        require(c.safe != address(0), "DeployV2Gov: set SAFE");
        c.guardian = vm.envOr("GUARDIAN", c.safe);
        c.attester = vm.envOr("ATTESTER", local ? vm.addr(K2) : address(0));
        require(c.attester != address(0), "DeployV2Gov: set ATTESTER");
        c.payout = vm.envOr("PAYOUT", c.safe);
        c.token = vm.envOr("MIRAI_TOKEN", address(0));
        c.oracle = vm.envOr("PRICE_ORACLE", address(0));
        c.swapRouter = vm.envOr("SWAP_ROUTER", address(0));
        c.buyRecipient = vm.envOr("BUY_RECIPIENT", address(0));
        c.slashSink = vm.envOr("SLASH_SINK", address(0));
        c.delay = vm.envOr("TIMELOCK_DELAY", uint256(2 days));
        c.stakePerUsd = vm.envOr("STAKE_PER_USD", uint256(0));
        c.minStakePerUsd = vm.envOr("MIN_STAKE_PER_USD", uint256(0));
        c.maxStakePerUsd = vm.envOr("MAX_STAKE_PER_USD", uint256(0));
    }

    /// @dev A fresh pool on mocks plus a mock $MIRAI, oracle and swap venue ($0.001 per token). Local chains only.
    function _deployLocalCore(Cfg memory c) internal {
        MockRegistry registry = new MockRegistry();
        MockUSDG usdg = new MockUSDG();
        Core memory core = _deployCore(address(usdg), address(registry), c.safe, c.deployer, c.deployer);
        _registerIdentities(core);
        _lockPayout(core, c.payout);
        MockERC20 mirai = new MockERC20("MIRAI Test", "tMIRAI", 18);
        MockPriceOracle oracle = new MockPriceOracle();
        oracle.setPrice(address(mirai), 1000, block.timestamp, false);
        MockSwapRouter swap = new MockSwapRouter();
        swap.setRate(1000e18);
        mirai.mint(address(swap), 1e30);
        c.pool = address(core.pool);
        c.usdg = address(usdg);
        c.registry = address(registry);
        c.treasury = address(core.treasury);
        c.token = address(mirai);
        c.oracle = address(oracle);
        c.swapRouter = address(swap);
        if (c.stakePerUsd == 0) (c.minStakePerUsd, c.stakePerUsd, c.maxStakePerUsd) = (100e18, 2_000e18, 1e24);
    }

    function _deployGov(Cfg memory c) internal returns (Gov memory g) {
        address[] memory roles = new address[](1);
        roles[0] = c.safe;
        g.timelock = new TimelockController(c.delay, roles, roles, address(0));
        address tl = address(g.timelock);
        g.buyBack = new BuyAndBack(
            IERC20(c.usdg),
            IERC20(c.token),
            IMiraiSwapRouter(c.swapRouter),
            IBuyPrice(c.oracle == address(0) ? address(0) : address(new MockBuyPrice(c.oracle))),
            c.buyRecipient,
            tl,
            c.guardian
        );
        g.router =
            new RevenueRouter(IERC20(c.usdg), IReserveFunder(c.pool), c.treasury, address(g.buyBack), tl, c.guardian);
        g.steward = new PoolSteward(IStewardPool(c.pool), address(g.router), tl, c.guardian);
        g.lane = new EthosLane(
            IMiraiPool(c.pool), IERC20(c.usdg), IIdentityRegistry(c.registry), c.attester, c.deployer, c.guardian
        );
        g.vault = new TokenSeatVault(
            IMiraiPool(c.pool),
            IERC20(c.usdg),
            IIdentityRegistry(c.registry),
            IERC20(c.token),
            IPriceOracle(c.oracle),
            c.slashSink,
            c.deployer,
            c.guardian
        );
        // bootstrap the two roots while the deployer still owns them, then offer them to the timelock
        g.lane.registerIdentity();
        g.vault.registerIdentity();
        g.lane.setPayout(c.payout);
        g.vault.setPayout(c.payout);
        g.lane.setFeeRecipient(address(g.router));
        g.vault.setFeeRecipient(address(g.router));
        if (c.stakePerUsd != 0) g.vault.setSizing(c.minStakePerUsd, c.maxStakePerUsd, c.stakePerUsd);
        g.lane.transferOwnership(tl);
        g.vault.transferOwnership(tl);
    }

    // ---------------------------------------------------------------------------------------------
    // Local end to end (anvil only)
    // ---------------------------------------------------------------------------------------------

    /// @notice Phase 1: deploy pool + mocks + the governance set, hand the pool to the steward, fund the roots and a
    ///         lender, and schedule the timelock batch (roots accept ownership, a policy-bound fee change, a new split).
    function e2ePhase1() external {
        require(block.chainid == ANVIL, "e2e: anvil only");
        Cfg memory c = _cfg();
        c.delay = vm.envOr("TIMELOCK_DELAY", uint256(1 hours));
        vm.startBroadcast(K0);
        _deployLocalCore(c);
        Gov memory g = _deployGov(c);
        MiraiPool pool = MiraiPool(c.pool);
        MockUSDG usdg = MockUSDG(c.usdg);
        // the pool's current owner (the deployer here) starts the handover; anyone finishes it
        pool.transferOwnership(address(g.steward));
        g.steward.acceptPoolOwnership();
        // money: a lender, the treasury, both new roots, test balances
        usdg.mint(c.deployer, 30_000e6);
        usdg.approve(c.pool, type(uint256).max);
        pool.deposit(10_000e6, c.deployer, 0);
        usdg.mint(c.treasury, 500e6);
        TreasurySponsor(c.treasury).sweep();
        usdg.approve(address(g.lane), 500e6);
        g.lane.fund(500e6);
        usdg.approve(address(g.vault), 1_000e6);
        g.vault.fund(1_000e6);
        pool.fundReserve(1_000e6);
        MockERC20(c.token).mint(vm.addr(K4), 1_000_000e18);
        usdg.mint(vm.addr(K3), 1_000e6);
        usdg.mint(vm.addr(K4), 1_000e6);
        // the Safe (the deployer here) schedules the batch
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _batch(g);
        g.timelock.scheduleBatch(t, v, d, bytes32(0), E2E_SALT, c.delay);
        vm.stopBroadcast();

        require(pool.owner() == address(g.steward), "e2e: steward does not own the pool");
        _log(c, g);
        console2.log("E2E_POOL=%s", c.pool);
        console2.log("E2E_USDG=%s", c.usdg);
        console2.log("E2E_REGISTRY=%s", c.registry);
        console2.log("E2E_TREASURY=%s", c.treasury);
        console2.log("E2E_TOKEN=%s", c.token);
        console2.log("E2E_ORACLE=%s", c.oracle);
        console2.log("E2E_TIMELOCK=%s", address(g.timelock));
        console2.log("E2E_STEWARD=%s", address(g.steward));
        console2.log("E2E_ROUTER=%s", address(g.router));
        console2.log("E2E_BUYBACK=%s", address(g.buyBack));
        console2.log("E2E_LANE=%s", address(g.lane));
        console2.log("E2E_VAULT=%s", address(g.vault));
    }

    /// @notice Phase 2 (after the timelock delay): execute the batch, open an Ethos line for agent owner K3 and a
    ///         token seat for K4, borrow on both, repay K3's loan, then the guardian pauses the pool for an hour.
    function e2ePhase2() external {
        require(block.chainid == ANVIL, "e2e: anvil only");
        Gov memory g = _gov();
        MiraiPool pool = MiraiPool(vm.envAddress("E2E_POOL"));

        vm.startBroadcast(K0);
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _batch(g);
        g.timelock.executeBatch(t, v, d, bytes32(0), E2E_SALT);
        vm.stopBroadcast();
        require(g.lane.owner() == address(g.timelock) && g.vault.owner() == address(g.timelock), "e2e: owners");
        require(pool.getParams().feeBps == 150, "e2e: fee change through the steward");

        uint256 aliceAgent = _e2eLane(g, pool);
        uint256 bobAgent = _e2eSeat(g, pool);

        // the guardian (the Safe by default) pauses the pool through the steward for an hour
        vm.startBroadcast(K0);
        g.steward.pause(1 hours);
        vm.stopBroadcast();
        require(pool.paused(), "e2e: guardian pause reaches the pool");

        console2.log("E2E_ALICE_AGENT=%s", aliceAgent);
        console2.log("E2E_BOB_AGENT=%s", bobAgent);
        console2.log("phase 2 ok: lane line, seat, loans, guardian pause");
    }

    /// @dev K3 creates an agent; the attester (K2) signs a score of 1500; the lane opens 25 USDG; K3 borrows and repays.
    function _e2eLane(Gov memory g, MiraiPool pool) internal returns (uint256 agentId) {
        address alice = vm.addr(K3);
        vm.startBroadcast(K3);
        agentId = IIdentityRegistry(vm.envAddress("E2E_REGISTRY")).register();
        vm.stopBroadcast();
        EthosLane.EthosAttestation memory a = EthosLane.EthosAttestation({
            agentId: agentId, owner: alice, profileId: 4242, score: 1500, issuedAt: block.timestamp
        });
        bytes memory attSig = _sign(K2, g.lane.hashAttestation(a));
        (Consent memory c, bytes memory cSig) = _consent(pool, K3, agentId, g.lane.sponsorId(), 1);
        vm.startBroadcast(K3);
        g.lane.open(a, attSig, c, cSig);
        uint256 loanId = pool.borrow(agentId, 20e6, 7 days, alice, type(uint256).max);
        MockUSDG(vm.envAddress("E2E_USDG")).approve(address(pool), type(uint256).max);
        Loan memory ln = pool.loans(loanId);
        pool.repay(loanId, agentId, uint256(ln.principal) + ln.fee + ln.premium);
        vm.stopBroadcast();
        require(pool.lines(agentId).sponsorId == g.lane.sponsorId(), "e2e: lane line");
    }

    /// @dev K4 stakes 100,000 tMIRAI behind its own agent for a 50 USDG line and borrows 40 for 10 days.
    function _e2eSeat(Gov memory g, MiraiPool pool) internal returns (uint256 agentId) {
        address bob = vm.addr(K4);
        vm.startBroadcast(K4);
        agentId = IIdentityRegistry(vm.envAddress("E2E_REGISTRY")).register();
        vm.stopBroadcast();
        (Consent memory c, bytes memory cSig) = _consent(pool, K4, agentId, g.vault.sponsorId(), 2);
        vm.startBroadcast(K4);
        MockERC20(vm.envAddress("E2E_TOKEN")).approve(address(g.vault), type(uint256).max);
        g.vault.open(agentId, 100_000e18, 50e6, c, cSig);
        pool.borrow(agentId, 40e6, 10 days, bob, type(uint256).max);
        vm.stopBroadcast();
        require(g.vault.seats(agentId).staked == 100_000e18, "e2e: seat");
    }

    /// @notice Phase 3 (after K4's loan is past grace): anyone syncs the pool back, marks the seat default (75% of the
    ///         stake to the sink, the rest home), collects the lane's fees and sweeps the reserve to the router, splits
    ///         it, and BuyAndBack buys.
    function e2ePhase3() external {
        require(block.chainid == ANVIL, "e2e: anvil only");
        Gov memory g = _gov();
        MiraiPool pool = MiraiPool(vm.envAddress("E2E_POOL"));
        MockUSDG usdg = MockUSDG(vm.envAddress("E2E_USDG"));
        MockERC20 mirai = MockERC20(vm.envAddress("E2E_TOKEN"));
        MockPriceOracle oracle = MockPriceOracle(vm.envAddress("E2E_ORACLE"));
        uint256 bobAgent = vm.envUint("E2E_BOB_AGENT");
        address dead = 0x000000000000000000000000000000000000dEaD;
        uint256 loanId = pool.loanCount();
        uint256 bobBefore = mirai.balanceOf(vm.addr(K4));

        vm.startBroadcast(K1); // a stranger
        g.steward.syncPool();
        // the pool forwards 800k gas to the root's default hook and refuses a call that leaves less: keepers must
        // give markDefault an explicit gas limit (a plain estimate of the gas used is too low)
        pool.markDefault{gas: 2_000_000}(loanId);
        g.lane.collect(); // the lane's fees go to the router too
        g.steward.sweep();
        g.router.distribute{gas: 1_500_000}();
        oracle.setPrice(address(mirai), 1000, block.timestamp, false);
        g.buyBack.buy(10e6, 0);
        vm.stopBroadcast();

        require(!pool.paused(), "e2e: pool resumed after the guardian pause");
        require(pool.loans(loanId).status == LoanStatus.Defaulted, "e2e: default");
        require(mirai.balanceOf(dead) >= 75_000e18, "e2e: 75% of the seat burned");
        require(mirai.balanceOf(vm.addr(K4)) == bobBefore + 25_000e18, "e2e: 25% back to the owner");
        require(g.vault.seats(bobAgent).owner == address(0), "e2e: seat settled");
        require(usdg.balanceOf(address(g.router)) == 0, "e2e: router emptied");
        require(g.buyBack.totalBought() > 0, "e2e: bought");
        require(pool.totalBadDebt() == 0, "e2e: lenders untouched");
        console2.log("reserve after sweep+split", pool.reserve());
        console2.log("buyBack USDG left", usdg.balanceOf(address(g.buyBack)));
        console2.log("tMIRAI at the sink", mirai.balanceOf(dead));
        console2.log("phase 3 ok: default settled, pool resumed, sweep, split, buy");
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _forbidMainnet() internal view {
        require(block.chainid != ROBINHOOD_MAINNET, "DeployV2Gov: never run against Robinhood Chain mainnet");
    }

    function _gov() internal view returns (Gov memory g) {
        g.timelock = TimelockController(payable(vm.envAddress("E2E_TIMELOCK")));
        g.steward = PoolSteward(vm.envAddress("E2E_STEWARD"));
        g.router = RevenueRouter(vm.envAddress("E2E_ROUTER"));
        g.buyBack = BuyAndBack(vm.envAddress("E2E_BUYBACK"));
        g.lane = EthosLane(vm.envAddress("E2E_LANE"));
        g.vault = TokenSeatVault(vm.envAddress("E2E_VAULT"));
    }

    /// @dev The e2e timelock batch: both roots accept ownership, a fee change the policy allows, a new split.
    function _batch(Gov memory g) internal view returns (address[] memory t, uint256[] memory v, bytes[] memory d) {
        t = new address[](4);
        v = new uint256[](4);
        d = new bytes[](4);
        Params memory p = MiraiPool(address(g.steward.pool())).getParams();
        p.feeBps = 150;
        (t[0], d[0]) = (address(g.lane), abi.encodeWithSignature("acceptOwnership()"));
        (t[1], d[1]) = (address(g.vault), abi.encodeWithSignature("acceptOwnership()"));
        (t[2], d[2]) = (address(g.steward), abi.encodeCall(PoolSteward.setParams, (p)));
        (t[3], d[3]) = (address(g.router), abi.encodeCall(RevenueRouter.setSplit, (4_000, 4_000, 2_000)));
    }

    function _consent(MiraiPool pool, uint256 pk, uint256 agentId, uint256 sponsorId, uint256 nonce)
        internal
        view
        returns (Consent memory c, bytes memory sig)
    {
        c = Consent({
            agentId: agentId,
            sponsorId: sponsorId,
            owner: vm.addr(pk),
            maxPremiumBps: 0,
            nonce: nonce,
            deadline: block.timestamp + 1 hours
        });
        sig = _sign(pk, pool.hashConsent(c));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _log(Cfg memory c, Gov memory g) internal pure {
        console2.log("pool            ", c.pool);
        console2.log("TimelockController", address(g.timelock));
        console2.log("PoolSteward     ", address(g.steward));
        console2.log("RevenueRouter   ", address(g.router));
        console2.log("BuyAndBack      ", address(g.buyBack));
        console2.log("EthosLane       ", address(g.lane));
        console2.log("TokenSeatVault  ", address(g.vault));
        console2.log("safe            ", c.safe);
        console2.log("guardian        ", c.guardian);
        console2.log("attester        ", c.attester);
    }

    function _printNextSteps(Cfg memory c, Gov memory g) internal view {
        console2.log("next steps:");
        console2.log(" 1. the Safe schedules on the timelock, then executes after the delay:");
        console2.log("    lane.acceptOwnership(), vault.acceptOwnership()");
        console2.log(
            " 2. the pool's owner calls pool.transferOwnership(steward); anyone calls steward.acceptPoolOwnership()"
        );
        console2.log(" 3. fund the roots (lane.fund / vault.fund, or unstake elsewhere into them)");
        if (c.token == address(0)) {
            console2.log(" 4. once $MIRAI exists: timelock calls setToken on BuyAndBack and the vault");
        }
        console2.log("    and setSizing / setOracle / setSwapRouter as needed");
        console2.log(" timelock delay (s):", g.timelock.getMinDelay());
    }
}
