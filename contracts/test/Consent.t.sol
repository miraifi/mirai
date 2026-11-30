// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {MiraiTestBase} from "./utils/MiraiTestBase.sol";
import {MiraiPool} from "../src/MiraiPool.sol";
import {Consent} from "../src/MiraiTypes.sol";

/// @dev A smart-wallet agent owner that accepts signatures by its EOA signer (ERC-1271).
contract Wallet1271 is IERC1271, IERC721Receiver {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes memory sig) external view returns (bytes4) {
        return ECDSA.recover(hash, sig) == signer ? IERC1271.isValidSignature.selector : bytes4(0);
    }

    function register(address registry) external returns (uint256 id) {
        (bool ok, bytes memory ret) = registry.call(abi.encodeWithSignature("register()"));
        require(ok);
        id = abi.decode(ret, (uint256));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}

/// @notice EIP-712 consent: domain, typehash and every way a consent must fail.
contract ConsentTest is MiraiTestBase {
    uint256 internal sponsorId;
    uint256 internal agentId;

    function setUp() public override {
        super.setUp();
        sponsorId = _enroll(sponsorEoa, 1_000 * USD);
        agentId = _register(alice);
    }

    function _try(Consent memory c, bytes memory sig, uint256 premium) internal {
        vm.prank(sponsorEoa);
        pool.vouchWithConsent(sponsorId, agentId, 10 * USD, premium, c, sig);
    }

    function test_typehash_and_domain() public view {
        assertEq(
            pool.CONSENT_TYPEHASH(),
            keccak256(
                "Consent(uint256 agentId,uint256 sponsorId,address owner,uint256 maxPremiumBps,uint256 nonce,uint256 deadline)"
            )
        );
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = pool.eip712Domain();
        assertEq(name, "MiraiPool");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(pool));

        Consent memory c = Consent(1, 2, alice, 3, 4, 5);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MiraiPool"),
                keccak256("1"),
                block.chainid,
                address(pool)
            )
        );
        bytes32 structHash = keccak256(abi.encode(pool.CONSENT_TYPEHASH(), 1, 2, alice, 3, 4, 5));
        assertEq(pool.hashConsent(c), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_valid_marksNonceUsed() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        _try(c, sig, 0);
        assertTrue(pool.consentNonceUsed(alice, c.nonce));
    }

    function test_wrongSigner() public {
        (Consent memory c,) = _consent(alicePk, agentId, sponsorId, 0);
        bytes memory sig = _signConsent(bobPk, c);
        vm.expectRevert(MiraiPool.BadSignature.selector);
        _try(c, sig, 0);
    }

    function test_ownerFieldMustBeCurrentOwner() public {
        // bob signs a consent claiming to be the owner of alice's agent
        (Consent memory c, bytes memory sig) = _consent(bobPk, agentId, sponsorId, 0);
        vm.expectRevert(MiraiPool.ConsentOwnerChanged.selector);
        _try(c, sig, 0);
    }

    function test_expired() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        vm.warp(c.deadline + 1);
        vm.expectRevert(MiraiPool.ConsentExpired.selector);
        _try(c, sig, 0);
    }

    function test_atDeadline_stillValid() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        vm.warp(c.deadline);
        _try(c, sig, 0);
    }

    function test_nftTransferredAfterSigning() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        vm.prank(alice);
        registry.transferFrom(alice, bob, agentId);
        vm.expectRevert(MiraiPool.ConsentOwnerChanged.selector);
        _try(c, sig, 0);
    }

    function test_replay() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        _try(c, sig, 0);
        vm.expectRevert(MiraiPool.ConsentReplayed.selector);
        _try(c, sig, 0);
    }

    function test_cancelledNonce() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        vm.prank(alice);
        pool.cancelConsentNonce(c.nonce);
        vm.expectRevert(MiraiPool.ConsentReplayed.selector);
        _try(c, sig, 0);
    }

    function test_mismatchAgentOrSponsor() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId + 1, sponsorId, 0);
        vm.expectRevert(MiraiPool.ConsentMismatch.selector);
        _try(c, sig, 0);
        (c, sig) = _consent(alicePk, agentId, sponsorId + 1, 0);
        vm.expectRevert(MiraiPool.ConsentMismatch.selector);
        _try(c, sig, 0);
    }

    function test_onlyNamedSponsorCanUseIt() public {
        uint256 other = _enroll(bob, 100 * USD);
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        vm.prank(bob);
        vm.expectRevert(MiraiPool.ConsentMismatch.selector);
        pool.vouchWithConsent(other, agentId, 10 * USD, 0, c, sig);
    }

    function test_premiumAboveConsented() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 50);
        vm.expectRevert(MiraiPool.PremiumNotConsented.selector);
        _try(c, sig, 51);
        _try(c, sig, 50);
    }

    function test_tamperedFields() public {
        (Consent memory c, bytes memory sig) = _consent(alicePk, agentId, sponsorId, 0);
        c.maxPremiumBps = 200;
        vm.expectRevert(MiraiPool.BadSignature.selector);
        _try(c, sig, 0);
    }

    function test_erc1271SmartWalletOwner() public {
        Wallet1271 w = new Wallet1271(carol);
        uint256 id = w.register(address(registry));
        Consent memory c = Consent(id, sponsorId, address(w), 0, 9, block.timestamp + 1 hours);
        bytes memory sig = _signConsent(carolPk, c);
        vm.prank(sponsorEoa);
        pool.vouchWithConsent(sponsorId, id, 10 * USD, 0, c, sig);
        assertEq(pool.lines(id).delegatedIn, 10 * USD);

        Consent memory c2 = Consent(id, sponsorId, address(w), 0, 10, block.timestamp + 1 hours);
        bytes memory bad = _signConsent(alicePk, c2);
        vm.prank(sponsorEoa);
        vm.expectRevert(MiraiPool.BadSignature.selector);
        pool.vouchWithConsent(sponsorId, id, 10 * USD, 0, c2, bad);
    }
}
