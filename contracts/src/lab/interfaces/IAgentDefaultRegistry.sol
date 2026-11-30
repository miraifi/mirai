// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8461 (draft) Agent Default Registry: the interface as published in the draft.
interface IAgentDefaultRegistry {
    struct DefaultRecord {
        address reporter;
        address primary;
        uint256 agentId;
        address owner;
        address asset;
        uint256 principal;
        bytes32 loanRef;
        uint64 recordedAt;
        uint64 curedAt;
        uint64 voidedAt;
        uint256 recovered;
    }

    event DefaultRecorded(
        uint256 indexed recordId, address indexed reporter, uint256 indexed agentId, address primary, address owner, address asset, uint256 principal, bytes32 loanRef
    );
    event DefaultCureRecorded(uint256 indexed recordId, address indexed reporter, uint256 recovered);
    event DefaultVoided(uint256 indexed recordId, address indexed by);
    event PrimaryProposed(address indexed reporter, address indexed primary);
    event PrimarySet(address indexed reporter, address indexed primary);

    function identityRegistry() external view returns (address);
    function voidWindow() external view returns (uint64);
    function primaryOf(address reporter) external view returns (address);
    function setPrimary(address primary) external;
    function acceptPrimary(address reporter) external;
    function dropReporter(address reporter) external;
    function recordDefault(uint256 agentId, address owner, address asset, uint256 principal, bytes32 loanRef) external returns (uint256 recordId);
    function recordCure(uint256 recordId, uint256 recovered) external;
    function voidRecord(uint256 recordId) external;
    function getRecord(uint256 recordId) external view returns (DefaultRecord memory);
    function agentDefaults(uint256 agentId, address[] calldata trustedPrimaries) external view returns (uint256 open, uint256 cured, uint256 provisional);
    function ownerDefaults(address owner, address[] calldata trustedPrimaries) external view returns (uint256 open, uint256 cured, uint256 provisional);
    function recordsOfAgent(uint256 agentId, uint256 start, uint256 limit) external view returns (uint256[] memory);
    function recordsOfOwner(address owner, uint256 start, uint256 limit) external view returns (uint256[] memory);
}
