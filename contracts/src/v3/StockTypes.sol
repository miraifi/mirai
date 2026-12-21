// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @title Types of the third stock vault, shared by the vault and its price library.

enum TokenStatus {
    Open, // new lines, top-ups and loans
    Hold, // nothing new; open loans run on
    Closed // delisted
}

struct TokenConfig {
    IAggregatorV3 feed;
    uint16 ltvBps;
    TokenStatus status;
    uint8 tokenDecimals;
    uint8 feedDecimals;
    bool listed;
    uint64 maxOut; // most principal out against this token
    uint128 multiplier; // the token's share multiplier when it was listed (0 = it has none)
}

struct Watch {
    uint192 price; // the feed price loans are compared with
    uint40 at;
}

struct Position {
    address depositor;
    address token;
    uint256 amount;
    uint256 settledDefaults;
    bool open;
    uint40 raisedAt;
    uint40 usedAt; // last draw
    bool drawn; // ever
}

struct VaultRules {
    uint64 maxLine; // $500
    uint64 weekCap; // new line volume per week ($1,000)
    uint64 breakerFloor; // defaults under this never stop lending ($50)
    uint32 maxAge; // a price older than this lends nothing (2 days)
    uint32 maxLoanTerm; // 30 days
    uint32 watchFor; // the compared price is renewed after this (14 days)
    uint32 idleAfter; // an unused line goes back to $5 after this (30 days)
    uint32 neverDrawnAfter; // the same for a line nobody ever drew on (7 days)
    uint16 maxMoveBps; // a larger move between two rounds lends nothing (10%)
    uint16 maxJumpBps; // a larger move against the compared price lends nothing (25%)
    uint16 seizeBps; // kept on default, as a share of what was owed (12000 = 120%)
    uint16 breakerBps; // defaults in five weeks, as a share of what was ever repaid, that stop lending (500)
    uint8 maxOpenLoans; // per agent (3)
}

/// @notice Why nothing can be drawn. None = something can.
enum StockStop {
    None,
    NoPosition,
    OwnerChanged,
    NotApproved,
    Overdue,
    TooManyLoans,
    Breaker,
    Price, // old, jumping, paused, split, or the token is on hold
    Cover, // the tokens no longer cover more
    TokenCap, // too much is out against this token
    LineUsed
}
