// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {MiraiPool} from "../../src/MiraiPool.sol";
import {Params, Consent, Loan, LoanStatus, Line, SponsorView} from "../../src/MiraiTypes.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {MockRegistry} from "../mocks/MockRegistry.sol";
import {HookSponsor} from "../mocks/HookSponsor.sol";

/// @notice Drives the pool through deposits, withdrawals, stakes, consented vouches, borrows,
///         repayments, time, defaults (including a sponsor whose hook always fails) and parameter
///         changes. Records whether the share price ever fell across any single call.
contract PoolHandler is Test {
    MiraiPool public immutable pool;
    MockUSDG public immutable usdg;
    MockRegistry public immutable registry;
    address public immutable admin;

    address[] public lenders;
    uint256[] public sponsorIds;
    address[] public sponsorActors; // EOA or HookSponsor contract
    uint256[] public agentIds;
    mapping(uint256 => uint256) public agentPk;
    uint256[] public loanIds;

    uint256 internal nonce = 1;
    uint256 internal nextPk = 0xA000;

    bool public ghostPriceFell;
    /// a lender withdrawal refused for lack of liquidity ("withdrawals never wait")
    bool public ghostWithdrawWaited;
    /// a repay or markDefault that met its preconditions but reverted
    bool public ghostStuck;
    mapping(bytes32 => uint256) public calls;
    mapping(bytes32 => uint256) public ok;

    constructor(MiraiPool pool_, MockUSDG usdg_, MockRegistry registry_, address admin_) {
        pool = pool_;
        usdg = usdg_;
        registry = registry_;
        admin = admin_;
    }

    // ---------------------------------------------------------------------------------------------
    // Setup helpers (called once by the test)
    // ---------------------------------------------------------------------------------------------

    function init() external {
        for (uint256 i; i < 3; i++) {
            lenders.push(makeAddr(string(abi.encodePacked("lender", vm.toString(i)))));
        }
        for (uint256 i; i < 3; i++) {
            address s = makeAddr(string(abi.encodePacked("sponsor", vm.toString(i))));
            vm.prank(s);
            uint256 id = registry.register();
            sponsorIds.push(id);
            sponsorActors.push(s);
            _fund(sponsorIds.length - 1, 1_000e6);
            _asSponsor(sponsorIds.length - 1, abi.encodeCall(pool.enrollRoot, (id, 1_000e6)));
        }
        // a contract sponsor whose default hook always reverts
        HookSponsor hs = new HookSponsor(address(pool));
        hs.setMode(HookSponsor.Mode.Revert);
        uint256 hid = registry.nextId();
        hs.exec(address(registry), abi.encodeWithSignature("register()"));
        sponsorIds.push(hid);
        sponsorActors.push(address(hs));
        _fund(sponsorIds.length - 1, 1_000e6);
        _asSponsor(sponsorIds.length - 1, abi.encodeCall(pool.enrollRoot, (hid, 1_000e6)));

        for (uint256 i; i < 6; i++) {
            _newAgent();
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Actions
    // ---------------------------------------------------------------------------------------------

    modifier priceGuard(bytes32 name) {
        calls[name] += 1;
        uint256 a0 = pool.totalAssets();
        uint256 s0 = pool.totalShares();
        _;
        uint256 a1 = pool.totalAssets();
        uint256 s1 = pool.totalShares();
        if ((a1 + 1) * (s0 + 1e6) < (a0 + 1) * (s1 + 1e6)) ghostPriceFell = true;
    }

    function deposit(uint256 seed, uint256 amount) external priceGuard("deposit") {
        address l = lenders[seed % lenders.length];
        amount = bound(amount, 1, 5_000e6);
        usdg.mint(l, amount);
        vm.startPrank(l);
        usdg.approve(address(pool), amount);
        try pool.deposit(amount, l, 0) {} catch {}
        vm.stopPrank();
    }

    function withdraw(uint256 seed, uint256 shares) external priceGuard("withdraw") {
        address l = lenders[seed % lenders.length];
        uint256 bal = pool.sharesOf(l);
        if (bal == 0) return;
        shares = bound(shares, 1, bal);
        vm.prank(l);
        try pool.withdraw(shares, l, 0) {}
        catch (bytes memory err) {
            if (keccak256(err) == keccak256(abi.encodeWithSelector(MiraiPool.InsufficientLiquidity.selector))) {
                ghostWithdrawWaited = true;
            }
        }
    }

    function addStake(uint256 seed, uint256 amount) external priceGuard("addStake") {
        uint256 i = seed % sponsorIds.length;
        amount = bound(amount, 1e6, 2_000e6);
        _fund(i, amount);
        _asSponsor(i, abi.encodeCall(pool.addStake, (sponsorIds[i], amount)));
    }

    function removeStake(uint256 seed, uint256 shares) external priceGuard("removeStake") {
        uint256 i = seed % sponsorIds.length;
        uint256 freeShares = pool.convertToShares(pool.free(sponsorIds[i]));
        if (freeShares == 0) return;
        shares = bound(shares, 1, freeShares);
        _asSponsor(i, abi.encodeCall(pool.removeStake, (sponsorIds[i], shares)));
    }

    function vouch(uint256 sSeed, uint256 aSeed, uint256 amount, uint256 premium) external priceGuard("vouch") {
        uint256 i = sSeed % sponsorIds.length;
        (bool found, uint256 agentId) = _vouchable(sponsorIds[i], aSeed);
        if (!found) return;
        uint256 free = pool.free(sponsorIds[i]);
        if (free == 0) return;
        amount = bound(amount, 1, free * 9 / 10 + 1);
        uint256 before = pool.lines(agentId).delegatedIn;
        if (pool.lines(agentId).active) {
            _asSponsor(i, abi.encodeCall(pool.vouch, (sponsorIds[i], agentId, amount)));
        } else {
            _vouchNew(i, sponsorIds[i], agentId, amount, bound(premium, 0, 200));
        }
        if (pool.lines(agentId).delegatedIn > before) ok["vouch"] += 1;
    }

    function _vouchable(uint256 sid, uint256 seed) internal view returns (bool, uint256) {
        uint256 n = agentIds.length;
        for (uint256 k; k < n; k++) {
            uint256 agentId = agentIds[(seed % n + k) % n];
            Line memory l = pool.lines(agentId);
            if (l.active && l.sponsorId != sid) continue;
            if (pool.agentRecord(agentId).defaulted) continue;
            return (true, agentId);
        }
        return (false, 0);
    }

    function _vouchNew(uint256 i, uint256 sid, uint256 agentId, uint256 amount, uint256 premium) internal {
        uint256 pk = agentPk[agentId];
        Consent memory c = Consent(agentId, sid, vm.addr(pk), premium, nonce++, block.timestamp + 1 hours);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, pool.hashConsent(c));
        bytes memory sig = abi.encodePacked(r, s, v);
        _asSponsor(i, abi.encodeCall(pool.vouchWithConsent, (sid, agentId, amount, premium, c, sig)));
    }

    function unvouch(uint256 aSeed, uint256 amount) external priceGuard("unvouch") {
        uint256 agentId = agentIds[aSeed % agentIds.length];
        Line memory l = pool.lines(agentId);
        if (!l.active) return;
        uint256 unused = l.delegatedIn - l.principalOut;
        if (unused == 0) return;
        amount = bound(amount, 1, unused);
        _asSponsor(_sponsorIndex(l.sponsorId), abi.encodeCall(pool.unvouch, (agentId, amount)));
    }

    function borrow(uint256 aSeed, uint256 amount, uint256 term) external priceGuard("borrow") {
        Params memory p = pool.getParams();
        uint256 n = agentIds.length;
        for (uint256 k; k < n; k++) {
            uint256 agentId = agentIds[(aSeed % n + k) % n];
            (,,, uint256 avail) = pool.lineOf(agentId);
            if (avail < p.minLoan || pool.isBlocked(agentId)) continue;
            amount = bound(amount, p.minLoan, avail < p.maxLoan ? avail : p.maxLoan);
            term = bound(term, p.minTerm, p.maxTerm);
            address o = vm.addr(agentPk[agentId]);
            vm.prank(o);
            try pool.borrow(agentId, amount, SafeCast.toUint64(term), o, type(uint256).max) returns (uint256 id) {
                loanIds.push(id);
                ok["borrow"] += 1;
            } catch {}
            return;
        }
    }

    function repay(uint256 seed) external priceGuard("repay") {
        (bool found, uint256 id) = _openLoan(seed, false);
        if (!found) return;
        Loan memory ln = pool.loans(id);
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        address payer = lenders[seed % lenders.length];
        usdg.mint(payer, due);
        vm.startPrank(payer);
        usdg.approve(address(pool), due);
        try pool.repay(id, ln.agentId, due) {
            ok["repay"] += 1;
        } catch {
            ghostStuck = true;
        }
        vm.stopPrank();
    }

    function markDefault(uint256 seed) external priceGuard("markDefault") {
        (bool found, uint256 id) = _openLoan(seed, true);
        if (!found) return;
        try pool.markDefault(id) {
            ok["default"] += 1;
        } catch {
            ghostStuck = true;
        }
    }

    function leave(uint256 aSeed) external priceGuard("leave") {
        uint256 agentId = agentIds[aSeed % agentIds.length];
        vm.prank(vm.addr(agentPk[agentId]));
        try pool.leave(agentId) {} catch {}
    }

    function claimFees(uint256 seed) external priceGuard("claimFees") {
        uint256 i = seed % sponsorIds.length;
        if (pool.sponsorInfo(sponsorIds[i]).unclaimedFees == 0) return;
        _asSponsor(i, abi.encodeCall(pool.claimSponsorFees, (sponsorIds[i], sponsorActors[i])));
    }

    function fundReserve(uint256 amount) external priceGuard("fundReserve") {
        amount = bound(amount, 1, 50e6);
        usdg.mint(address(this), amount);
        usdg.approve(address(pool), amount);
        pool.fundReserve(amount);
    }

    function warp(uint256 secs) external priceGuard("warp") {
        vm.warp(block.timestamp + bound(secs, 1, 15 days));
    }

    function setParams(uint256 seed) external priceGuard("setParams") {
        Params memory p = pool.getParams();
        p.feeBps = SafeCast.toUint16(bound(seed, 1, 500));
        p.sponsorFeeBps = SafeCast.toUint16(bound(seed >> 16, 0, 4000));
        p.protocolFeeBps = SafeCast.toUint16(bound(seed >> 32, 0, 7500 - p.sponsorFeeBps));
        p.earlyExitBps = SafeCast.toUint16(bound(seed >> 48, 0, 200));
        p.maxUtilizationBps = SafeCast.toUint16(bound(seed >> 64, 5000, 10_000));
        p.keeperBounty = SafeCast.toUint64(bound(seed >> 80, 0, 1e6));
        p.minScoreTerm = SafeCast.toUint32(bound(seed >> 96, 0, 14 days));
        vm.prank(admin);
        pool.setParams(p);
    }

    function newAgent() external priceGuard("newAgent") {
        if (agentIds.length >= 24) return;
        _newAgent();
    }

    // ---------------------------------------------------------------------------------------------
    // Views for the invariants
    // ---------------------------------------------------------------------------------------------

    function agentCount() external view returns (uint256) {
        return agentIds.length;
    }

    function sponsorCount() external view returns (uint256) {
        return sponsorIds.length;
    }

    function lenderCount() external view returns (uint256) {
        return lenders.length;
    }

    function loanCount() external view returns (uint256) {
        return loanIds.length;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _newAgent() internal {
        uint256 pk = nextPk++;
        vm.prank(vm.addr(pk));
        uint256 id = registry.register();
        agentIds.push(id);
        agentPk[id] = pk;
    }

    function _fund(uint256 i, uint256 amount) internal {
        address a = sponsorActors[i];
        usdg.mint(a, amount);
        _asSponsorRaw(i, address(usdg), abi.encodeCall(usdg.approve, (address(pool), amount)));
    }

    function _asSponsor(uint256 i, bytes memory data) internal {
        _asSponsorRaw(i, address(pool), data);
    }

    function _asSponsorRaw(uint256 i, address target, bytes memory data) internal {
        address a = sponsorActors[i];
        if (a.code.length != 0) {
            try HookSponsor(a).exec(target, data) {} catch {}
        } else {
            vm.prank(a);
            (bool success,) = target.call(data);
            success;
        }
    }

    /// @dev Find an open loan (optionally one that is past its default time), scanning from a seed.
    function _openLoan(uint256 seed, bool defaultable) internal view returns (bool, uint256) {
        uint256 n = loanIds.length;
        for (uint256 k; k < n; k++) {
            uint256 id = loanIds[(seed % n + k) % n];
            Loan memory ln = pool.loans(id);
            if (ln.status != LoanStatus.Open) continue;
            if (defaultable && block.timestamp <= ln.defaultableAt) continue;
            return (true, id);
        }
        return (false, 0);
    }

    function _sponsorIndex(uint256 sid) internal view returns (uint256) {
        for (uint256 i; i < sponsorIds.length; i++) {
            if (sponsorIds[i] == sid) return i;
        }
        revert("unknown sponsor");
    }
}
