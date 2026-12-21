// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The Ethos lane on Robinhood Chain: a first line with nothing to lock for an owner with a good enough Ethos score.
// Everything is set while the deployer still owns it, then it is handed to MiraiGuard (the 48-hour timelock) in the
// same run. It deploys empty: the lane can lend only what somebody puts in with fund(), and that is also the most it
// can ever lose. Nothing about the live vaults or the pool changes.
//
// Dry run:   ATTESTER=<address> forge script script/DeployEthosLane.s.sol --evm-version cancun --rpc-url <rpc> --sender <deployer>
// Broadcast: add --broadcast --slow --private-key <deployer key>

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {EthosLane} from "../src/v2/gov/EthosLane.sol";
import {MiraiGuard} from "../src/gov/MiraiGuard.sol";
import {IMiraiPool} from "../src/interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../src/interfaces/IIdentityRegistry.sol";

interface IPayout {
    function payout() external view returns (address);
}

library LaneMainnet {
    address internal constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    address internal constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;
    address payable internal constant GUARD = payable(0x3bB1F8369e30378a9fE860115fecDC5f1DB2dDDA);
    /// @dev The live seat vault: the lane's money can only ever go back to the same wallet.
    address internal constant SEAT_VAULT2 = 0xec73B5A132f5A17d9cB393777a52ab910299ae5c;

    /// @dev Small on purpose. Nothing is locked behind these lines, so every limit is what one bad day may cost.
    function params() internal pure returns (EthosLane.LaneParams memory) {
        return EthosLane.LaneParams({
            lineAmount: 10e6, // 10 USDG a line
            maxOutstanding: 100e6, // never more than 100 USDG lined up at once, however much is funded
            breakerLoss: 20e6, // two lines lost within 30 days stop new ones until the timelock clears it
            attestationTtl: 15 minutes,
            epochLength: 1 days,
            maxLoanTerm: 14 days,
            idlePeriod: 14 days, // an unused line goes back to the next person after two weeks
            breakerWindow: 30 days,
            minScore: 1400,
            maxLinesPerEpoch: 2
        });
    }
}

contract DeployEthosLane is Script {
    using stdJson for string;

    function run() external returns (EthosLane lane) {
        require(block.chainid == 4663, "not Robinhood Chain");
        address attester = vm.envAddress("ATTESTER");
        address payout = IPayout(LaneMainnet.SEAT_VAULT2).payout();
        address guardian = MiraiGuard(LaneMainnet.GUARD).guardian();
        require(payout != address(0) && guardian != address(0) && attester != address(0), "live config");

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        lane = deploy(me, attester, guardian, payout);
        vm.stopBroadcast();

        check(lane, attester, guardian, payout);
        console2.log("EthosLane ", address(lane), lane.sponsorId());
        string memory j = "lane";
        j.serialize("ethosLane", address(lane));
        j.serialize("sponsorId", lane.sponsorId());
        j.serialize("attester", attester);
        j.serialize("block", block.number);
        vm.writeJson(
            j.serialize("owner", address(LaneMainnet.GUARD)),
            vm.envOr("LANE_OUT", string("deployments/ethoslane-4663.json"))
        );
    }

    function deploy(address me, address attester, address guardian, address payout) public returns (EthosLane lane) {
        lane = new EthosLane(
            IMiraiPool(LaneMainnet.POOL),
            IERC20(LaneMainnet.USDG),
            IIdentityRegistry(LaneMainnet.REGISTRY),
            attester,
            me,
            guardian
        );
        lane.registerIdentity();
        lane.setLaneParams(LaneMainnet.params());
        lane.setPayout(payout);
        lane.transferOwnership(LaneMainnet.GUARD);
        MiraiGuard(LaneMainnet.GUARD).accept(address(lane));
    }

    function check(EthosLane lane, address attester, address guardian, address payout) public view {
        IMiraiPool pool = IMiraiPool(LaneMainnet.POOL);
        uint256 id = lane.sponsorId();
        require(lane.owner() == LaneMainnet.GUARD && lane.payout() == payout, "handover");
        require(lane.attester() == attester && lane.guardian() == guardian, "keys");
        require(lane.feeRecipient() == address(0), "fees restake");
        require(
            keccak256(abi.encode(lane.laneParams())) == keccak256(abi.encode(LaneMainnet.params())), "limits"
        );
        require(pool.sponsorInfo(id).hook == address(lane), "hook");
        require(pool.sponsorInfo(id).maxTerm == LaneMainnet.params().maxLoanTerm, "term");
        require(!lane.isOpen(), "must start empty");
    }
}
