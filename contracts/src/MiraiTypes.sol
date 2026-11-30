// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title MIRAI shared types
/// @notice Structs and enums shared by the pool, the lens and the sponsor contracts.
/// @dev All USDG amounts are in USDG base units (6 decimals). All times are unix seconds.

/// @notice Pool parameters, owner-adjustable within hard bounds (see MiraiPool.setParams).
struct Params {
    uint64 minLoan; // smallest loan (5e6 = $5)
    uint64 maxLoan; // largest loan (500e6 = $500)
    uint32 minTerm; // shortest term (1 day)
    uint32 maxTerm; // longest term (30 days)
    uint32 grace; // after dueAt before markDefault is allowed (3 days)
    uint16 feeBps; // base fee per 30 days (100 = 1%)
    uint16 sponsorFeeBps; // share of each base fee to the sponsor (2500)
    uint16 protocolFeeBps; // share of each base fee to the reserve (2500)
    uint64 minStake; // to enroll as a root sponsor (10e6)
    uint16 maxUtilizationBps; // most of the pool that can be out on loan (10000)
    uint64 keeperBounty; // paid from the reserve to whoever marks a default (0)
    uint32 minScoreTerm; // loans held at least this long count as qualified (7 days)
    uint16 earlyExitBps; // fee on exits within earlyExitWindow of the last deposit (50)
    uint32 earlyExitWindow; // (7 days)
    uint64 reserveFloor; // withdrawReserve never takes the reserve below this
}

/// @notice EIP-712 consent signed by the agent NFT owner, naming one sponsor.
struct Consent {
    uint256 agentId;
    uint256 sponsorId;
    address owner; // the agent NFT owner at signing; invalid once the NFT changes hands
    uint256 maxPremiumBps; // the most premium (per 30 days) the owner accepts
    uint256 nonce; // single use per owner
    uint256 deadline; // unix seconds
}

enum LoanStatus {
    None,
    Open,
    Repaid,
    Defaulted
}

/// @notice One loan. Fees are fixed at borrow and fully due even on early repayment.
struct Loan {
    uint256 agentId;
    uint256 sponsorId;
    address borrowerOwner; // ownerOf(agentId) at borrow
    uint40 startAt;
    uint40 dueAt;
    LoanStatus status;
    uint64 principal;
    uint64 fee; // base fee (split lenders / sponsor / reserve)
    uint64 premium; // sponsor premium (100% to the sponsor)
    uint32 term;
    uint40 defaultableAt; // dueAt + grace, fixed at borrow
    uint40 repaidAt;
    uint64 sponsorPaid; // sponsor cut + premium credited at repay
}

/// @notice An agent's line: delegated by exactly one sponsor.
struct Line {
    uint256 sponsorId;
    uint256 delegatedIn; // the line
    uint256 principalOut; // outstanding principal
    uint16 premiumBps; // premium per 30 days applied to new loans
    bool active;
}

/// @notice The on-chain record the score is computed from.
struct AgentRecord {
    uint64 repaidCount;
    uint64 qualifiedRepaid; // repaid loans held >= minScoreTerm
    uint64 lateCount; // repaid after dueAt
    uint64 openLoans;
    uint256 dollarDaysRepaid; // sum of principal (6 dec) * min(held, term) / 1 day
    uint64 lastRepaidAt;
    uint64 firstLineAt; // first time the agent ever got a line
    bool defaulted; // forever
    uint256 totalBorrowed;
    uint256 totalRepaid;
}

/// @notice Root sponsor (backer) storage.
struct Sponsor {
    uint256 shares; // locked pool shares
    uint256 delegatedOut; // sum of lines vouched
    uint256 feeLocked; // sum of base fees of open loans
    uint256 fees; // unclaimed sponsor fees
    uint64 enrolledAt;
    uint64 lastStakeAt;
    uint32 childrenDefaulted;
    uint32 maxTerm; // 0 = pool maxTerm
    bool enrolled;
    address hook; // optional explicit ISponsorHook target
}

/// @notice Sponsor view with computed fields.
struct SponsorView {
    bool enrolled;
    address owner;
    uint256 shares;
    uint256 backing; // value of the locked shares
    uint256 delegatedOut;
    uint256 feeLocked;
    uint256 free; // backing - delegatedOut - feeLocked (floored at 0)
    uint256 childrenDefaulted;
    uint256 unclaimedFees;
    uint256 enrolledAt;
    uint256 lastStakeAt;
    uint256 maxTerm;
    address hook;
}
