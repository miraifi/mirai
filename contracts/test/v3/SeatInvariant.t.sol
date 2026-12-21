// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {console2} from "forge-std/console2.sol";

import {SeatV3Base} from "./SeatV3Base.sol";
import {SeatVault2} from "../../src/v3/SeatVault2.sol";
import {SeatMarket} from "../../src/v3/SeatMarket.sol";
import {Book, Rules, Totals, Stop} from "../../src/v3/SeatTypes.sol";
import {MiraiPool} from "../../src/MiraiPool.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockUSDG} from "../mocks/MockUSDG.sol";
import {MockV4Manager} from "../mocks/MockV4Manager.sol";
import {MockSeatSeller} from "../mocks/MockSeatSeller.sol";
import {Loan, LoanStatus, Line} from "../../src/MiraiTypes.sol";

/// @notice Random owners, prices and time against the second seat vault.
contract SeatHandler is CommonBase, StdUtils {
    struct Parts {
        SeatVault2 vault;
        MiraiPool pool;
        SeatMarket market;
        MockV4Manager manager;
        MockSeatSeller seller;
        MockERC20 token;
        MockUSDG usdg;
        address poster;
        address operator;
        bytes32 tokenPool;
    }

    Parts internal p;
    uint256[] public agents;
    address[] public owners;
    uint256[] public loans;
    uint256 public price = 1e18;
    bool public directBorrowWorked;
    bool public overLent;
    uint256 public draws;
    uint256 public rescues;
    uint256 public defaults;

    constructor(Parts memory parts, uint256[] memory agents_, address[] memory owners_) {
        p = parts;
        agents = agents_;
        owners = owners_;
    }

    function loanCount() external view returns (uint256) {
        return loans.length;
    }

    function movePrice(uint256 seed, uint256 wait) external {
        price = _bound(seed, price * 6 / 10, price * 14 / 10);
        if (price < 1e14) price = 1e14;
        if (price > 1e21) price = 1e21;
        p.manager.setPrice(p.tokenPool, uint256(2_000e6) * 1e30, (price + price / 1e9 + 1) * 1e18);
        p.seller.setRate(price * 97 / 100);
        vm.warp(block.timestamp + _bound(wait, 6 minutes, 90 minutes));
        vm.prank(p.poster);
        p.market.post(price);
    }

    function pass(uint256 t) external {
        vm.warp(block.timestamp + _bound(t, 1 hours, 6 days));
        vm.prank(p.poster);
        p.market.post(price);
    }

    function draw(uint256 a, uint256 amount, uint256 term) external {
        uint256 i = a % agents.length;
        (uint256 can,,) = p.vault.drawable(agents[i]);
        // mostly what is really on offer, sometimes more than that
        amount = can < 5e6 ? 5e6 : _bound(amount, 5e6, can + 5e6);
        vm.prank(owners[i]);
        try p.vault.draw(agents[i], amount, uint32(_bound(term, 1 days, 10 days)), owners[i], type(uint256).max) returns (
            uint256 id
        ) {
            loans.push(id);
            draws += 1;
            // right after any draw the stake is worth at least 4x everything the agent owes in principal
            Book memory b = p.vault.books(agents[i]);
            if ((b.staked - b.pendingRelease) * price / 1e30 < p.pool.lines(agents[i]).principalOut * 4) overLent = true;
        } catch {}
    }

    function direct(uint256 a, uint256 amount, uint256 term) external {
        uint256 i = a % agents.length;
        vm.prank(owners[i]);
        try p.pool.borrow(agents[i], _bound(amount, 5e6, 50e6), uint64(term % 40 days), owners[i], type(uint256).max) {
            directBorrowWorked = true;
        } catch {}
    }

    function repay(uint256 s) external {
        if (loans.length == 0) return;
        uint256 id = loans[s % loans.length];
        Loan memory ln = p.pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        p.usdg.mint(address(this), due);
        p.usdg.approve(address(p.pool), due);
        p.pool.repay(id, ln.agentId, due);
    }

    function record(uint256 s) external {
        if (loans.length == 0) return;
        try p.vault.recordLoan(loans[s % loans.length]) {} catch {}
    }

    function markDefault(uint256 s) external {
        if (loans.length == 0) return;
        uint256 id = loans[s % loans.length];
        Loan memory ln = p.pool.loans(id);
        if (ln.status != LoanStatus.Open || block.timestamp <= ln.defaultableAt) return;
        p.pool.markDefault(id);
        defaults += 1;
    }

    function call(uint256 a) external {
        try p.vault.callStake(agents[a % agents.length]) {} catch {}
    }

    function rescue(uint256 s) external {
        if (loans.length == 0) return;
        uint256 id = loans[s % loans.length];
        Loan memory ln = p.pool.loans(id);
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        vm.prank(p.operator);
        try p.vault.rescue(id, due * 1e30 * 105 / 100 / price, 0) {
            rescues += 1;
        } catch {}
    }

    /// @dev A crash on an open loan, the call, the wait and the sale, as the keeper would do it.
    function crashAndRescue(uint256 s, uint256 depthOfFall) external {
        if (loans.length == 0) return;
        uint256 id = loans[s % loans.length];
        Loan memory ln = p.pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        // down to where the stake is worth 1.15 to 1.95 times what this agent owes
        uint256 staked = p.vault.books(ln.agentId).staked;
        uint256 owed = p.pool.lines(ln.agentId).principalOut;
        if (staked == 0) return;
        uint256 to = owed * 1e30 / staked * _bound(depthOfFall, 115, 195) / 100;
        if (to >= price || to < 1e14) return;
        price = to;
        p.manager.setPrice(p.tokenPool, uint256(2_000e6) * 1e30, (price + price / 1e9 + 1) * 1e18);
        p.seller.setRate(price * 97 / 100);
        vm.warp(block.timestamp + 10 minutes);
        vm.prank(p.poster);
        p.market.post(price);
        try p.vault.callStake(ln.agentId) {} catch {}
        vm.warp(block.timestamp + 31 minutes);
        vm.prank(p.poster);
        p.market.post(price);
        this.rescue(s);
    }

    /// @dev The borrower is gone: time runs past the grace and somebody marks the loan.
    function walkAway(uint256 s) external {
        if (loans.length == 0) return;
        uint256 id = loans[s % loans.length];
        Loan memory ln = p.pool.loans(id);
        if (ln.status != LoanStatus.Open) return;
        if (block.timestamp <= ln.defaultableAt) vm.warp(uint256(ln.defaultableAt) + 1);
        vm.prank(p.poster);
        try p.market.post(price) {} catch {}
        p.pool.markDefault(id);
        defaults += 1;
    }

    function recover(uint256 amount) external {
        uint256 seized = p.vault.totals().seized;
        if (seized == 0) return;
        vm.prank(p.operator);
        try p.vault.recover(_bound(amount, 1, seized), 0) {} catch {}
    }

    function burn() external {
        try p.vault.burnSeized() {} catch {}
    }

    function stakeMore(uint256 a, uint256 amount) external {
        uint256 i = a % agents.length;
        amount = _bound(amount, 1e15, 500e18);
        p.token.mint(owners[i], amount);
        vm.startPrank(owners[i]);
        p.token.approve(address(p.vault), amount);
        try p.vault.stake(agents[i], amount) {} catch {}
        vm.stopPrank();
    }

    function ask(uint256 a, uint256 amount) external {
        if (amount % 4 != 0) return; // not all the time, or nobody ever has a stake to borrow on
        uint256 i = a % agents.length;
        uint256 staked = p.vault.books(agents[i]).staked;
        if (staked == 0) return;
        vm.prank(owners[i]);
        try p.vault.requestRelease(agents[i], _bound(amount, 1, staked)) {} catch {}
    }

    function release(uint256 a) external {
        uint256 i = a % agents.length;
        vm.prank(owners[i]);
        try p.vault.release(agents[i]) {} catch {}
    }

    function trim(uint256 a) external {
        try p.vault.trim(agents[a % agents.length]) {} catch {}
    }

    function raise(uint256 a) external {
        uint256 i = a % agents.length;
        vm.prank(owners[i]);
        try p.vault.raise(agents[i]) {} catch {}
    }

    function claim(uint256 a) external {
        uint256 i = a % agents.length;
        vm.prank(owners[i]);
        try p.vault.claimFees(agents[i]) {} catch {}
    }
}

contract SeatInvariantTest is SeatV3Base {
    SeatHandler internal h;
    uint256[] internal agents;
    address[] internal owners;

    function setUp() public override {
        super.setUp();
        Rules memory r = vault.rules();
        r.breakerFloor = uint64(5_000 * USD); // keep lending after defaults, so the runs go deep
        vm.prank(admin);
        vault.setRules(r);
        uint256[8] memory pks = [alicePk, bobPk, carolPk, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5];
        for (uint256 i; i < 8; ++i) {
            agents.push(_open(pks[i], 400e18, 50 * USD));
            owners.push(vm.addr(pks[i]));
        }
        h = new SeatHandler(
            SeatHandler.Parts(
                vault, pool, market, manager, seller, token, usdg, poster, operator, TOKEN_POOL
            ),
            agents,
            owners
        );
        targetContract(address(h));
    }

    /// @dev Not a check: shows that the runs really lend, rescue and default.
    function afterInvariant() public view {
        console2.log("draws / rescues / defaults:", h.draws(), h.rescues(), h.defaults());
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 120
    function invariant_vaultSound() public view {
        _assertVaultSound();
        assertFalse(h.directBorrowWorked(), "borrowed around the vault");
        assertFalse(h.overLent(), "lent past the cover");
        Totals memory t = vault.totals();
        uint256 out;
        uint256 staked;
        for (uint256 i; i < agents.length; ++i) {
            Book memory b = vault.books(agents[i]);
            staked += b.staked;
            assertLe(b.pendingRelease, b.staked, "release over stake");
            uint256[] memory list = vault.openLoansOf(agents[i]);
            for (uint256 j; j < list.length; ++j) {
                out += pool.loans(list[j]).principal;
            }
        }
        assertEq(t.principalOut, out, "principal out");
        assertEq(t.staked, staked, "staked");
        assertEq(pool.totalBadDebt(), 0, "lenders lost");
    }
}
