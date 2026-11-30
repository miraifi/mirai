// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPool} from "../../../src/MiraiPool.sol";
import {Params, Consent, Loan, LoanStatus, AgentRecord} from "../../../src/MiraiTypes.sol";
import {IIdentityRegistry} from "../../../src/interfaces/IIdentityRegistry.sol";
import {IMiraiAgentPool} from "../../../src/v2/agent/interfaces/IMiraiAgentPool.sol";
import {AutoRepay} from "../../../src/v2/agent/AutoRepay.sol";
import {LineKey} from "../../../src/v2/agent/LineKey.sol";
import {AgentLease} from "../../../src/v2/agent/AgentLease.sol";
import {IncomeRouter} from "../../../src/v2/agent/IncomeRouter.sol";

import {MockRegistry} from "../../mocks/MockRegistry.sol";
import {FreezableUSDG} from "./mocks/FreezableUSDG.sol";

/// @notice Shared fixture for the agent-side v2 contracts: a real MiraiPool on a mock registry and a freezable USDG,
///         a funded pool, one root sponsor, and the four new contracts.
abstract contract AgentTestBase is Test {
    uint256 internal constant USD = 1e6;
    uint256 internal constant WINDOW = 6 hours;

    FreezableUSDG internal usdg;
    MockRegistry internal registry;
    MiraiPool internal pool;
    IMiraiAgentPool internal ipool;

    AutoRepay internal autoRepay;
    LineKey internal lineKey;
    AgentLease internal lease;
    IncomeRouter internal router;

    address internal admin = makeAddr("admin");
    address internal guardian = makeAddr("guardian");
    address internal lender = makeAddr("lender");
    address internal sponsorEoa = makeAddr("sponsor");
    address internal keeper = makeAddr("keeper");

    uint256 internal alicePk = 0xA11CE;
    uint256 internal bobPk = 0xB0B;
    address internal alice;
    address internal bob;

    uint256 internal sponsorId;
    uint256 internal nonceCounter = 1;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        alice = vm.addr(alicePk);
        bob = vm.addr(bobPk);

        usdg = new FreezableUSDG();
        registry = new MockRegistry();
        pool = new MiraiPool(IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin);
        ipool = IMiraiAgentPool(address(pool));

        autoRepay = new AutoRepay(ipool, guardian, WINDOW);
        lineKey = new LineKey(ipool);
        lease = new AgentLease(ipool, guardian);
        router = new IncomeRouter(ipool, guardian, WINDOW);

        _deposit(lender, 100_000 * USD);
        sponsorId = _enroll(sponsorEoa, 50_000 * USD);

        vm.label(address(pool), "pool");
        vm.label(address(usdg), "usdg");
        vm.label(address(registry), "registry");
        vm.label(address(autoRepay), "autoRepay");
        vm.label(address(lineKey), "lineKey");
        vm.label(address(lease), "lease");
        vm.label(address(router), "router");
    }

    // ---------------------------------------------------------------------------------------------
    // Pool helpers
    // ---------------------------------------------------------------------------------------------

    function _mint(address to, uint256 amount) internal {
        usdg.mint(to, amount);
    }

    function _register(address owner_) internal returns (uint256 id) {
        vm.prank(owner_);
        id = registry.register();
    }

    function _deposit(address who, uint256 amount) internal {
        _mint(who, amount);
        vm.startPrank(who);
        usdg.approve(address(pool), amount);
        pool.deposit(amount, who, 0);
        vm.stopPrank();
    }

    function _enroll(address who, uint256 amount) internal returns (uint256 id) {
        id = _register(who);
        _mint(who, amount);
        vm.startPrank(who);
        usdg.approve(address(pool), amount);
        pool.enrollRoot(id, amount);
        vm.stopPrank();
    }

    /// @dev Vouch a line of `amount` for `agentId`, owned by the holder of `ownerPk`.
    function _vouch(uint256 ownerPk, uint256 agentId, uint256 amount, uint256 premiumBps) internal {
        Consent memory c = Consent({
            agentId: agentId,
            sponsorId: sponsorId,
            owner: vm.addr(ownerPk),
            maxPremiumBps: premiumBps,
            nonce: nonceCounter++,
            deadline: block.timestamp + 1 days
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerPk, pool.hashConsent(c));
        vm.prank(sponsorEoa);
        pool.vouchWithConsent(sponsorId, agentId, amount, premiumBps, c, abi.encodePacked(r, s, v));
    }

    /// @dev A new agent of the holder of `ownerPk` with a line of `line`.
    function _agentWithLine(uint256 ownerPk, uint256 line) internal returns (uint256 agentId) {
        agentId = _register(vm.addr(ownerPk));
        _vouch(ownerPk, agentId, line, 0);
    }

    function _borrow(address who, uint256 agentId, uint256 amount, uint256 term) internal returns (uint256 loanId) {
        vm.prank(who);
        loanId = pool.borrow(agentId, amount, uint64(term), who, type(uint256).max);
    }

    function _dueOf(uint256 loanId) internal view returns (uint256) {
        Loan memory ln = pool.loans(loanId);
        return uint256(ln.principal) + ln.fee + ln.premium;
    }

    function _statusOf(uint256 loanId) internal view returns (LoanStatus) {
        return pool.loans(loanId).status;
    }

    function _repayByHand(address payer, uint256 loanId) internal {
        uint256 due = _dueOf(loanId);
        _mint(payer, due);
        vm.startPrank(payer);
        usdg.approve(address(pool), due);
        pool.repay(loanId, pool.loans(loanId).agentId, due);
        vm.stopPrank();
    }

    function _setWallet(address owner_, uint256 agentId, address wallet) internal {
        vm.prank(owner_);
        registry.setAgentWallet(agentId, wallet);
    }

    function _fund(address who, address spender, uint256 amount) internal {
        _mint(who, amount);
        vm.prank(who);
        usdg.approve(spender, type(uint256).max);
    }

    function _list1(uint256 x) internal pure returns (uint256[] memory a) {
        a = new uint256[](1);
        a[0] = x;
    }

    function _list2(uint256 x, uint256 y) internal pure returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = x;
        a[1] = y;
    }

    function _none() internal pure returns (uint256[] memory a) {
        a = new uint256[](0);
    }

    function _addrs1(address x) internal pure returns (address[] memory a) {
        a = new address[](1);
        a[0] = x;
    }
}
