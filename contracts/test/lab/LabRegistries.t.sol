// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LabBase} from "./LabBase.sol";
import {LabIdentityRegistry} from "../../src/lab/LabIdentityRegistry.sol";
import {LabReputationRegistry} from "../../src/lab/LabReputationRegistry.sol";
import {LabUSD} from "../../src/lab/LabUSD.sol";

/// The lab's own ERC-8004 style registries and test dollar.
contract LabRegistriesTest is LabBase {
    function test_registerSetsWalletAndEmitsMetadata() public {
        vm.expectEmit(true, true, false, true, address(idr));
        emit LabIdentityRegistry.MetadataSet(1, "agentWallet", "agentWallet", abi.encodePacked(owner));
        uint256 id = _agent(owner);
        assertEq(id, 1);
        assertEq(idr.getAgentWallet(id), owner);
        assertEq(idr.ownerOf(id), owner);
    }

    function test_walletClearedOnTransferAndNonceCounts() public {
        uint256 id = _agent(owner);
        vm.prank(owner);
        idr.transferFrom(owner, stranger, id);
        assertEq(idr.getAgentWallet(id), address(0));
        assertEq(idr.nonce(id), 1);
    }

    function test_setWalletNeedsWalletSignature() public {
        uint256 id = _agent(owner);
        uint256 wpk = 0xC0FFEE;
        address w = vm.addr(wpk);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 typehash = keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ERC8004IdentityRegistry"),
                keccak256("1"),
                block.chainid,
                address(idr)
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(typehash, id, w, owner, deadline))));
        vm.prank(owner);
        vm.expectRevert(LabIdentityRegistry.LabBadWalletSignature.selector);
        idr.setAgentWallet(id, w, deadline, _sign(0xBAD, digest));
        vm.prank(owner);
        idr.setAgentWallet(id, w, deadline, _sign(wpk, digest));
        assertEq(idr.getAgentWallet(id), w);
    }

    function test_metadataAndReservedKey() public {
        uint256 id = _agent(owner);
        vm.startPrank(owner);
        idr.setMetadata(id, "incomeWriter", abi.encode(stranger));
        vm.expectRevert(LabIdentityRegistry.LabReservedKey.selector);
        idr.setMetadata(id, "agentWallet", abi.encode(stranger));
        vm.stopPrank();
        assertEq(abi.decode(idr.getMetadata(id, "incomeWriter"), (address)), stranger);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(LabIdentityRegistry.LabNotAgentOwner.selector, id, stranger));
        idr.setMetadata(id, "x", "");
    }

    function test_feedbackRefusesOwnerAndCountsIndices() public {
        uint256 id = _agent(owner);
        vm.prank(owner);
        vm.expectRevert(LabReputationRegistry.LabSelfFeedback.selector);
        rep.giveFeedback(id, 1, 0, "a", "b", "", "", bytes32(0));
        vm.startPrank(stranger);
        rep.giveFeedback(id, 5, 6, "revenues", "x402.statement", "", "data:application/json;base64,e30=", keccak256("{}"));
        rep.giveFeedback(id, 7, 6, "revenues", "x402.statement", "", "", bytes32(0));
        vm.stopPrank();
        assertEq(rep.getLastIndex(id, stranger), 2);
        (int128 val,,,, bool revoked) = rep.readFeedback(id, stranger, 1);
        assertEq(val, 5);
        assertFalse(revoked);
        address[] memory clients = rep.getClients(id);
        assertEq(clients.length, 1);
        (uint64 n, int128 mean,) = rep.getSummary(id, clients, "revenues", "");
        assertEq(n, 2);
        assertEq(mean, 6e12, "a summary averages: (5+7)/2 at 18 decimals");
        vm.prank(stranger);
        rep.revokeFeedback(id, 2);
        (,,,, revoked) = rep.readFeedback(id, stranger, 2);
        assertTrue(revoked);
    }

    function test_labUsdCapsEachMint() public {
        vm.expectRevert(abi.encodeWithSelector(LabUSD.LabAboveStepCap.selector, 5e6 + 1, 5e6));
        usd.mint(owner, 5e6 + 1);
        usd.mint(owner, 5e6);
        usd.payAsCustomer(stranger, 1e6);
        assertEq(usd.balanceOf(stranger), 1e6);
        assertEq(usd.decimals(), 6);
    }
}
