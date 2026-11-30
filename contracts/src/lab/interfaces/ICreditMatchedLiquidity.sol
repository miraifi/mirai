// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title The price feed shape ERC-8465 (draft) reads (Chainlink style).
interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title The trading status source ERC-8465 (draft) reads for session-traded base tokens.
interface ITradingStatus {
    enum TradingStatus {
        Unknown,
        Trading,
        SessionBreak,
        Halted,
        Terminal
    }

    function tradingStatus() external view returns (TradingStatus status, uint64 since);
}

/// @title ERC-8465 (draft) Credit-Matched Liquidity: the interface as published in the draft.
interface ICreditMatchedLiquidity {
    enum Status {
        None,
        Open,
        Closed,
        Unwound,
        HandedOver
    }

    struct Position {
        address holder;
        uint256 agentId;
        address pool;
        address positionManager;
        uint256 tokenId;
        address priceFeed;
        address statusSource;
        uint32 maxPriceAge;
        uint16 unwindBps;
        uint16 gapBps;
        uint64 openedAt;
        uint64 dueAt;
        uint32 handoverDelay;
        uint256 baseIn;
        uint256 quoteLent;
        uint256 owed;
        Status status;
    }

    event PositionOpened(uint256 indexed positionId, address indexed holder, uint256 indexed agentId, address pool, uint256 baseIn, uint256 quoteLent);
    event FeesApplied(uint256 indexed positionId, uint256 toLender, uint256 toHolder);
    event PositionClosed(uint256 indexed positionId, uint256 repaid);
    event PositionUnwound(uint256 indexed positionId, uint256 recovered, uint256 shortfall);
    event PositionHandedOver(uint256 indexed positionId, uint256 recovered, uint256 outstanding);

    function quoteToken() external view returns (address);
    function identityRegistry() external view returns (address);
    function lenderFallback() external view returns (address);
    function oracleOf(address pool) external view returns (address priceFeed);
    function quoteLimit(address pool, uint256 baseIn) external view returns (uint256);
    function open(address pool, uint256 baseIn, uint256 quoteToBorrow, int24 tickLower, int24 tickUpper, uint256 agentId) external returns (uint256 positionId);
    function position(uint256 positionId) external view returns (Position memory);
    function health(uint256 positionId) external view returns (uint256 valueInQuote, uint256 owed, bool unwindable);
    function applyFees(uint256 positionId) external returns (uint256 toLender, uint256 toHolder);
    function close(uint256 positionId) external;
    function unwind(uint256 positionId) external;
}
