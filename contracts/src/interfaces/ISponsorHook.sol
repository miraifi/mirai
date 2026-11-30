// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Sponsor default hook
/// @notice Called by the pool (in a gas-capped, failure-tolerant call) after a loan the sponsor vouched defaults.
interface ISponsorHook {
    /// @param loanId the defaulted loan
    /// @param agentId the agent that defaulted
    /// @param owed principal + fee + premium the agent owed
    function onDefault(uint256 loanId, uint256 agentId, uint256 owed) external;
}
