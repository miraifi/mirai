// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";

import {MiraiFeeSplitter, HookLaunch} from "../../src/buyback/MiraiFeeSplitter.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

contract SplitMockHook {
    address public creator;
    uint256 public fees;
    uint256 public tax;
    uint256 public earmark;

    function set(address c, uint256 f, uint256 t, uint256 e) external {
        creator = c;
        fees = f;
        tax = t;
        earmark = e;
    }

    function launches(bytes32) external view returns (HookLaunch memory l) {
        l.registered = true;
        l.creator = creator;
        l.protocolFeeShareBps = 3000;
        l.creatorTaxBps = 200;
    }

    function pendingFees(bytes32, address) external view returns (uint256) {
        return fees;
    }

    function pendingCreatorTax(bytes32, address) external view returns (uint256) {
        return tax;
    }

    function pendingBuyback(bytes32, address) external view returns (uint256) {
        return earmark;
    }
}

contract SplitMockEscrow {
    mapping(address => uint256) public balanceOf;

    function credit(address to) external payable {
        balanceOf[to] += msg.value;
    }

    function claim() external returns (uint256 amount) {
        amount = balanceOf[msg.sender];
        balanceOf[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send");
    }
}

contract SplitMockFactory {
    SplitMockHook public hook;

    constructor(SplitMockHook h) {
        hook = h;
    }

    function transferCreatorFeeRecipient(address, address to) external {
        require(msg.sender == hook.creator(), "not recipient");
        hook.set(to, hook.fees(), hook.tax(), hook.earmark());
    }
}

contract SplitMockRef {
    uint256 public sp;
    uint8 public source;

    function set(uint256 s_, uint8 src) external {
        sp = s_;
        source = src;
    }

    function referencePrice() external view returns (uint256, uint8) {
        return (sp, source);
    }
}

contract RejectEth {
    receive() external payable {
        revert("no");
    }
}

contract MiraiFeeSplitterTest is Test {
    MockERC20 token;
    SplitMockHook hook;
    SplitMockEscrow escrow;
    SplitMockFactory factory;
    SplitMockRef feed;
    MiraiFeeSplitter sp;
    address payable buyback = payable(address(0xB0B));
    address payable team = payable(address(0x7EA));
    address owner = address(0x0A);

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new MockERC20("T", "T", 18);
        token.mint(address(1), 1_000_000_000 ether);
        hook = new SplitMockHook();
        escrow = new SplitMockEscrow();
        factory = new SplitMockFactory(hook);
        feed = new SplitMockRef();
        sp = new MiraiFeeSplitter(_cfg(1000, 2000), owner);
        hook.set(team, 0, 0, 0);
    }

    function _cfg(uint256 base, uint256 boosted) internal view returns (MiraiFeeSplitter.Config memory) {
        return MiraiFeeSplitter.Config({
            token: address(token),
            factory: address(factory),
            escrow: address(escrow),
            hook: address(hook),
            poolId: bytes32(uint256(1)),
            staking: buyback,
            team: team,
            priceRef: address(feed),
            milestoneEth: 20.58 ether,
            baseBps: base,
            boostedBps: boosted
        });
    }

    function _activateWith(uint256 fees, uint256 tax, uint256 earmark) internal {
        hook.set(team, fees, tax, earmark);
        vm.prank(team);
        factory.transferCreatorFeeRecipient(address(token), address(sp));
        sp.activate();
    }

    function test_constructorRejectsBadShares() public {
        vm.expectRevert(MiraiFeeSplitter.BadParams.selector);
        new MiraiFeeSplitter(_cfg(2000, 1000), owner);
        vm.expectRevert(MiraiFeeSplitter.BadParams.selector);
        new MiraiFeeSplitter(_cfg(1000, 10_001), owner);
    }

    function test_hookCreatorPendingMatchesSweepMath() public {
        // fee 1 ETH: protocol 30%, earmark 0.1 → creator 0.6 + tax 0.5
        hook.set(team, 1 ether, 0.5 ether, 0.1 ether);
        assertEq(sp.hookCreatorPending(), 0.6 ether + 0.5 ether);
        // an earmark above the creator bucket is capped at the bucket
        hook.set(team, 1 ether, 0, 5 ether);
        assertEq(sp.hookCreatorPending(), 0);
    }

    function test_earlierFeesPaidAcrossSeveralSplits() public {
        _activateWith(1 ether, 0, 0); // 0.7 ETH earned before activation
        assertEq(sp.owedToTeam(), 0.7 ether);
        // first claim only 0.5: all to the team, nothing to the buyback
        vm.deal(address(sp), 0.5 ether);
        sp.split();
        assertEq(team.balance, 0.5 ether);
        assertEq(buyback.balance, 0);
        assertEq(sp.owedToTeam(), 0.2 ether);
        // next 1.2: 0.2 still owed, then 10% of 1.0
        vm.deal(address(sp), 1.2 ether);
        sp.split();
        assertEq(buyback.balance, 0.1 ether);
        assertEq(team.balance, 0.5 ether + 0.2 ether + 0.9 ether);
        assertEq(sp.owedToTeam(), 0);
        assertEq(sp.totalEarlierPaid(), 0.7 ether);
        assertEq(sp.totalToStaking(), 0.1 ether);
    }

    function test_activationCountsEscrowCreditedBeforeIt() public {
        hook.set(team, 0, 0, 0);
        vm.prank(team);
        factory.transferCreatorFeeRecipient(address(token), address(sp));
        escrow.credit{value: 0.3 ether}(address(sp)); // swept between the role move and activation
        sp.activate();
        assertEq(sp.preActivationFees(), 0.3 ether);
        sp.claimAndSplit();
        assertEq(team.balance, 0.3 ether);
        assertEq(buyback.balance, 0);
    }

    // the sqrt price (token per ETH, Q64.96) at which the market cap is exactly 20.58 ETH
    function _spAtMilestone() internal view returns (uint256) {
        return Math.sqrt((token.totalSupply() << 64) / 20.58 ether) << 64;
    }

    function test_marketCapEthMath() public {
        feed.set(_spAtMilestone(), 1);
        (uint256 cap, bool ok) = sp.marketCapEth();
        assertTrue(ok);
        assertApproxEqRel(cap, 20.58 ether, 1e12); // within 0.0001%
        feed.set(_spAtMilestone() * 2, 1); // twice the tokens per ETH: a quarter of the cap
        (cap,) = sp.marketCapEth();
        assertApproxEqRel(cap, 20.58 ether / 4, 1e12);
    }

    function test_milestoneNeedsPriceAndLatches() public {
        _activateWith(0, 0, 0);
        uint256 at = _spAtMilestone();
        feed.set((at * 99) / 100, 0); // above the cap but no reference price
        assertFalse(sp.checkMilestone());
        feed.set((at * 101) / 100, 1); // reference price, cap just below 20.58 ETH
        assertFalse(sp.checkMilestone());
        feed.set((at * 99) / 100, 2); // cap above, from the quiet-window price
        assertTrue(sp.checkMilestone());
        feed.set(at * 10, 1); // price falls a lot: share stays boosted
        vm.deal(address(sp), 1 ether);
        sp.split();
        assertEq(buyback.balance, 0.2 ether);
        assertEq(sp.shareBps(), 2000);
    }

    function test_exitTimelockAndCancel() public {
        _activateWith(0, 0, 0);
        vm.expectRevert();
        sp.announceExit(team);
        vm.startPrank(owner);
        vm.expectRevert(MiraiFeeSplitter.NoExit.selector);
        sp.executeExit();
        sp.announceExit(team);
        vm.warp(block.timestamp + 30 days - 1);
        vm.expectRevert(MiraiFeeSplitter.ExitNotReady.selector);
        sp.executeExit();
        sp.cancelExit();
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(MiraiFeeSplitter.NoExit.selector);
        sp.executeExit();
        sp.announceExit(team);
        vm.warp(block.timestamp + 30 days);
        sp.executeExit();
        vm.stopPrank();
        assertEq(hook.creator(), team);
    }

    function test_sweepTokenGoesToTeam() public {
        token.mint(address(sp), 5 ether);
        sp.sweepToken(address(token));
        assertEq(token.balanceOf(team), 5 ether);
    }

    function test_splitRevertsWhenTeamRejects() public {
        RejectEth bad = new RejectEth();
        MiraiFeeSplitter.Config memory c = _cfg(1000, 2000);
        c.team = address(bad);
        MiraiFeeSplitter s2 = new MiraiFeeSplitter(c, owner);
        hook.set(address(s2), 0, 0, 0);
        s2.activate();
        vm.deal(address(s2), 1 ether);
        vm.expectRevert(MiraiFeeSplitter.SendFailed.selector);
        s2.split();
    }

    function testFuzz_splitConservesEth(uint96 owed, uint96 amount, bool boost) public {
        hook.set(team, (uint256(owed) * 10_000) / 7000, 0, 0);
        vm.prank(team);
        factory.transferCreatorFeeRecipient(address(token), address(sp));
        sp.activate();
        if (boost) {
            feed.set(1 << 80, 1); // very few tokens per ETH: a huge market cap
            sp.checkMilestone();
        }
        uint256 o = sp.owedToTeam();
        vm.deal(address(sp), amount);
        sp.split();
        assertEq(team.balance + buyback.balance, amount);
        uint256 early = o < amount ? o : amount;
        assertEq(buyback.balance, ((uint256(amount) - early) * (boost ? 2000 : 1000)) / 10_000);
    }
}
