// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

/// @notice Test ERC-8004 identity registry. Ids start at 0 like the mainnet registry. The agent wallet
///         is cleared on transfer.
contract MockRegistry is ERC721 {
    uint256 public nextId;
    mapping(uint256 => address) internal _wallets;
    mapping(uint256 => string) internal _uris;

    event Registered(uint256 indexed agentId, address indexed owner);

    error NotOwner();

    constructor() ERC721("AgentIdentity", "AGENT") {}

    function register() external returns (uint256 id) {
        id = nextId++;
        _safeMint(msg.sender, id);
        emit Registered(id, msg.sender);
    }

    function register(string calldata agentURI) external returns (uint256 id) {
        id = nextId++;
        _uris[id] = agentURI;
        _safeMint(msg.sender, id);
        emit Registered(id, msg.sender);
    }

    function tokenURI(uint256 agentId) public view override returns (string memory) {
        _requireOwned(agentId);
        return _uris[agentId];
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _wallets[agentId];
    }

    function setAgentWallet(uint256 agentId, address wallet) external {
        if (ownerOf(agentId) != msg.sender) revert NotOwner();
        _wallets[agentId] = wallet;
    }

    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = super._update(to, tokenId, auth);
        if (from != address(0)) delete _wallets[tokenId];
    }
}
