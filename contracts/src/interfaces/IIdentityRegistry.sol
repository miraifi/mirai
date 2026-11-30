// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8004 identity registry (the subset MIRAI uses)
/// @notice Agents and sponsors are both identities (ERC-721 tokens) in this registry.
interface IIdentityRegistry {
    function ownerOf(uint256 tokenId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
    function register() external returns (uint256 agentId);
}
