// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ILaunchDeclarations, ILaunchDirectoryViews} from "./interfaces/ILaunchDeclarations.sol";

interface IHasAgentWallet {
    function getAgentWallet(uint256 agentId) external view returns (address);
}

interface IOwnerOf {
    function ownerOf(uint256 tokenId) external view returns (address);
}

/// @title MIRAI Lab launch declarations
/// @notice ERC-8462: the facts a venue declares about a launch (its creator and the creator's identity, allocations,
///         the liquidity lock and its financing, the fee recipient), under the directory's launch id or under an id
///         scoped to the venue. A creator authorizes by calling or by an EIP-712 signature. Nothing declared changes.
contract LabLaunchDeclarations is ILaunchDeclarations, IERC165, EIP712 {
    bytes32 public constant VENUE_SCOPED = keccak256("erc.launch-declarations.venue-scoped");
    bytes32 public constant AUTH_TYPEHASH = keccak256(
        "CreatorAuthorization(bytes32 declarationId,address venue,address token,address creator,address identityRegistry,uint256 agentId,uint256 deadline)"
    );

    address private immutable _directory;

    mapping(bytes32 => Declaration) private _decl;
    mapping(bytes32 => Allocation[]) private _allocs;
    mapping(bytes32 => Liquidity[]) private _liq;
    mapping(bytes32 => FeeRecipient[]) private _fees;
    mapping(address => bytes32[]) private _ofToken;
    mapping(address => bytes32[]) private _byCreator;
    mapping(bytes32 => uint256) private _venueNonces;

    error LabNotVenue();
    error LabZeroAddress();
    error LabAlreadyDeclared(bytes32 declarationId);
    error LabNotAuthorized();
    error LabAuthorizationExpired(uint256 deadline);
    error LabBadIdentity();
    error LabNoDeclaration(bytes32 declarationId);
    error LabZeroAmount();
    error LabBadVesting();
    error LabBadLiquidity();

    constructor(address directory_) EIP712("Launch Declarations", "1") {
        _directory = directory_;
    }

    function launchDirectory() external view returns (address) {
        return _directory;
    }

    function venueNonce(address venue, address token, address creator) public view returns (uint256) {
        return _venueNonces[keccak256(abi.encode(venue, token, creator))];
    }

    function venueScopedId(address venue, address token, address creator, uint256 nonce) public view returns (bytes32) {
        return keccak256(abi.encode(VENUE_SCOPED, block.chainid, venue, token, creator, nonce));
    }

    /// @notice The EIP-712 digest a creator signs to authorize a declaration.
    function authorizationDigest(bytes32 declarationId, address venue, address token, address creator, address identityRegistry, uint256 agentId, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(AUTH_TYPEHASH, declarationId, venue, token, creator, identityRegistry, agentId, deadline)));
    }

    // ── opening ──

    function declareListedCreator(bytes32 launchId, address identityRegistry, uint256 agentId, uint256 deadline, bytes calldata creatorSignature) external {
        ILaunchDirectoryViews dir = ILaunchDirectoryViews(_directory);
        if (msg.sender != dir.venueOf(launchId) || msg.sender == address(0)) revert LabNotVenue();
        address token = dir.tokenOf(launchId);
        address creator = dir.deployerOf(launchId);
        if (token == address(0) || creator == address(0)) revert LabZeroAddress();
        if (identityRegistry != address(0)) _authorize(launchId, token, creator, identityRegistry, agentId, deadline, creatorSignature);
        _open(launchId, IdKind.Erc8376, token, creator, identityRegistry, agentId);
    }

    function declareVenueCreator(address token, address creator, address identityRegistry, uint256 agentId, uint256 deadline, bytes calldata creatorSignature)
        external
        returns (bytes32 declarationId)
    {
        if (token == address(0) || creator == address(0)) revert LabZeroAddress();
        bytes32 nk = keccak256(abi.encode(msg.sender, token, creator));
        declarationId = venueScopedId(msg.sender, token, creator, _venueNonces[nk]);
        _authorize(declarationId, token, creator, identityRegistry, agentId, deadline, creatorSignature);
        ++_venueNonces[nk];
        _open(declarationId, IdKind.Venue, token, creator, identityRegistry, agentId);
    }

    function _authorize(bytes32 id, address token, address creator, address registry, uint256 agentId, uint256 deadline, bytes calldata sig) private view {
        if (msg.sender == creator) return;
        if (block.timestamp > deadline) revert LabAuthorizationExpired(deadline);
        bytes32 digest = authorizationDigest(id, msg.sender, token, creator, registry, agentId, deadline);
        if (!SignatureChecker.isValidSignatureNow(creator, digest, sig)) revert LabNotAuthorized();
    }

    function _open(bytes32 id, IdKind kind, address token, address creator, address registry, uint256 agentId) private {
        if (_decl[id].kind != IdKind.None) revert LabAlreadyDeclared(id);
        _checkIdentity(creator, registry, agentId);
        _decl[id] = Declaration(kind, token, creator, msg.sender, registry, agentId, uint64(block.timestamp));
        _ofToken[token].push(id);
        _byCreator[creator].push(id);
        emit CreatorDeclared(id, kind, token, creator, msg.sender, registry, agentId);
    }

    function _checkIdentity(address creator, address registry, uint256 agentId) private view {
        if (registry == address(0)) {
            if (agentId != 0) revert LabBadIdentity();
            return;
        }
        if (registry.code.length == 0) revert LabBadIdentity();
        try IOwnerOf(registry).ownerOf(agentId) returns (address o) {
            if (o == creator) return;
        } catch {}
        try IHasAgentWallet(registry).getAgentWallet(agentId) returns (address w) {
            if (w == creator && w != address(0)) return;
        } catch {}
        revert LabBadIdentity();
    }

    // ── facts ──

    function _venueOnly(bytes32 id) private view {
        Declaration storage d = _decl[id];
        if (d.kind == IdKind.None) revert LabNoDeclaration(id);
        if (msg.sender != d.venue) revert LabNotVenue();
    }

    function declareAllocation(bytes32 declarationId, address holder, uint256 amount, uint64 vestStart, uint64 vestEnd) external {
        _venueOnly(declarationId);
        if (holder == address(0)) revert LabZeroAddress();
        if (amount == 0) revert LabZeroAmount();
        if (vestEnd < vestStart) revert LabBadVesting();
        _allocs[declarationId].push(Allocation(holder, amount, vestStart, vestEnd, uint64(block.timestamp)));
        emit AllocationDeclared(declarationId, holder, amount, vestStart, vestEnd);
    }

    function declareLiquidity(bytes32 declarationId, address liquidityLocks, uint256 lockId, address lender, address asset, uint256 financed, uint64 dueAt)
        external
    {
        _venueOnly(declarationId);
        if (liquidityLocks == address(0) && lender == address(0)) revert LabBadLiquidity();
        if (liquidityLocks == address(0) && lockId != 0) revert LabBadLiquidity();
        if (lender == address(0) && (asset != address(0) || financed != 0 || dueAt != 0)) revert LabBadLiquidity();
        if (lender != address(0) && financed == 0) revert LabBadLiquidity();
        _liq[declarationId].push(Liquidity(liquidityLocks, lockId, lender, asset, financed, dueAt, uint64(block.timestamp)));
        emit LiquidityDeclared(declarationId, liquidityLocks, lockId, lender, asset, financed, dueAt);
    }

    function declareFeeRecipient(bytes32 declarationId, address feeRights, address recipient) external {
        _venueOnly(declarationId);
        if (feeRights == address(0) || recipient == address(0)) revert LabZeroAddress();
        _fees[declarationId].push(FeeRecipient(feeRights, recipient, uint64(block.timestamp)));
        emit FeeRecipientDeclared(declarationId, feeRights, recipient);
    }

    // ── reading ──

    function getDeclaration(bytes32 declarationId) external view returns (Declaration memory) {
        return _decl[declarationId];
    }

    function allocationsOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (Allocation[] memory out) {
        Allocation[] storage all = _allocs[declarationId];
        (uint256 s, uint256 e) = _range(all.length, start, limit);
        out = new Allocation[](e - s);
        for (uint256 i = s; i < e; ++i) out[i - s] = all[i];
    }

    function liquidityOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (Liquidity[] memory out) {
        Liquidity[] storage all = _liq[declarationId];
        (uint256 s, uint256 e) = _range(all.length, start, limit);
        out = new Liquidity[](e - s);
        for (uint256 i = s; i < e; ++i) out[i - s] = all[i];
    }

    function feeRecipientsOf(bytes32 declarationId, uint256 start, uint256 limit) external view returns (FeeRecipient[] memory out) {
        FeeRecipient[] storage all = _fees[declarationId];
        (uint256 s, uint256 e) = _range(all.length, start, limit);
        out = new FeeRecipient[](e - s);
        for (uint256 i = s; i < e; ++i) out[i - s] = all[i];
    }

    function declarationIdsOf(address token, uint256 start, uint256 limit) external view returns (bytes32[] memory) {
        return _ids(_ofToken[token], start, limit);
    }

    function declarationIdsBy(address creator, uint256 start, uint256 limit) external view returns (bytes32[] memory) {
        return _ids(_byCreator[creator], start, limit);
    }

    function _ids(bytes32[] storage all, uint256 start, uint256 limit) private view returns (bytes32[] memory out) {
        (uint256 s, uint256 e) = _range(all.length, start, limit);
        out = new bytes32[](e - s);
        for (uint256 i = s; i < e; ++i) out[i - s] = all[i];
    }

    function _range(uint256 len, uint256 start, uint256 limit) private pure returns (uint256 s, uint256 e) {
        if (start >= len) return (0, 0);
        s = start;
        e = len - start < limit ? len : start + limit;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(ILaunchDeclarations).interfaceId;
    }
}
