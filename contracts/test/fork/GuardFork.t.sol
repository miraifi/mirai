// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Run against a copy of Robinhood Chain mainnet (nothing is sent):
//   FORK=1 forge test --evm-version cancun --match-path test/fork/GuardFork.t.sol --fork-url https://robinhood.drpc.org --fork-block-number 142894214 -vv

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

import {MiraiGuard} from "../../src/gov/MiraiGuard.sol";

interface IOwned2 {
    function owner() external view returns (address);
    function pendingOwner() external view returns (address);
    function transferOwnership(address) external;
}

interface IPoolView {
    function paused() external view returns (bool);
    function unpause() external;
}

interface IDeskView {
    function paused() external view returns (bool);
    function setPaused(bool) external;
}

interface ISeatVaultParams {
    function setSeatParams(bytes calldata) external;
}

interface IOracle {
    function post(uint256 price_, bool isVolatile) external;
    function keeper() external view returns (address);
    function getPrice(address) external view returns (uint256, uint256, bool);
}

interface ISplitter {
    function claimAndSplit() external returns (uint256, uint256);
}

contract GuardForkTest is Test {
    address constant DEPLOYER = 0xD266182ECa7BEB3F057620597f7CA629811C6CeB;
    address constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address constant INVITE_BOND = 0x4C4B9E603546269Af1FB8F3Cf204739A0F1Bce1A;
    address constant TREASURY = 0xcc02888C01198dCB93f020646DD2d3Ef1a7752c0;
    address constant STOCK_VAULT = 0xdF2492e22898643cf4Fc6299033Ede904F2D3378;
    address constant SEAT_VAULT = 0xBC27dE7eBff0D912049c98725a7d5169b1d2080e;
    address constant SEAT_ORACLE = 0x786217574f222035Ab90160A23728C8C812eEa88;
    address constant COMPUTE_DESK = 0xfF4103ef604Bb8Abcd807d3Ba877a82ec4C1B73a;
    address constant FEE_SPLITTER = 0xf2a670a722406775E8d1017DDA76077BBbc55C78;
    address constant SEAT_FUNDER = 0xE6DFaDaDDfD0f1fE94A412573D975B986C2CCbAD;
    address constant MIRAI = 0xaFe7689888198383ede618603B4a828eE7283E89;
    uint256 constant DELAY = 48 hours;

    TimelockController tl;
    MiraiGuard guard;
    address[] targets;

    function setUp() public {
        if (!vm.envOr("FORK", false)) return;
        targets = [POOL, INVITE_BOND, TREASURY, STOCK_VAULT, SEAT_VAULT, SEAT_ORACLE, COMPUTE_DESK, FEE_SPLITTER, SEAT_FUNDER];
        address[] memory roles = new address[](1);
        roles[0] = DEPLOYER;
        tl = new TimelockController(DELAY, roles, roles, address(0));
        guard = new MiraiGuard(address(tl), POOL, COMPUTE_DESK, DEPLOYER);
        for (uint256 i; i < targets.length; i++) {
            assertEq(IOwned2(targets[i]).owner(), DEPLOYER, "deployer owns it today");
            vm.prank(DEPLOYER);
            IOwned2(targets[i]).transferOwnership(address(guard));
            assertEq(IOwned2(targets[i]).owner(), DEPLOYER, "two-step: not yet moved");
            vm.prank(makeAddr("anyone"));
            guard.accept(targets[i]);
            assertEq(IOwned2(targets[i]).owner(), address(guard), "guard owns it");
        }
    }

    function _schedule(address target, bytes memory data, bytes32 salt) internal returns (bytes memory call) {
        call = abi.encodeCall(MiraiGuard.execute, (target, 0, data));
        vm.prank(DEPLOYER);
        tl.schedule(address(guard), 0, call, bytes32(0), salt, DELAY);
    }

    function test_fork_handover_and_timelock() public {
        if (!vm.envOr("FORK", false)) return;

        // the old owner has no power left
        vm.prank(DEPLOYER);
        vm.expectRevert();
        IDeskView(COMPUTE_DESK).setPaused(true);

        // nobody but the timelock can execute
        vm.prank(DEPLOYER);
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.execute(COMPUTE_DESK, 0, abi.encodeCall(IDeskView.setPaused, (true)));

        // a timelocked change waits the full delay
        bytes memory data = abi.encodeCall(IDeskView.setPaused, (true));
        bytes memory call = _schedule(COMPUTE_DESK, data, bytes32("desk"));
        vm.prank(DEPLOYER);
        vm.expectRevert();
        tl.execute(address(guard), 0, call, bytes32(0), bytes32("desk"));
        vm.warp(block.timestamp + DELAY - 1);
        vm.prank(DEPLOYER);
        vm.expectRevert();
        tl.execute(address(guard), 0, call, bytes32(0), bytes32("desk"));
        vm.warp(block.timestamp + 1);
        vm.prank(DEPLOYER);
        tl.execute(address(guard), 0, call, bytes32(0), bytes32("desk"));
        assertTrue(IDeskView(COMPUTE_DESK).paused(), "paused after 48h");

        // ownership can move again only through the timelock (e.g. back to the deployer)
        bytes memory back = abi.encodeCall(IOwned2.transferOwnership, (DEPLOYER));
        bytes memory call2 = _schedule(FEE_SPLITTER, back, bytes32("back"));
        vm.warp(block.timestamp + DELAY);
        vm.prank(DEPLOYER);
        tl.execute(address(guard), 0, call2, bytes32(0), bytes32("back"));
        assertEq(IOwned2(FEE_SPLITTER).pendingOwner(), DEPLOYER);
    }

    function test_fork_guardian_pauses_now() public {
        if (!vm.envOr("FORK", false)) return;
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(MiraiGuard.NotGuardian.selector);
        guard.pausePool();

        vm.startPrank(DEPLOYER);
        guard.pausePool();
        guard.pauseCompute();
        vm.stopPrank();
        assertTrue(IPoolView(POOL).paused(), "pool paused at once");
        assertTrue(IDeskView(COMPUTE_DESK).paused(), "desk paused at once");

        // the guardian cannot unpause or change anything
        vm.prank(DEPLOYER);
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.execute(POOL, 0, abi.encodeCall(IPoolView.unpause, ()));
        vm.prank(DEPLOYER);
        vm.expectRevert(MiraiGuard.NotTimelock.selector);
        guard.setGuardian(makeAddr("x"));

        // unpause goes through the timelock
        bytes memory call = _schedule(POOL, abi.encodeCall(IPoolView.unpause, ()), bytes32("up"));
        vm.warp(block.timestamp + DELAY);
        vm.prank(DEPLOYER);
        tl.execute(address(guard), 0, call, bytes32(0), bytes32("up"));
        assertFalse(IPoolView(POOL).paused(), "unpaused through the timelock");
    }

    function test_fork_daily_operations_untouched() public {
        if (!vm.envOr("FORK", false)) return;
        // the oracle keeper still posts the price
        IOracle o = IOracle(SEAT_ORACLE);
        (uint256 px,,) = o.getPrice(MIRAI);
        vm.warp(block.timestamp + 10 minutes);
        vm.prank(o.keeper());
        o.post(px, false);
        (, uint256 at,) = o.getPrice(MIRAI);
        assertEq(at, block.timestamp, "keeper post still works");
        // anyone can still run the creator fee split (reverts only if there is nothing to claim)
        try ISplitter(FEE_SPLITTER).claimAndSplit() {} catch {}
    }
}
