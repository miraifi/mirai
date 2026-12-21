// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IMiraiPool} from "../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../interfaces/IIdentityRegistry.sol";
import {ISeatMarket} from "../interfaces/ISeatMarket.sol";
import {ISeatSeller} from "../interfaces/ISeatSeller.sol";

/// @title Types of the second seat vault, shared by the vault and its libraries.

struct Book {
    address owner; // the staker (agent owner when the book opened)
    uint8 tier; // 1..5
    uint8 counted; // counted loans at this tier
    bool open;
    bool defaulted;
    uint40 tierSince;
    uint40 openedAt;
    uint40 raisedAt; // last time the line grew
    uint40 usedAt; // last draw
    uint40 releaseAt;
    uint40 calledAt; // when the stake was first seen under the rescue mark; 0 = not called
    uint256 staked;
    uint256 pendingRelease;
    uint256 fees; // claimable USDG
    uint256 settledDefaults;
    uint256 lost; // principal and fees this book cost the vault
    uint256 seized; // stake taken for it
}

struct Rules {
    uint16 calmCoverBps; // stake value over what is owed, calm week (40000 = 4x)
    uint16 strictCoverBps; // the same in any other week (50000 = 5x)
    uint16 rescueBps; // a stake under this may be sold to repay the loan (20000 = 2x)
    uint16 maxSlipBps; // a sale never takes less than the market price minus this (15%)
    uint16 seizeBps; // share of the stake taken on default, at least (7500)
    uint16 bookFeeBps; // share of the sponsor fee credited to the book (7500); the rest is buffer
    uint16 depthShareBps; // seat money out, at most this share of what the pool pays before a 20% fall (5000)
    uint16 breakerBps; // defaults in five weeks, as a share of what was ever repaid, that stop lending (500)
    uint64 breakerFloor; // defaults under this never stop lending ($50)
    uint64 minOpenLine; // $25
    uint64 weekOpen; // new lines per week ($500)
    uint64 weekRaise; // line raises per week ($500)
    uint8 loansPerTier; // counted loans to move up (3)
    uint8 maxOpenLoans; // per agent (3)
    uint32 tierWait; // 14 days
    uint32 minCountedTerm; // 8 days
    uint32 maxCountedTerm; // 10 days
    uint32 minHeld; // a counted loan is held at least this long (7 days)
    uint32 maxLoanTerm; // 10 days
    uint32 ownerCooldown; // one new line per owner in this time (7 days)
    uint32 reopenWait; // after a book closes, its owner waits this long for a new one (30 days)
    uint32 releaseDelay; // 7 days
    uint32 callDelay; // time between the first sight of a thin stake and a rescue sale (30 minutes)
    uint32 idleAfter; // an unused line goes back to $5 after this (30 days)
}

/// @notice Running totals of the vault.
struct Totals {
    uint256 staked; // stake in open books
    uint256 seized; // stake taken from defaulted books and not sold or burned yet
    uint256 lossToRecover; // USDG that defaults cost and that sales have not brought back yet
    uint256 buffer; // the part of sponsor fees that is not a book's
    uint256 bookFees; // USDG owed to books
    uint256 principalOut; // principal of seat loans that are out
    uint256 repaid; // principal ever repaid through this vault
}

/// @notice Why nothing can be drawn. None = something can.
enum Stop {
    None,
    NoBook, // no open book, or it defaulted
    OwnerChanged, // the agent was sold; its new owner opens a book of their own
    NotApproved, // the owner has not approved the vault as the agent's operator
    Overdue, // a loan is past its due date
    TooManyLoans,
    Breaker, // too many recent defaults
    Price, // the price is old, or the token is falling right now
    Cover, // the stake no longer covers more
    Depth, // the market is too thin for more seat loans
    LineUsed // the line itself is used up
}

/// @notice The vault's whole storage, one struct, so its libraries can work on it.
struct SeatState {
    ISeatMarket market;
    ISeatSeller seller;
    Rules rules;
    Totals totals;
    mapping(uint256 => Book) books;
    mapping(uint256 => uint256[]) openLoans;
    mapping(address => uint256) lastOpenAt;
    mapping(address => uint256) lastCloseAt;
    mapping(uint256 => bool) loanRecorded;
    mapping(uint256 => bool) defaultProcessed;
    mapping(uint256 => uint256) openedInWeek;
    mapping(uint256 => uint256) raisedInWeek;
    mapping(uint256 => uint256) defaultedInWeek;
}

/// @notice The vault's fixed addresses, handed to the libraries.
struct SeatEnv {
    IMiraiPool pool;
    IIdentityRegistry registry;
    IERC20 usdg;
    IERC20 token; // the stake token
    uint256 unit; // 10 ** its decimals
    uint256 sponsorId;
}

interface ISeatEvents {
    event Staked(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 total);
    event LineOpened(uint256 indexed agentId, address indexed owner, uint256 line);
    event LineRaised(uint256 indexed agentId, uint256 line);
    event LineTrimmed(uint256 indexed agentId, uint256 line);
    event Drawn(uint256 indexed loanId, uint256 indexed agentId, address indexed to, uint256 amount, uint256 price);
    event TierChanged(uint256 indexed agentId, uint8 from, uint8 to);
    event LoanRecorded(uint256 indexed loanId, uint256 indexed agentId, bool counted, bool late, uint256 bookFee);
    event StakeCalled(uint256 indexed agentId, uint256 stakeValue, uint256 owed);
    event CallCleared(uint256 indexed agentId);
    event Rescued(uint256 indexed loanId, uint256 indexed agentId, uint256 sold, uint256 usdgOut, uint256 due);
    event StakeSeized(uint256 indexed agentId, uint256 indexed loanId, uint256 amount, uint256 loss);
    event LossRecovered(uint256 sold, uint256 usdgOut, uint256 lossLeft);
    event SeizedBurned(uint256 amount);
    event ReleaseRequested(uint256 indexed agentId, uint256 amount, uint256 releaseAt);
    event Released(uint256 indexed agentId, address indexed to, uint256 amount, uint256 remaining);
    event FeesClaimed(uint256 indexed agentId, address indexed to, uint256 amount);
    event RulesSet();
    event MarketSet(address market);
    event SellerSet(address seller);
    event OperatorChanged(address operator);
    event BreakerReset();
    event BufferWithdrawn(address indexed to, uint256 amount);
    event BufferRestaked(uint256 amount);
}

interface ISeatErrors {
    error CannotDraw(Stop why);
    error OverLimit(uint256 available);
    error BadTerm();
    error AgentBlocked();
    error BookOpen();
    error NoBook();
    error NotBookOwner();
    error NotAllowed();
    error Cooldown();
    error LineOutOfRange();
    error NotCovered();
    error NoRoom();
    error LendingStopped();
    error NothingToDo();
    error NotOurLoan();
    error NotRepaid();
    error AlreadyRecorded();
    error TooEarly();
    error DefaultPending();
    error StakeIsFine();
    error SoldTooMuch();
    error PriceTooLow();
    error NoPrice();
    error BadRules();
    error ExceedsBuffer();
}
