// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title MIRAI Lab identity registry
/// @notice A small ERC-8004 style identity registry for chains where the lab brings its own: agents are ERC-721
///         tokens with a URI, key/value metadata and an agent wallet. Every change of the wallet (registration,
///         set, unset, clearing on transfer) emits `MetadataSet` for the key `agentWallet`, which ERC-8458 relies on.
///         It also counts transfers per agent (`nonce`, as ERC-5008), which ERC-8460 lines use to bind delegates.
///         Ids start at 1.
contract LabIdentityRegistry is ERC721Enumerable, EIP712 {
    struct MetadataEntry {
        string metadataKey;
        bytes metadataValue;
    }

    bytes32 private constant WALLET_TYPEHASH = keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");
    string private constant WALLET_KEY = "agentWallet";

    uint256 public lastId;
    mapping(uint256 => string) private _uris;
    mapping(uint256 => mapping(string => bytes)) private _meta;
    mapping(uint256 => address) private _wallets;
    mapping(uint256 => uint256) private _transfers;

    event Registered(uint256 indexed agentId, string agentURI, address indexed owner);
    event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue);
    event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy);

    error LabNotAgentOwner(uint256 agentId, address caller);
    error LabReservedKey();
    error LabWalletSignatureExpired(uint256 deadline);
    error LabBadWalletSignature();

    constructor() ERC721("MIRAI Lab Agent", "LABAGENT") EIP712("ERC8004IdentityRegistry", "1") {}

    // ── registration ──
    function register() external returns (uint256 agentId) {
        agentId = _register("");
    }

    function register(string calldata agentURI) external returns (uint256 agentId) {
        agentId = _register(agentURI);
    }

    function register(string calldata agentURI, MetadataEntry[] calldata metadata) external returns (uint256 agentId) {
        agentId = _register(agentURI);
        for (uint256 i; i < metadata.length; ++i) _setMeta(agentId, metadata[i].metadataKey, metadata[i].metadataValue);
    }

    function _register(string memory uri) private returns (uint256 agentId) {
        agentId = ++lastId;
        _uris[agentId] = uri;
        _safeMint(msg.sender, agentId);
        _wallets[agentId] = msg.sender;
        emit MetadataSet(agentId, WALLET_KEY, WALLET_KEY, abi.encodePacked(msg.sender));
        emit Registered(agentId, uri, msg.sender);
    }

    // ── URI and metadata ──
    function tokenURI(uint256 agentId) public view override returns (string memory) {
        _requireOwned(agentId);
        return _uris[agentId];
    }

    function setAgentURI(uint256 agentId, string calldata newURI) external {
        _onlyOwnerOrApproved(agentId);
        _uris[agentId] = newURI;
        emit URIUpdated(agentId, newURI, msg.sender);
    }

    function setMetadata(uint256 agentId, string calldata metadataKey, bytes calldata metadataValue) external {
        _onlyOwnerOrApproved(agentId);
        _setMeta(agentId, metadataKey, metadataValue);
    }

    function getMetadata(uint256 agentId, string calldata metadataKey) external view returns (bytes memory) {
        if (keccak256(bytes(metadataKey)) == keccak256(bytes(WALLET_KEY))) {
            address w = _wallets[agentId];
            return w == address(0) ? bytes("") : abi.encodePacked(w);
        }
        return _meta[agentId][metadataKey];
    }

    function _setMeta(uint256 agentId, string memory key, bytes memory value) private {
        if (keccak256(bytes(key)) == keccak256(bytes(WALLET_KEY))) revert LabReservedKey();
        _meta[agentId][key] = value;
        emit MetadataSet(agentId, key, key, value);
    }

    // ── agent wallet ──
    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _wallets[agentId];
    }

    /// @notice Sets where the agent is paid. The new wallet agrees by being the caller or by signing.
    function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes calldata signature) external {
        _onlyOwnerOrApproved(agentId);
        if (newWallet != msg.sender) {
            if (block.timestamp > deadline) revert LabWalletSignatureExpired(deadline);
            bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(WALLET_TYPEHASH, agentId, newWallet, ownerOf(agentId), deadline)));
            if (!SignatureChecker.isValidSignatureNow(newWallet, digest, signature)) revert LabBadWalletSignature();
        }
        _wallets[agentId] = newWallet;
        emit MetadataSet(agentId, WALLET_KEY, WALLET_KEY, abi.encodePacked(newWallet));
    }

    function unsetAgentWallet(uint256 agentId) external {
        _onlyOwnerOrApproved(agentId);
        delete _wallets[agentId];
        emit MetadataSet(agentId, WALLET_KEY, WALLET_KEY, "");
    }

    /// @notice Transfers of an agent so far (ERC-5008 style).
    function nonce(uint256 agentId) external view returns (uint256) {
        return _transfers[agentId];
    }

    function _onlyOwnerOrApproved(uint256 agentId) private view {
        address owner = ownerOf(agentId);
        if (msg.sender != owner && !isApprovedForAll(owner, msg.sender) && getApproved(agentId) != msg.sender) revert LabNotAgentOwner(agentId, msg.sender);
    }

    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = super._update(to, tokenId, auth);
        if (from != address(0)) {
            ++_transfers[tokenId];
            delete _wallets[tokenId];
            emit MetadataSet(tokenId, WALLET_KEY, WALLET_KEY, "");
        }
    }
}
