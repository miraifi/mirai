// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiPool} from "../../src/MiraiPool.sol";
import {MiraiLens} from "../../src/MiraiLens.sol";
import {InviteBond} from "../../src/InviteBond.sol";
import {TreasurySponsor, IInviteBond, IScoreLens} from "../../src/TreasurySponsor.sol";
import {StockVault} from "../../src/StockVault.sol";
import {SeatVault} from "../../src/SeatVault.sol";
import {Params, Consent, Loan, LoanStatus, Line, AgentRecord, SponsorView} from "../../src/MiraiTypes.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";
import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";

import {MockUSDG} from "../mocks/MockUSDG.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockRegistry} from "../mocks/MockRegistry.sol";
import {MockFeed} from "../mocks/MockFeed.sol";
import {MockPriceOracle} from "../mocks/MockPriceOracle.sol";

/// @notice Shared fixture: the whole MIRAI system on mocks, plus signing helpers.
abstract contract MiraiTestBase is Test {
    uint256 internal constant USD = 1e6;
    uint256 internal constant ONE_SHARE = 1e12;

    MockUSDG internal usdg;
    MockRegistry internal registry;
    MiraiPool internal pool;
    MiraiLens internal lens;
    InviteBond internal bond;
    TreasurySponsor internal treasury;
    StockVault internal stockVault;
    SeatVault internal seatVault;
    MockERC20 internal stock; // 18-decimal stock token
    MockFeed internal stockFeed; // 8-decimal feed
    MockERC20 internal platform; // 18-decimal platform token
    MockPriceOracle internal oracle;

    address internal admin = makeAddr("admin");
    address internal safe = makeAddr("safe");
    address internal stockTreasury = makeAddr("stockTreasury");
    address internal lender = makeAddr("lender");
    address internal lender2 = makeAddr("lender2");
    address internal sponsorEoa = makeAddr("sponsor");
    address internal keeper = makeAddr("keeper");

    uint256 internal alicePk = 0xA11CE;
    uint256 internal bobPk = 0xB0B;
    uint256 internal carolPk = 0xCA201;
    uint256 internal signerPk = 0x51619E7;
    address internal alice;
    address internal bob;
    address internal carol;
    address internal inviteSigner;

    uint256 internal treasuryId;
    uint256 internal stockVaultId;
    uint256 internal seatVaultId;

    uint256 internal nonceCounter = 1;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        alice = vm.addr(alicePk);
        bob = vm.addr(bobPk);
        carol = vm.addr(carolPk);
        inviteSigner = vm.addr(signerPk);

        usdg = new MockUSDG();
        registry = new MockRegistry();
        pool = new MiraiPool(IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin);
        lens = new MiraiLens(IMiraiPool(address(pool)), IIdentityRegistry(address(registry)));
        bond = new InviteBond(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), safe, admin
        );
        treasury = new TreasurySponsor(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IInviteBond(address(bond)),
            IScoreLens(address(lens)),
            inviteSigner,
            admin
        );
        stockVault = new StockVault(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), stockTreasury, admin
        );
        seatVault = new SeatVault(
            IMiraiPool(address(pool)), IERC20(address(usdg)), IIdentityRegistry(address(registry)), admin
        );

        stock = new MockERC20("Test Stock", "TSTK", 18);
        stockFeed = new MockFeed(8, 100e8); // $100
        platform = new MockERC20("Test Platform", "PLAT", 18);
        oracle = new MockPriceOracle();
        oracle.setPrice(address(platform), 1e6, block.timestamp, false); // $1

        vm.startPrank(admin);
        treasuryId = treasury.registerIdentity();
        stockVaultId = stockVault.registerIdentity();
        seatVaultId = seatVault.registerIdentity();
        stockVault.listToken(address(stock), IAggregatorV3(address(stockFeed)), 5000, StockVault.TokenStatus.Open);
        seatVault.setPlatformToken(IERC20(address(platform)), IPriceOracle(address(oracle)));
        // the only wallet unlocked capital may go to (set once, like the production deploy does)
        treasury.setPayout(safe);
        stockVault.setPayout(safe);
        seatVault.setPayout(safe);
        vm.stopPrank();

        vm.label(address(pool), "pool");
        vm.label(address(usdg), "usdg");
        vm.label(address(registry), "registry");
        vm.label(address(treasury), "treasury");
        vm.label(address(stockVault), "stockVault");
        vm.label(address(seatVault), "seatVault");
    }

    // ---------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------

    function _mint(address to, uint256 amount) internal {
        usdg.mint(to, amount);
    }

    function _register(address owner_) internal returns (uint256 id) {
        vm.prank(owner_);
        id = registry.register();
    }

    function _deposit(address who, uint256 amount) internal returns (uint256 shares) {
        _mint(who, amount);
        vm.startPrank(who);
        usdg.approve(address(pool), amount);
        shares = pool.deposit(amount, who, 0);
        vm.stopPrank();
    }

    /// @dev Register an identity for `who` and enroll it as a root sponsor with `amount`.
    function _enroll(address who, uint256 amount) internal returns (uint256 id) {
        id = _register(who);
        _mint(who, amount);
        vm.startPrank(who);
        usdg.approve(address(pool), amount);
        pool.enrollRoot(id, amount);
        vm.stopPrank();
    }

    function _consent(uint256 pk, uint256 agentId, uint256 sponsorId, uint256 maxPremiumBps)
        internal
        returns (Consent memory c, bytes memory sig)
    {
        c = Consent({
            agentId: agentId,
            sponsorId: sponsorId,
            owner: vm.addr(pk),
            maxPremiumBps: maxPremiumBps,
            nonce: nonceCounter++,
            deadline: block.timestamp + 1 days
        });
        sig = _signConsent(pk, c);
    }

    function _signConsent(uint256 pk, Consent memory c) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, pool.hashConsent(c));
        return abi.encodePacked(r, s, v);
    }

    function _vouch(
        address sponsor,
        uint256 sponsorId,
        uint256 agentPk,
        uint256 agentId,
        uint256 amount,
        uint256 premium
    ) internal {
        (Consent memory c, bytes memory sig) = _consent(agentPk, agentId, sponsorId, premium);
        vm.prank(sponsor);
        pool.vouchWithConsent(sponsorId, agentId, amount, premium, c, sig);
    }

    function _borrow(address who, uint256 agentId, uint256 amount, uint64 term) internal returns (uint256 loanId) {
        vm.prank(who);
        loanId = pool.borrow(agentId, amount, term, who, type(uint256).max);
    }

    function _repay(address payer, uint256 loanId) internal {
        Loan memory ln = pool.loans(loanId);
        uint256 due = uint256(ln.principal) + ln.fee + ln.premium;
        _mint(payer, due);
        vm.startPrank(payer);
        usdg.approve(address(pool), due);
        pool.repay(loanId, ln.agentId, due);
        vm.stopPrank();
    }

    function _invite(uint256 agentId, address owner_, uint256 expiry) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, treasury.hashInvite(agentId, owner_, expiry));
        return abi.encodePacked(r, s, v);
    }

    function _postBond(address owner_, uint256 agentId) internal {
        _mint(owner_, 5 * USD);
        vm.startPrank(owner_);
        usdg.approve(address(bond), 5 * USD);
        bond.postBond(agentId);
        vm.stopPrank();
    }

    /// @dev Fund the treasury and sweep it into the pool.
    function _fundTreasury(uint256 amount) internal {
        _mint(address(treasury), amount);
        treasury.sweep();
    }

    function _fundVault(address vault, uint256 amount) internal {
        _mint(address(this), amount);
        usdg.approve(vault, amount);
        if (vault == address(stockVault)) stockVault.fund(amount);
        else seatVault.fund(amount);
    }

    /// @dev Precise share-price comparison: (A1+1)/(S1+V) >= (A0+1)/(S0+V).
    function _priceNotBelow(uint256 a1, uint256 s1, uint256 a0, uint256 s0) internal pure returns (bool) {
        return (a1 + 1) * (s0 + 1e6) >= (a0 + 1) * (s1 + 1e6);
    }

    function _snap() internal view returns (uint256 a, uint256 s) {
        return (pool.totalAssets(), pool.totalShares());
    }

    function _usdgBalanceCovers() internal view returns (bool) {
        return usdg.balanceOf(address(pool)) >= pool.liquid() + pool.reserve() + pool.totalSponsorFees();
    }
}
