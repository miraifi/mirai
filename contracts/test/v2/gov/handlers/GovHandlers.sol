// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {MiraiPool} from "../../../../src/MiraiPool.sol";
import {Params, Consent, Loan, LoanStatus} from "../../../../src/MiraiTypes.sol";
import {PoolSteward} from "../../../../src/v2/gov/PoolSteward.sol";
import {TokenSeatVault} from "../../../../src/v2/gov/TokenSeatVault.sol";
import {EthosLane} from "../../../../src/v2/gov/EthosLane.sol";
import {MockUSDG} from "../../../mocks/MockUSDG.sol";
import {MockERC20} from "../../../mocks/MockERC20.sol";
import {MockRegistry} from "../../../mocks/MockRegistry.sol";
import {MockPriceOracle} from "../../../mocks/MockPriceOracle.sol";

/// @notice Drives the steward as its owner (the timelock), as the guardian and as anyone, with time passing and
///         lenders moving money. Records whether the guardian ever ended a pause or a sweep / withdrawal ever left
///         the reserve under its keep.
contract StewardHandler is Test {
    PoolSteward public immutable steward;
    MiraiPool public immutable pool;
    MockUSDG public immutable usdg;
    address public immutable timelock;
    address public immutable guardian;

    address[3] internal lenders;

    bool public ghostGuardianUnpaused;
    bool public ghostKeepBroken;
    uint256 public paramsAccepted;
    uint256 public pausesStarted;

    constructor(PoolSteward steward_, MiraiPool pool_, MockUSDG usdg_, address timelock_, address guardian_) {
        steward = steward_;
        pool = pool_;
        usdg = usdg_;
        timelock = timelock_;
        guardian = guardian_;
        lenders = [makeAddr("invLender0"), makeAddr("invLender1"), makeAddr("invLender2")];
    }

    /// @dev Parameters drawn around every edge of the policy.
    function setParams(uint256 seed) external {
        Params memory p = pool.getParams();
        uint256 field = seed % 12;
        uint256 v = seed >> 8;
        if (field == 0) p.feeBps = uint16(bound(v, 0, 600));
        else if (field == 1) p.sponsorFeeBps = uint16(bound(v, 0, 4_000));
        else if (field == 2) p.protocolFeeBps = uint16(bound(v, 0, 4_000));
        else if (field == 3) p.keeperBounty = uint64(bound(v, 0, 2));
        else if (field == 4) p.maxLoan = uint64(bound(v, 1e6, 10_000e6));
        else if (field == 5) p.minTerm = uint32(bound(v, 1 hours, 3 days));
        else if (field == 6) p.maxTerm = uint32(bound(v, 1 days, 90 days));
        else if (field == 7) p.grace = uint32(bound(v, 1 days, 30 days));
        else if (field == 8) p.maxUtilizationBps = uint16(bound(v, 5_000, 10_000));
        else if (field == 9) p.minStake = uint64(bound(v, 0, 200_000e6));
        else if (field == 10) p.earlyExitBps = uint16(bound(v, 0, 200));
        else p.reserveFloor = uint64(bound(v, 0, 2_000_000e6));
        vm.prank(timelock);
        try steward.setParams(p) {
            paramsAccepted++;
        } catch {}
    }

    function guardianPause(uint256 d) external {
        d = bound(d, 0, 8 days);
        vm.prank(guardian);
        try steward.pause(d) {
            pausesStarted++;
        } catch {}
    }

    /// @dev Every path a guardian could try to end a pause with.
    function guardianTriesToUnpause(uint8 which) external {
        bool mustStayPaused = steward.guardianPauseActive() || steward.halted();
        vm.startPrank(guardian);
        uint8 w = which % 6;
        if (w == 0) {
            try steward.liftPause() {} catch {}
        } else if (w == 1) {
            try steward.setHalted(false) {} catch {}
        } else if (w == 2) {
            steward.syncPool();
        } else if (w == 3) {
            try steward.setGuardian(address(0)) {} catch {}
        } else if (w == 4) {
            try pool.unpause() {} catch {}
        } else {
            try steward.pause(1) {} catch {}
        }
        vm.stopPrank();
        if (mustStayPaused && !pool.paused()) ghostGuardianUnpaused = true;
    }

    function anyoneSyncs() external {
        steward.syncPool();
    }

    function timelockHalts(bool on) external {
        vm.prank(timelock);
        steward.setHalted(on);
    }

    function timelockLifts() external {
        vm.prank(timelock);
        steward.liftPause();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1 minutes, 5 days));
    }

    function fundReserve(uint256 amount) external {
        amount = bound(amount, 1, 500e6);
        usdg.mint(address(this), amount);
        usdg.approve(address(pool), amount);
        pool.fundReserve(amount);
    }

    function deposit(uint256 who, uint256 amount) external {
        address l = lenders[who % 3];
        amount = bound(amount, 1e6, 50_000e6);
        usdg.mint(l, amount);
        vm.startPrank(l);
        usdg.approve(address(pool), amount);
        try pool.deposit(amount, l, 0) {} catch {}
        vm.stopPrank();
    }

    function withdraw(uint256 who, uint256 frac) external {
        address l = lenders[who % 3];
        uint256 shares = pool.sharesOf(l) * bound(frac, 1, 100) / 100;
        if (shares == 0) return;
        vm.prank(l);
        try pool.withdraw(shares, l, 0) {} catch {}
    }

    function sweep() external {
        try steward.sweep() returns (uint256 amount) {
            if (amount != 0 && pool.reserve() < steward.reserveKeep()) ghostKeepBroken = true;
        } catch {}
    }

    function withdrawReserve(uint256 amount) external {
        amount = bound(amount, 1, 1_000e6);
        vm.prank(timelock);
        try steward.withdrawReserve(timelock, amount) {
            if (pool.reserve() < steward.reserveKeep()) ghostKeepBroken = true;
        } catch {}
    }
}

/// @notice Drives the token seat vault through every owner, keeper and borrower path: open, stake, raise, withdraw,
///         close, sell, borrow, repay, default, expire, refresh, resize and time.
contract SeatHandler is Test {
    MiraiPool public immutable pool;
    TokenSeatVault public immutable vault;
    MockUSDG public immutable usdg;
    MockERC20 public immutable mirai;
    MockRegistry public immutable registry;
    MockPriceOracle public immutable oracle;
    uint256 public immutable vaultId;

    uint256[4] internal pks = [uint256(0xC0FFEE1), 0xC0FFEE2, 0xC0FFEE3, 0xC0FFEE4];
    uint256[] public agents;
    uint256[] public loans;
    uint256 internal nonce = 1e12;

    bool public ghostPriceFell;
    bool public ghostStuck;
    uint256 public opens;
    uint256 public defaults;

    modifier trackPrice() {
        uint256 before = pool.sharePrice();
        _;
        if (pool.sharePrice() < before) ghostPriceFell = true;
    }

    constructor(
        MiraiPool pool_,
        TokenSeatVault vault_,
        MockUSDG usdg_,
        MockERC20 mirai_,
        MockRegistry registry_,
        MockPriceOracle oracle_,
        uint256 vaultId_
    ) {
        pool = pool_;
        vault = vault_;
        usdg = usdg_;
        mirai = mirai_;
        registry = registry_;
        oracle = oracle_;
        vaultId = vaultId_;
    }

    function init() external {
        for (uint256 i; i < pks.length; i++) {
            address o = vm.addr(pks[i]);
            mirai.mint(o, 1e30);
            vm.prank(o);
            mirai.approve(address(vault), type(uint256).max);
        }
    }

    function agentCount() external view returns (uint256) {
        return agents.length;
    }

    function open(uint256 actor, uint256 stake, uint256 line) external trackPrice {
        uint256 pk = pks[actor % pks.length];
        address o = vm.addr(pk);
        vm.prank(o);
        uint256 agentId = registry.register();
        agents.push(agentId);
        Consent memory c = Consent({
            agentId: agentId, sponsorId: vaultId, owner: o, maxPremiumBps: 0, nonce: nonce++, deadline: block.timestamp
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, pool.hashConsent(c));
        stake = bound(stake, 1e18, 1e24);
        line = bound(line, 20e6, 110e6);
        vm.prank(o);
        try vault.open(agentId, stake, line, c, abi.encodePacked(r, s, v)) {
            opens++;
        } catch {}
    }

    function addStake(uint256 i, uint256 amount) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address o = vault.seats(agentId).owner;
        if (o == address(0)) return;
        vm.prank(o);
        try vault.addStake(agentId, bound(amount, 1, 1e24)) {} catch {}
    }

    function raise(uint256 i, uint256 line) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address o = vault.seats(agentId).owner;
        if (o == address(0)) return;
        vm.prank(o);
        try vault.raise(agentId, bound(line, 20e6, 110e6)) {} catch {}
    }

    function withdrawExcess(uint256 i, uint256 amount) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        TokenSeatVault.Seat memory s = vault.seats(agentId);
        if (s.owner == address(0) || s.staked == 0) return;
        vm.prank(s.owner);
        try vault.withdrawExcess(agentId, bound(amount, 1, s.staked)) {} catch {}
    }

    function close(uint256 i, bool asOwner) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address o = vault.seats(agentId).owner;
        if (o == address(0)) return;
        vm.prank(asOwner ? o : address(0xBEEF));
        try vault.close(agentId) {} catch {}
    }

    function sell(uint256 i, uint256 to) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address from = registry.ownerOf(agentId);
        address dest = vm.addr(pks[to % pks.length]);
        if (dest == from) return;
        vm.prank(from);
        registry.transferFrom(from, dest, agentId);
    }

    function borrow(uint256 i, uint256 amount, uint256 term) external trackPrice {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address o = registry.ownerOf(agentId);
        amount = bound(amount, 5e6, 100e6);
        term = bound(term, 1 days, 10 days);
        vm.prank(o);
        // term is bounded to 10 days above, so the cast cannot truncate
        // forge-lint: disable-next-line(unsafe-typecast)
        try pool.borrow(agentId, amount, uint64(term), o, type(uint256).max) returns (uint256 loanId) {
            loans.push(loanId);
        } catch {}
    }

    function repay(uint256 j) external trackPrice {
        if (loans.length == 0) return;
        Loan memory ln = pool.loans(loans[j % loans.length]);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        usdg.mint(address(this), due);
        usdg.approve(address(pool), due);
        try pool.repay(loans[j % loans.length], ln.agentId, due) {}
        catch {
            ghostStuck = true;
        }
    }

    function markDefault(uint256 j) external trackPrice {
        if (loans.length == 0) return;
        uint256 loanId = loans[j % loans.length];
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) return;
        if (block.timestamp <= ln.defaultableAt) vm.warp(uint256(ln.defaultableAt) + 1);
        try pool.markDefault(loanId) {
            defaults++;
        } catch {
            ghostStuck = true;
        }
    }

    function expire(uint256 i) external trackPrice {
        if (agents.length == 0) return;
        try vault.expire(agents[i % agents.length]) {} catch {}
    }

    function refresh(uint256 i) external trackPrice {
        if (agents.length == 0) return;
        try vault.refresh(agents[i % agents.length]) {} catch {}
    }

    function resize(uint256 price, bool volatile_) external trackPrice {
        oracle.setPrice(address(mirai), bound(price, 50, 20_000), block.timestamp, volatile_);
        try vault.resize() {} catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1 hours, 12 days));
    }
}

/// @notice Drives the Ethos lane with many owners, profiles, attestations (good and bad), loans, defaults, reclaims
///         and time. Counts lines per epoch independently of the lane.
contract LaneHandler is Test {
    MiraiPool public immutable pool;
    EthosLane public immutable lane;
    MockUSDG public immutable usdg;
    MockRegistry public immutable registry;
    uint256 public immutable laneId;
    uint256 public immutable attesterPk;

    uint256[] public agents;
    uint256[] public loans;
    mapping(uint256 => uint256) public ghostLinesInEpoch;
    uint256 public ghostMaxLinesInAnEpoch;
    uint256 internal nextPk = 0xE7400;
    uint256 internal nonce = 1e15;

    constructor(
        MiraiPool pool_,
        EthosLane lane_,
        MockUSDG usdg_,
        MockRegistry registry_,
        uint256 laneId_,
        uint256 pk_
    ) {
        pool = pool_;
        lane = lane_;
        usdg = usdg_;
        registry = registry_;
        laneId = laneId_;
        attesterPk = pk_;
    }

    function agentCount() external view returns (uint256) {
        return agents.length;
    }

    function open(uint256 score, uint256 profile, bool goodSigner, uint256 age) external {
        uint256 pk = nextPk++;
        address o = vm.addr(pk);
        vm.prank(o);
        uint256 agentId = registry.register();
        agents.push(agentId);
        EthosLane.EthosAttestation memory a = EthosLane.EthosAttestation({
            agentId: agentId,
            owner: o,
            profileId: bound(profile, 1, 40), // profiles collide on purpose
            score: bound(score, 1000, 2800),
            issuedAt: block.timestamp - bound(age, 0, 2 hours)
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(goodSigner ? attesterPk : pk, lane.hashAttestation(a));
        Consent memory c = Consent({
            agentId: agentId, sponsorId: laneId, owner: o, maxPremiumBps: 0, nonce: nonce++, deadline: block.timestamp
        });
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(pk, pool.hashConsent(c));
        try lane.open(a, abi.encodePacked(r, s, v), c, abi.encodePacked(r2, s2, v2)) {
            uint256 e = block.timestamp / lane.laneParams().epochLength;
            uint256 n = ++ghostLinesInEpoch[e];
            if (n > ghostMaxLinesInAnEpoch) ghostMaxLinesInAnEpoch = n;
        } catch {}
    }

    function borrow(uint256 i, uint256 amount) external {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address o = registry.ownerOf(agentId);
        vm.prank(o);
        try pool.borrow(agentId, bound(amount, 5e6, 25e6), 7 days, o, type(uint256).max) returns (uint256 id) {
            loans.push(id);
        } catch {}
    }

    function repay(uint256 j) external {
        if (loans.length == 0) return;
        Loan memory ln = pool.loans(loans[j % loans.length]);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        usdg.mint(address(this), due);
        usdg.approve(address(pool), due);
        pool.repay(loans[j % loans.length], ln.agentId, due);
    }

    function markDefault(uint256 j) external {
        if (loans.length == 0) return;
        uint256 loanId = loans[j % loans.length];
        Loan memory ln = pool.loans(loanId);
        if (ln.status != LoanStatus.Open) return;
        if (block.timestamp <= ln.defaultableAt) vm.warp(uint256(ln.defaultableAt) + 1);
        pool.markDefault(loanId);
    }

    function reclaim(uint256 i) external {
        if (agents.length == 0) return;
        try lane.reclaim(agents[i % agents.length]) {} catch {}
    }

    function sell(uint256 i) external {
        if (agents.length == 0) return;
        uint256 agentId = agents[i % agents.length];
        address from = registry.ownerOf(agentId);
        vm.prank(from);
        registry.transferFrom(from, address(0xB0B5), agentId);
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1 hours, 3 days));
    }
}
