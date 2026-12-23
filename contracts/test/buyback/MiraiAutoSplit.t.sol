// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {MiraiAutoSplit} from "../../src/buyback/MiraiAutoSplit.sol";
import {HookLaunch} from "../../src/buyback/MiraiFeeSplitter.sol";
import {V4PoolKey} from "../../src/buyback/MiraiSeatFunder.sol";
import {MockERC20} from "../mocks/MockERC20.sol";

contract AsEscrow {
    mapping(address => uint256) public balanceOf;

    function credit(address to) external payable {
        balanceOf[to] += msg.value;
    }

    function claim() external returns (uint256 a) {
        a = balanceOf[msg.sender];
        balanceOf[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok, "pay");
    }
}

/// @dev The hook's launch record and mean-tick oracle, per window.
contract AsHook {
    address public creator;
    bool public reverts;
    mapping(uint32 => int24) public tickOf;
    mapping(uint32 => bool) public readyOf;

    function setCreator(address c) external {
        creator = c;
    }

    function setMean(uint32 w, int24 t, bool r) external {
        tickOf[w] = t;
        readyOf[w] = r;
    }

    function setReverts(bool r) external {
        reverts = r;
    }

    function launches(bytes32) external view returns (HookLaunch memory l) {
        l.registered = true;
        l.creator = creator;
    }

    function consult(bytes32, uint32 w) external view returns (int24, bool, uint32) {
        require(!reverts, "oracle");
        return (tickOf[w], readyOf[w], readyOf[w] ? w : 0);
    }
}

contract AsFactory {
    AsHook public hook;

    constructor(AsHook h) {
        hook = h;
    }

    function transferCreatorFeeRecipient(address, address to) external {
        require(msg.sender == hook.creator(), "not recipient");
        hook.setCreator(to);
    }
}

/// @dev PoolManager raw storage: the public mapping's getter is `extsload(bytes32) returns (bytes32)`.
contract AsPoolManager {
    mapping(bytes32 => bytes32) public extsload;

    function set(bytes32 k, bytes32 v) external {
        extsload[k] = v;
    }
}

contract AsPrice {
    uint256 public s = 2 ** 96 * 1000; // a million tokens per ETH
    uint8 public source = 1;
    bool public reverts;

    function set(uint256 s_, uint8 source_) external {
        s = s_;
        source = source_;
    }

    function setReverts(bool r) external {
        reverts = r;
    }

    function referencePrice() external view returns (uint256, uint8) {
        require(!reverts, "price");
        return (s, source);
    }
}

/// @dev Reads the swap exactly as the live router does, and pays `rateBps` of a million tokens per ETH.
contract AsRouter {
    MockERC20 token;
    uint256 public rateBps = 9_700;
    bool public ignoreMin;
    V4PoolKey public key;
    uint256 public calls;

    constructor(MockERC20 t) {
        token = t;
    }

    function set(uint256 r, bool i) external {
        rateBps = r;
        ignoreMin = i;
    }

    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable {
        require(keccak256(commands) == keccak256(hex"10") && deadline == block.timestamp, "cmd");
        (bytes memory actions, bytes[] memory p) = abi.decode(inputs[0], (bytes, bytes[]));
        require(keccak256(actions) == keccak256(hex"060c0f"), "actions");
        (V4PoolKey memory k, bool zeroForOne, uint128 amountIn, uint128 minOut,,) =
            abi.decode(p[0], (V4PoolKey, bool, uint128, uint128, uint256, bytes));
        require(zeroForOne && amountIn == msg.value && k.currency0 == address(0), "swap");
        key = k;
        calls++;
        uint256 out = msg.value * 1e6 * rateBps / 10_000;
        require(ignoreMin || out >= minOut, "V4TooLittleReceived");
        token.mint(msg.sender, out);
    }
}

contract AsPicky {
    bool public open;

    function setOpen(bool o) external {
        open = o;
    }

    receive() external payable {
        require(open, "no");
    }
}

contract AsGreedy {
    uint256 public n;

    receive() external payable {
        while (true) {
            n++;
        }
    }
}

contract AsReenter {
    MiraiAutoSplit public s;

    function arm(MiraiAutoSplit s_) external {
        s = s_;
    }

    receive() external payable {
        s.split();
    }
}

contract MiraiAutoSplitTest is Test {
    bytes32 constant POOL_ID = keccak256("pool");
    address constant BURN = 0x000000000000000000000000000000000000dEaD;
    int24 constant MEAN_TICK = 138162; // about a million tokens per ETH, as the spot price below

    MockERC20 token;
    AsEscrow escrow;
    AsHook hook;
    AsFactory factory;
    AsPoolManager pm;
    AsPrice px;
    AsRouter router;
    MiraiAutoSplit s;

    address owner = makeAddr("owner");
    address payable staking = payable(makeAddr("staking"));
    address payable stock = payable(makeAddr("stock"));
    address payable gpu = payable(makeAddr("gpu"));
    address payable team = payable(makeAddr("team"));

    receive() external payable {}

    function setUp() public {
        vm.warp(1_798_000_000);
        token = new MockERC20("MIRAI", "MIRAI", 18);
        escrow = new AsEscrow();
        hook = new AsHook();
        factory = new AsFactory(hook);
        pm = new AsPoolManager();
        px = new AsPrice();
        router = new AsRouter(token);
        _pool(2 ** 96 * 1000, 1e23); // depth cap 0.5 ETH
        hook.setMean(86_400, MEAN_TICK, true);
        s = _deploy(staking, stock, gpu, team);
        hook.setCreator(address(s));
    }

    function _cfg(address payable st, address payable sk, address payable g, address payable t)
        internal
        view
        returns (MiraiAutoSplit.Config memory c)
    {
        c = MiraiAutoSplit.Config({
            token: address(token),
            factory: address(factory),
            escrow: address(escrow),
            hook: address(hook),
            poolId: POOL_ID,
            poolManager: address(pm),
            router: address(router),
            poolFee: 0,
            tickSpacing: 200,
            priceRef: address(px),
            staking: st,
            stock: sk,
            gpu: g,
            team: t,
            maxBuyEth: 0.05 ether,
            buyGap: 1 hours,
            longWindow: 86_400,
            buyFeeBps: 300,
            maxSlippageBps: 200,
            maxImpactBps: 100,
            maxAboveShortBps: 300,
            maxAboveLongBps: 500
        });
    }

    function _deploy(address payable st, address payable sk, address payable g, address payable t)
        internal
        returns (MiraiAutoSplit)
    {
        return new MiraiAutoSplit(_cfg(st, sk, g, t), owner);
    }

    function _pool(uint256 sqrtP, uint256 liq) internal {
        bytes32 slot = keccak256(abi.encode(POOL_ID, uint256(6)));
        pm.set(slot, bytes32(sqrtP));
        pm.set(bytes32(uint256(slot) + 3), bytes32(liq));
    }

    function _fees(uint256 a) internal {
        vm.deal(address(this), address(this).balance + a);
        (bool ok,) = address(s).call{value: a}("");
        assertTrue(ok);
    }

    // ---------------------------------------------------------------- set-up

    function test_constructor_rejects_zero_and_bad_params() public {
        MiraiAutoSplit.Config memory c = _cfg(staking, stock, gpu, team);
        c.gpu = payable(address(0));
        vm.expectRevert(MiraiAutoSplit.ZeroAddress.selector);
        new MiraiAutoSplit(c, owner);
        c = _cfg(staking, stock, gpu, team);
        c.maxBuyEth = 0;
        vm.expectRevert(MiraiAutoSplit.BadParams.selector);
        new MiraiAutoSplit(c, owner);
        c = _cfg(staking, stock, gpu, team);
        c.maxImpactBps = 0;
        vm.expectRevert(MiraiAutoSplit.BadParams.selector);
        new MiraiAutoSplit(c, owner);
        c = _cfg(staking, stock, gpu, team);
        c.longWindow = 1 hours;
        vm.expectRevert(MiraiAutoSplit.BadParams.selector);
        new MiraiAutoSplit(c, owner);
        c = _cfg(staking, stock, gpu, team);
        c.maxAboveLongBps = 0;
        vm.expectRevert(MiraiAutoSplit.BadParams.selector);
        new MiraiAutoSplit(c, owner);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new MiraiAutoSplit(_cfg(staking, stock, gpu, team), address(0));
    }

    function test_shares_add_up() public view {
        assertEq(s.STAKING_BPS() + s.STOCK_BPS() + s.BURN_BPS() + s.GPU_BPS() + s.TEAM_BPS(), s.BPS());
        assertEq(s.EXIT_DELAY(), 30 days);
        assertTrue(s.isRecipient());
    }

    // ---------------------------------------------------------------- the split

    function test_split_exact_shares_and_burn_in_the_same_call() public {
        _fees(1 ether);
        (uint256 amount, uint256 burned) = s.split();
        assertEq(amount, 1 ether);
        assertEq(staking.balance, 0.2 ether);
        assertEq(stock.balance, 0.1 ether);
        assertEq(gpu.balance, 0.1 ether);
        assertEq(team.balance, 0.5 ether);
        // the buy part is 0.1 ETH; one call spends at most 0.05
        assertEq(burned, 0.05 ether * 1e6 * 9_700 / 10_000);
        assertEq(token.balanceOf(BURN), burned);
        assertEq(token.balanceOf(address(s)), 0);
        assertEq(s.heldForBurn(), 0.05 ether);
        assertEq(address(s).balance, 0.05 ether);
        assertEq(s.totalBurnEth(), 0.05 ether);
        assertEq(s.totalBurned(), burned);
        assertEq(s.totalSplit(), 1 ether);
        assertEq(s.lastBuyAt(), block.timestamp);
        (address c0, address c1, uint24 fee, int24 ts, address hooks) = router.key();
        assertEq(c0, address(0));
        assertEq(c1, address(token));
        assertEq(fee, 0);
        assertEq(ts, 200);
        assertEq(hooks, address(hook));
    }

    function testFuzz_split_parts_sum_to_amount(uint96 a) public {
        vm.assume(a > 0);
        // a price that holds the buy, so only the split is measured
        px.set(2 ** 96 * 1100, 1);
        _fees(a);
        s.split();
        uint256 sent = staking.balance + stock.balance + gpu.balance + team.balance;
        assertEq(sent + s.heldForBurn(), a);
        assertEq(staking.balance, uint256(a) * 2_000 / 10_000);
        assertEq(stock.balance, uint256(a) * 1_000 / 10_000);
        assertEq(gpu.balance, uint256(a) * 1_000 / 10_000);
        assertEq(s.heldForBurn(), uint256(a) * 1_000 / 10_000);
        assertGe(team.balance, uint256(a) * 5_000 / 10_000);
        assertEq(s.unsplit(), 0);
    }

    function test_claimAndSplit_claims_the_escrow() public {
        escrow.credit{value: 2 ether}(address(s));
        assertEq(s.claimable(), 2 ether);
        (uint256 claimed, uint256 amount,) = s.claimAndSplit();
        assertEq(claimed, 2 ether);
        assertEq(amount, 2 ether);
        assertEq(team.balance, 1 ether);
        assertEq(s.claimable(), 0);
        // nothing to claim: still splits what is here
        _fees(1 ether);
        (claimed, amount,) = s.claimAndSplit();
        assertEq(claimed, 0);
        assertEq(amount, 1 ether);
    }

    // ---------------------------------------------------------------- the buy: size and drip

    function test_backlog_drips_one_capped_buy_per_gap() public {
        _fees(20 ether); // 2 ETH for the buy
        s.split();
        assertEq(s.heldForBurn(), 1.95 ether);
        // more calls in the same block buy nothing
        assertEq(s.burn(), 0);
        s.split();
        assertEq(router.calls(), 1);
        (,, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.Wait));
        vm.warp(block.timestamp + 1 hours - 1);
        assertEq(s.burn(), 0);
        uint256 n = 1;
        while (s.heldForBurn() != 0) {
            vm.warp(block.timestamp + 1 hours);
            assertGt(s.burn(), 0);
            n++;
        }
        assertEq(n, 40);
        assertEq(router.calls(), 40);
        assertEq(s.totalBurnEth(), 2 ether);
        assertEq(address(s).balance, 0);
    }

    function test_thin_pool_gets_a_smaller_buy() public {
        _pool(2 ** 96 * 1000, 2e21); // 1% of the price moves with 0.01 ETH
        assertEq(s.depthCap(), 0.01 ether);
        _fees(1 ether);
        s.split();
        assertEq(s.totalBurnEth(), 0.01 ether);
        assertEq(s.heldForBurn(), 0.09 ether);
        _pool(2 ** 96 * 1000, 0);
        vm.warp(block.timestamp + 1 hours);
        (,, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.NoPool));
        assertEq(s.burn(), 0);
    }

    function test_nextBuy_shows_size_and_floor() public {
        _fees(1 ether);
        px.set(2 ** 96 * 1100, 1); // hold the first buy
        s.split();
        px.set(2 ** 96 * 1000, 1);
        (uint256 e, uint256 m, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), 0);
        assertEq(e, 0.05 ether);
        // a million tokens per ETH, less the pool's 3% and 2% slippage
        assertEq(m, 0.05 ether * 1e6 * 9_700 / 10_000 * 9_800 / 10_000);
    }

    // ---------------------------------------------------------------- the buy: holds

    function test_pump_against_the_30_minute_mean_holds_the_buy_and_the_rest_goes_out() public {
        // the mean gives 4% more tokens per ETH than the live price: the token is pumped about 4%
        px.set(2 ** 96 * 1020, 1);
        _fees(1 ether);
        vm.expectEmit(address(s));
        emit MiraiAutoSplit.BurnHeld(MiraiAutoSplit.Hold.AboveShort, 0.1 ether);
        s.split();
        assertEq(s.heldForBurn(), 0.1 ether);
        assertEq(token.balanceOf(BURN), 0);
        assertEq(team.balance, 0.5 ether);
        assertEq(gpu.balance, 0.1 ether);
        assertEq(stock.balance, 0.1 ether);
        assertEq(staking.balance, 0.2 ether);
        // within 3% it buys
        px.set(2 ** 96 * 1014, 1);
        assertGt(s.burn(), 0);
    }

    function test_pump_held_for_30_minutes_is_caught_by_the_day_mean() public {
        // the 30-minute mean has caught up with the pump; the day mean is 11% lower
        hook.setMean(86_400, MEAN_TICK + 1_100, true);
        _fees(1 ether);
        s.split();
        (,, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.AboveLong));
        assertEq(s.heldForBurn(), 0.1 ether);
        hook.setMean(86_400, MEAN_TICK + 400, true); // about 4%: within the band
        assertGt(s.burn(), 0);
    }

    function test_day_mean_falls_back_to_shorter_windows_then_holds() public {
        hook.setMean(86_400, 0, false);
        hook.setMean(43_200, MEAN_TICK, true);
        (uint256 sp, uint32 w) = s.dayPrice();
        assertEq(w, 43_200);
        assertGt(sp, 0);
        hook.setMean(43_200, 0, false);
        hook.setMean(21_600, MEAN_TICK + 1_100, true);
        (, w) = s.dayPrice();
        assertEq(w, 21_600);
        _fees(1 ether);
        s.split();
        (,, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.AboveLong));
        hook.setMean(21_600, 0, false);
        (,, r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.NoDayPrice));
        assertEq(s.burn(), 0);
        assertEq(s.heldForBurn(), 0.1 ether);
    }

    function test_no_reference_or_a_reverting_oracle_holds_the_buy_never_the_split() public {
        px.set(0, 0);
        _fees(1 ether);
        s.split();
        assertEq(s.heldForBurn(), 0.1 ether);
        assertEq(team.balance, 0.5 ether);
        px.set(2 ** 96 * 1000, 1);
        // an oracle that reverts reads as no day mean
        hook.setReverts(true);
        (,, MiraiAutoSplit.Hold r) = s.nextBuy();
        assertEq(uint8(r), uint8(MiraiAutoSplit.Hold.NoDayPrice));
        // a reference that reverts makes the plan revert, which the split catches
        px.setReverts(true);
        vm.expectRevert(bytes("price"));
        s.nextBuy();
        _fees(1 ether);
        vm.expectEmit(address(s));
        emit MiraiAutoSplit.BurnHeld(MiraiAutoSplit.Hold.NoPrice, 0.2 ether);
        s.split();
        assertEq(team.balance, 1 ether);
        hook.setReverts(false);
        px.setReverts(false);
        assertGt(s.burn(), 0);
    }

    function test_router_refusing_the_floor_holds_the_buy() public {
        router.set(9_000, false); // pays 10% under the live price: the router's own floor reverts
        _fees(1 ether);
        vm.expectEmit(address(s));
        emit MiraiAutoSplit.BurnHeld(MiraiAutoSplit.Hold.SwapFailed, 0.1 ether);
        s.split();
        assertEq(s.heldForBurn(), 0.1 ether);
        assertEq(address(s).balance, 0.1 ether);
        assertEq(s.lastBuyAt(), 0);
        assertEq(team.balance, 0.5 ether);
        // a router that ignores the floor is caught by the contract's own check
        router.set(9_000, true);
        assertEq(s.burn(), 0);
        assertEq(token.balanceOf(BURN), 0);
        assertEq(token.balanceOf(address(s)), 0);
        router.set(9_700, false);
        assertGt(s.burn(), 0);
    }

    function test_too_little_gas_holds_the_buy() public {
        px.set(2 ** 96 * 1100, 1);
        _fees(1 ether);
        s.split();
        px.set(2 ** 96 * 1000, 1);
        vm.expectEmit(address(s));
        emit MiraiAutoSplit.BurnHeld(MiraiAutoSplit.Hold.LowGas, 0.1 ether);
        assertEq(s.burn{gas: 400_000}(), 0);
        assertEq(s.heldForBurn(), 0.1 ether);
        assertGt(s.burn(), 0);
    }

    function test_swapForBurn_only_by_itself() public {
        vm.deal(address(this), 1 ether);
        vm.expectRevert(MiraiAutoSplit.OnlySelf.selector);
        s.swapForBurn(0.01 ether, 1);
    }

    // ---------------------------------------------------------------- recipients

    function test_refusing_recipient_waits_in_owed_and_never_blocks_the_others() public {
        AsPicky p = new AsPicky();
        s = _deploy(staking, stock, payable(address(p)), team);
        _fees(1 ether);
        vm.expectEmit(address(s));
        emit MiraiAutoSplit.PushHeld(address(p), 0.1 ether);
        s.split();
        assertEq(s.owed(address(p)), 0.1 ether);
        assertEq(s.totalOwed(), 0.1 ether);
        assertEq(team.balance, 0.5 ether);
        assertEq(stock.balance, 0.1 ether);
        assertEq(staking.balance, 0.2 ether);
        // the owed part is not split again
        s.split();
        assertEq(team.balance, 0.5 ether);
        assertEq(s.unsplit(), 0);
        vm.expectRevert(abi.encodeWithSelector(MiraiAutoSplit.SendFailed.selector, address(p)));
        s.retry(payable(address(p)));
        p.setOpen(true);
        vm.prank(makeAddr("anyone"));
        assertEq(s.retry(payable(address(p))), 0.1 ether);
        assertEq(address(p).balance, 0.1 ether);
        assertEq(s.owed(address(p)), 0);
        assertEq(s.totalOwed(), 0);
        vm.expectRevert(MiraiAutoSplit.NothingOwed.selector);
        s.retry(payable(address(p)));
    }

    function test_gas_hungry_or_reentrant_recipient_waits_in_owed() public {
        AsGreedy g = new AsGreedy();
        AsReenter re = new AsReenter();
        s = _deploy(staking, payable(address(re)), payable(address(g)), team);
        re.arm(s);
        _fees(1 ether);
        s.split();
        assertEq(s.owed(address(g)), 0.1 ether);
        assertEq(s.owed(address(re)), 0.1 ether);
        assertEq(team.balance, 0.5 ether);
        assertEq(staking.balance, 0.2 ether);
    }

    // ---------------------------------------------------------------- tokens

    function test_sweep_burns_the_token_and_sends_others_to_the_team() public {
        token.mint(address(s), 5e18);
        MockERC20 other = new MockERC20("X", "X", 6);
        other.mint(address(s), 7e6);
        s.sweepToken(address(token));
        s.sweepToken(address(other));
        assertEq(token.balanceOf(BURN), 5e18);
        assertEq(other.balanceOf(team), 7e6);
    }

    // ---------------------------------------------------------------- the way out

    function test_exit_only_owner_and_only_after_30_days() public {
        address next = makeAddr("next");
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        s.announceExit(next);
        vm.startPrank(owner);
        vm.expectRevert(MiraiAutoSplit.NoExit.selector);
        s.executeExit();
        vm.expectRevert(MiraiAutoSplit.ZeroAddress.selector);
        s.announceExit(address(0));
        s.announceExit(next);
        assertEq(s.exitTo(), next);
        assertEq(s.exitReadyAt(), block.timestamp + 30 days);
        vm.warp(block.timestamp + 30 days - 1);
        vm.expectRevert(MiraiAutoSplit.ExitNotReady.selector);
        s.executeExit();
        s.cancelExit();
        assertEq(s.exitTo(), address(0));
        vm.expectRevert(MiraiAutoSplit.NoExit.selector);
        s.cancelExit();
        s.announceExit(next);
        vm.warp(block.timestamp + 30 days);
        s.executeExit();
        vm.stopPrank();
        assertEq(hook.creator(), next);
        assertFalse(s.isRecipient());
        // what is here still goes out by the same rules
        _fees(1 ether);
        s.split();
        assertEq(team.balance, 0.5 ether);
    }
}
