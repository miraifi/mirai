// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MiraiTestBase} from "../utils/MiraiTestBase.sol";
import {MockV4Manager} from "../mocks/MockV4Manager.sol";
import {MockSeatSeller} from "../mocks/MockSeatSeller.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {SeatMarket} from "../../src/v3/SeatMarket.sol";
import {SeatVault2} from "../../src/v3/SeatVault2.sol";
import {Book, Rules, Totals, Stop} from "../../src/v3/SeatTypes.sol";
import {ISeatMarket} from "../../src/interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../../src/interfaces/ISeatSeller.sol";
import {IMiraiPool} from "../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../src/interfaces/IIdentityRegistry.sol";
import {Consent} from "../../src/MiraiTypes.sol";

/// @notice The second seat vault on mocks. ETH is $2,000 and the token starts at $1.
abstract contract SeatV3Base is MiraiTestBase {
    bytes32 internal constant TOKEN_POOL = keccak256("token pool");
    bytes32 internal constant USDG_POOL = keccak256("usdg pool");
    uint256 internal constant P1 = 1e6 * 1e12; // $1 in the market's unit

    MockV4Manager internal manager;
    SeatMarket internal market;
    MockSeatSeller internal seller;
    SeatVault2 internal vault;
    MockERC20 internal token;
    address internal poster = makeAddr("poster");
    address internal operator = makeAddr("vaultOperator");
    uint256 internal vaultId;

    function setUp() public virtual override {
        super.setUp();
        token = new MockERC20("Stake", "STK", 18);
        manager = new MockV4Manager();
        manager.setPrice(USDG_POOL, 2_000e6, 1e18);
        manager.setLiquidity(TOKEN_POOL, 1e24);
        _spot(P1);
        market = new SeatMarket(address(token), 18, address(manager), TOKEN_POOL, USDG_POOL, admin, poster);
        seller = new MockSeatSeller(IERC20(address(token)), usdg, P1);
        vault = _newVault();
        vm.startPrank(admin);
        vaultId = vault.registerIdentity();
        vault.setPayout(safe);
        vault.setSeller(ISeatSeller(address(seller)));
        vm.stopPrank();
        _fund2(2_000 * USD);
        _post(P1);
    }

    /// @dev The vault under test. SeatVault2Fix.t.sol runs the same tests against the fixed copy.
    function _newVault() internal virtual returns (SeatVault2) {
        return new SeatVault2(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IERC20(address(token)),
            ISeatMarket(address(market)),
            operator,
            admin
        );
    }

    /// @dev Move the pool's price. `p` in the market's unit.
    function _spot(uint256 p) internal {
        // token per ETH = 2000e6 * 1e12 / p whole tokens. A hair above p, so that rounding never puts it under.
        p += p / 1e9 + 1;
        manager.setPrice(TOKEN_POOL, uint256(2_000e6) * 1e12 * 1e18, p * 1e18);
    }

    function _post(uint256 p) internal {
        vm.prank(poster);
        market.post(p);
    }

    /// @dev Market and keeper move together.
    function _move(uint256 p) internal {
        _spot(p);
        skip(6 minutes);
        _post(p);
    }

    /// @dev Pass time with a post every half hour.
    function _passDays(uint256 d, uint256 p) internal {
        _spot(p);
        for (uint256 i; i < d * 48; ++i) {
            skip(30 minutes);
            _post(p);
        }
    }

    function _fund2(uint256 amount) internal {
        _mint(address(this), amount);
        usdg.approve(address(vault), amount);
        vault.fund(amount);
    }

    function _open(uint256 pk, uint256 stakeAmount, uint256 line) internal returns (uint256 agentId) {
        address who = vm.addr(pk);
        agentId = _register(who);
        token.mint(who, stakeAmount);
        (Consent memory c, bytes memory sig) = _consent(pk, agentId, vaultId, 0);
        vm.startPrank(who);
        token.approve(address(vault), stakeAmount);
        pool.setOperator(agentId, address(vault), true);
        vault.open(agentId, stakeAmount, line, c, sig);
        vm.stopPrank();
    }

    function _draw(address who, uint256 agentId, uint256 amount, uint32 term) internal returns (uint256 loanId) {
        vm.prank(who);
        loanId = vault.draw(agentId, amount, term, who, type(uint256).max);
    }

    function _limitOf(uint256 agentId) internal view returns (uint256 available, Stop why) {
        (available, why,) = vault.drawable(agentId);
    }

    /// @dev Vault books balance: every stake token held is staked or seized, every USDG promised can be paid.
    function _assertVaultSound() internal view {
        Totals memory t = vault.totals();
        assertEq(token.balanceOf(address(vault)), t.staked + t.seized, "stake tokens");
        uint256 waiting = pool.sponsorInfo(vaultId).unclaimedFees;
        assertGe(usdg.balanceOf(address(vault)) + waiting, t.buffer + t.bookFees, "usdg");
        assertEq(pool.sponsorInfo(vaultId).maxTerm, 1, "lock");
        assertEq(pool.sponsorInfo(vaultId).hook, address(vault), "hook");
    }
}
