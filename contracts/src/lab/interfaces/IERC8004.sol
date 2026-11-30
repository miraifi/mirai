// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title The parts of the ERC-8004 identity registry the lab uses.
interface IIdentity8004 {
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
    function getMetadata(uint256 agentId, string calldata metadataKey) external view returns (bytes memory);
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function getApproved(uint256 agentId) external view returns (address);
}

/// @title The parts of the ERC-8004 reputation registry the lab uses.
interface IReputation8004 {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64);
}

/// @dev ERC-5008 transfer nonce, read when a registry has it.
interface ITransferNonce {
    function nonce(uint256 tokenId) external view returns (uint256);
}
