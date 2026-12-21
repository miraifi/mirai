// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Params, Consent, Loan, Line, AgentRecord, SponsorView} from "../MiraiTypes.sol";

/// @title MIRAI pool interface (the subset used by the lens and the sponsor contracts)
interface IMiraiPool {
    // views
    function totalAssets() external view returns (uint256);
    function totalShares() external view returns (uint256);
    function liquid() external view returns (uint256);
    function reserve() external view returns (uint256);
    function totalPrincipalOut() external view returns (uint256);
    function totalSponsorFees() external view returns (uint256);
    function totalBadDebt() external view returns (uint256);
    function loanCount() external view returns (uint256);
    function defaultCount() external view returns (uint256);
    function repaidCount() external view returns (uint256);
    function totalRepaid() external view returns (uint256);
    function totalLent() external view returns (uint256);
    function sharePrice() external view returns (uint256);
    function getParams() external view returns (Params memory);
    function loans(uint256 loanId) external view returns (Loan memory);
    function lines(uint256 agentId) external view returns (Line memory);
    function lineOf(uint256 agentId)
        external
        view
        returns (uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available);
    function agentRecord(uint256 agentId) external view returns (AgentRecord memory);
    function sponsorInfo(uint256 sponsorId) external view returns (SponsorView memory);
    function free(uint256 sponsorId) external view returns (uint256);
    function ownerDefaults(address owner) external view returns (uint256);
    function isBlocked(uint256 agentId) external view returns (bool);
    function isAuthorized(uint256 identityId, address account) external view returns (bool);
    function defaultsUnder(uint256 agentId, uint256 sponsorId) external view returns (uint256);

    // sponsor actions
    function enrollRoot(uint256 sponsorId, uint256 assets) external returns (uint256 shares);
    function addStake(uint256 sponsorId, uint256 assets) external returns (uint256 shares);
    function removeStake(uint256 sponsorId, uint256 shares) external returns (uint256 assets);
    function vouchWithConsent(
        uint256 sponsorId,
        uint256 agentId,
        uint256 amount,
        uint256 premiumBps,
        Consent calldata c,
        bytes calldata sig
    ) external;
    function vouch(uint256 sponsorId, uint256 agentId, uint256 amount) external;
    function unvouch(uint256 agentId, uint256 amount) external;
    function claimSponsorFees(uint256 sponsorId, address to) external returns (uint256 amount);
    function fundReserve(uint256 amount) external;
    function setSponsorHook(uint256 sponsorId, address hook) external;
    function setSponsorMaxTerm(uint256 sponsorId, uint32 maxTerm) external;

    // agent actions
    function setOperator(uint256 identityId, address operator, bool allowed) external;
    function borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee)
        external
        returns (uint256 loanId);
    function repay(uint256 loanId, uint256 expectedAgentId, uint256 maxDue) external;
}
