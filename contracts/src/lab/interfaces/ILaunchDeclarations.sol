// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ERC-8462 (draft) Launch Declarations: the interface as published in the draft.
interface ILaunchDeclarations {
    enum IdKind {
        None,
        Erc8376,
        Venue
    }

    struct Declaration {
        IdKind kind;
        address token;
        address creator;
        address venue;
        address identityRegistry;
        uint256 agentId;
        uint64 declaredAt;
    }

    struct Allocation {
        address holder;
        uint256 amount;
        uint64 vestStart;
        uint64 vestEnd;
        uint64 declaredAt;
    }

    struct Liquidity {
        address liquidityLocks;
        uint256 lockId;
        address lender;
        address asset;
        uint256 financed;
        uint64 dueAt;
        uint64 declaredAt;
    }

    struct FeeRecipient {
        address feeRights;
        address recipient;
        uint64 declaredAt;
    }

    event CreatorDeclared(
        bytes32 indexed declarationId, IdKind kind, address indexed token, address indexed creator, address venue, address identityRegistry, uint256 agentId
    );
    event AllocationDeclared(bytes32 indexed declarationId, address indexed holder, uint256 amount, uint64 vestStart, uint64 vestEnd);
    event LiquidityDeclared(bytes32 indexed declarationId, address liquidityLocks, uint256 lockId, address lender, address asset, uint256 financed, uint64 dueAt);
    event FeeRecipientDeclared(bytes32 indexed declarationId, address feeRights, address recipient);

    function launchDirectory() external view returns (address);
    function declareListedCreator(bytes32 launchId, address identityRegistry, uint256 agentId, uint256 deadline, bytes calldata creatorSignature) external;
    function declareVenueCreator(address token, address creator, address identityRegistry, uint256 agentId, uint256 deadline, bytes calldata creatorSignature)
        external
        returns (bytes32 declarationId);
    function venueNonce(address venue, address token, address creator) external view returns (uint256);
    function declareAllocation(bytes32 declarationId, address holder, uint256 amount, uint64 vestStart, uint64 vestEnd) external;
    function declareLiquidity(bytes32 declarationId, address liquidityLocks, uint256 lockId, address lender, address asset, uint256 financed, uint64 dueAt) external;
    function declareFeeRecipient(bytes32 declarationId, address feeRights, address recipient) external;
    function getDeclaration(bytes32 declarationId) external view returns (Declaration memory);
    function allocationsOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (Allocation[] memory);
    function liquidityOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (Liquidity[] memory);
    function feeRecipientsOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (FeeRecipient[] memory);
    function declarationIdsOf(address token, uint256 start, uint256 limit) external view returns (bytes32[] memory);
    function declarationIdsBy(address creator, uint256 start, uint256 limit) external view returns (bytes32[] memory);
}

/// @title The part of an ERC-8376 launch directory that ERC-8462 reads (venue, token and deployer of a launch id).
/// @dev MIRAI Lab ships a small directory with these views; it is not a full ERC-8376 implementation.
interface ILaunchDirectoryViews {
    function venueOf(bytes32 launchId) external view returns (address);
    function tokenOf(bytes32 launchId) external view returns (address);
    function deployerOf(bytes32 launchId) external view returns (address);
}
