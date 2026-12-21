// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiTestBase} from "../../utils/MiraiTestBase.sol";
import {MockERC20} from "../../mocks/MockERC20.sol";
import {Consent, Loan, Params} from "../../../src/MiraiTypes.sol";
import {IMiraiPool} from "../../../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../../src/interfaces/IIdentityRegistry.sol";
import {IPriceOracle} from "../../../src/interfaces/IPriceOracle.sol";

import {PoolSteward} from "../../../src/v2/gov/PoolSteward.sol";
import {RevenueRouter} from "../../../src/v2/gov/RevenueRouter.sol";
import {BuyAndBack} from "../../../src/v2/gov/BuyAndBack.sol";
import {EthosLane} from "../../../src/v2/gov/EthosLane.sol";
import {TokenSeatVault} from "../../../src/v2/gov/TokenSeatVault.sol";
import {IStewardPool, IReserveFunder, IMiraiSwapRouter, IBuyPrice} from "../../../src/v2/gov/interfaces/IGovDeps.sol";

import {MockSwapRouter, MockBuyPrice} from "./mocks/GovMocks.sol";

/// @notice The MIRAI v1 system (pool, treasury, vaults on mocks) plus the v2 governance set, wired the way the deploy
///         script wires it: a TimelockController (the Safe proposes and executes) owns every governance contract, the
///         steward owns the pool.
abstract contract GovTestBase is MiraiTestBase {
    uint256 internal constant TL_DELAY = 2 days;
    /// @dev $0.001 per $MIRAI, in USDG base units per whole token
    uint256 internal constant MIRAI_PRICE = 1000;
    /// @dev 2x cover at $0.001: 2,000 tokens per USDG of line
    uint256 internal constant STAKE_PER_USD = 2_000e18;

    TimelockController internal timelock;
    PoolSteward internal steward;
    RevenueRouter internal router;
    BuyAndBack internal buyBack;
    EthosLane internal lane;
    TokenSeatVault internal vault;
    MockERC20 internal mirai;
    MockSwapRouter internal swapRouter;

    address internal govSafe = makeAddr("govSafe");
    address internal guardian = makeAddr("guardian");
    address internal stranger = makeAddr("stranger");
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal attesterPk = 0xA77E57;
    address internal attester;

    uint256 internal laneId;
    uint256 internal vaultId;
    uint256 internal saltNonce;

    function setUp() public virtual override {
        super.setUp();
        attester = vm.addr(attesterPk);

        address[] memory roles = new address[](1);
        roles[0] = govSafe;
        timelock = new TimelockController(TL_DELAY, roles, roles, address(0));

        mirai = new MockERC20("MIRAI", "MIRAI", 18);
        swapRouter = new MockSwapRouter();
        mirai.mint(address(swapRouter), 1e33);
        swapRouter.setRate(1000e18); // 1,000 tokens per USDG, the oracle price

        buyBack = new BuyAndBack(
            IERC20(address(usdg)),
            IERC20(address(mirai)),
            IMiraiSwapRouter(address(swapRouter)),
            IBuyPrice(address(new MockBuyPrice(address(oracle)))),
            address(0),
            address(timelock),
            guardian
        );
        router = new RevenueRouter(
            IERC20(address(usdg)),
            IReserveFunder(address(pool)),
            address(treasury),
            address(buyBack),
            address(timelock),
            guardian
        );
        steward = new PoolSteward(IStewardPool(address(pool)), address(router), address(timelock), guardian);

        // sponsor roots are bootstrapped by the deployer (this test), then handed to the timelock
        lane = new EthosLane(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            attester,
            address(this),
            guardian
        );
        vault = new TokenSeatVault(
            IMiraiPool(address(pool)),
            IERC20(address(usdg)),
            IIdentityRegistry(address(registry)),
            IERC20(address(mirai)),
            IPriceOracle(address(oracle)),
            address(0),
            address(this),
            guardian
        );
        laneId = lane.registerIdentity();
        vaultId = vault.registerIdentity();
        lane.setPayout(safe);
        vault.setPayout(safe);
        vault.setSizing(100e18, 1_000_000e18, STAKE_PER_USD);
        lane.transferOwnership(address(timelock));
        vault.transferOwnership(address(timelock));

        address[] memory targets = new address[](2);
        targets[0] = address(lane);
        targets[1] = address(vault);
        bytes[] memory datas = new bytes[](2);
        datas[0] = abi.encodeWithSignature("acceptOwnership()");
        datas[1] = abi.encodeWithSignature("acceptOwnership()");
        _viaTimelockBatch(targets, datas);

        // the pool's owner starts the transfer; anyone completes it
        vm.prank(admin);
        pool.transferOwnership(address(steward));
        steward.acceptPoolOwnership();

        _freshPrice();

        vm.label(address(timelock), "timelock");
        vm.label(address(steward), "steward");
        vm.label(address(router), "router");
        vm.label(address(buyBack), "buyBack");
        vm.label(address(lane), "lane");
        vm.label(address(vault), "vault");
        vm.label(address(mirai), "mirai");
    }

    // ---------------------------------------------------------------------------------------------
    // Timelock helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev Schedule `data` on `target` from the Safe, wait the delay, execute.
    function _viaTimelock(address target, bytes memory data) internal returns (bytes32 salt) {
        salt = bytes32(++saltNonce);
        vm.prank(govSafe);
        timelock.schedule(target, 0, data, bytes32(0), salt, TL_DELAY);
        vm.warp(block.timestamp + TL_DELAY);
        vm.prank(govSafe);
        timelock.execute(target, 0, data, bytes32(0), salt);
    }

    function _viaTimelockBatch(address[] memory targets, bytes[] memory datas) internal {
        uint256[] memory values = new uint256[](targets.length);
        bytes32 salt = bytes32(++saltNonce);
        vm.prank(govSafe);
        timelock.scheduleBatch(targets, values, datas, bytes32(0), salt, TL_DELAY);
        vm.warp(block.timestamp + TL_DELAY);
        vm.prank(govSafe);
        timelock.executeBatch(targets, values, datas, bytes32(0), salt);
    }

    /// @dev Expect the timelock's execution of `data` on `target` to revert with `err` (scheduling succeeds).
    function _viaTimelockExpectRevert(address target, bytes memory data, bytes memory err) internal {
        bytes32 salt = bytes32(++saltNonce);
        vm.prank(govSafe);
        timelock.schedule(target, 0, data, bytes32(0), salt, TL_DELAY);
        vm.warp(block.timestamp + TL_DELAY);
        vm.prank(govSafe);
        vm.expectRevert(err);
        timelock.execute(target, 0, data, bytes32(0), salt);
    }

    // ---------------------------------------------------------------------------------------------
    // Other helpers
    // ---------------------------------------------------------------------------------------------

    function _freshPrice() internal {
        oracle.setPrice(address(mirai), MIRAI_PRICE, block.timestamp, false);
    }

    function _defaultParams() internal pure returns (Params memory p) {
        p = Params({
            minLoan: 5e6,
            maxLoan: 500e6,
            minTerm: 1 days,
            maxTerm: 30 days,
            grace: 3 days,
            feeBps: 100,
            sponsorFeeBps: 2500,
            protocolFeeBps: 2500,
            minStake: 10e6,
            maxUtilizationBps: 10_000,
            keeperBounty: 0,
            minScoreTerm: 7 days,
            earlyExitBps: 50,
            earlyExitWindow: 7 days,
            reserveFloor: 25e6
        });
    }

    function _fundLane(uint256 amount) internal {
        _mint(address(this), amount);
        usdg.approve(address(lane), amount);
        lane.fund(amount);
    }

    function _fundSeatVault(uint256 amount) internal {
        _mint(address(this), amount);
        usdg.approve(address(vault), amount);
        vault.fund(amount);
    }

    /// @dev Repay-able default path: warp past the loan's defaultable time and mark it.
    function _markDefault(uint256 loanId) internal {
        Loan memory ln = pool.loans(loanId);
        vm.warp(uint256(ln.defaultableAt) + 1);
        vm.prank(keeper);
        pool.markDefault(loanId);
    }

    /// @dev Put `amount` into the pool reserve (anyone can fund it).
    function _fundReserve(uint256 amount) internal {
        _mint(address(this), amount);
        usdg.approve(address(pool), amount);
        pool.fundReserve(amount);
    }
}
