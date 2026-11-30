// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IAgentDefaultRegistry} from "./interfaces/IAgentDefaultRegistry.sol";

/// @title MIRAI Lab default registry
/// @notice ERC-8461: lenders record defaults of agents (with the owner the loan named), may cure or, within the void
///         window, void them, and anyone counts an agent's or an owner's records under the primaries they trust. Counts
///         read only the records stored under the listed primaries.
contract LabDefaultRegistry is IAgentDefaultRegistry, IERC165 {
    uint256 public constant MAX_TRUSTED = 32;

    address private immutable _identity;
    uint64 private immutable _voidWindow;

    DefaultRecord[] private _records;
    mapping(address => address) private _primaryOf;
    mapping(address => address) public proposedPrimary;
    mapping(address => mapping(bytes32 => uint256)) public liveRecordOf;
    mapping(address => mapping(uint256 => uint256[])) private _byPrimaryAgent;
    mapping(address => mapping(address => uint256[])) private _byPrimaryOwner;
    mapping(uint256 => uint256[]) private _byAgent;
    mapping(address => uint256[]) private _byOwner;

    error LabZeroOwner();
    error LabZeroPrincipal();
    error LabZeroLoanRef();
    error LabDuplicateLoanRef(uint256 recordId);
    error LabNotProposed();
    error LabNotPrimary();
    error LabNoSuchRecord(uint256 recordId);
    error LabNotReporterOrPrimary();
    error LabAlreadyCured();
    error LabAlreadyVoided();
    error LabVoidWindowOver();
    error LabTooManyTrusted();

    constructor(address identityRegistry_, uint64 voidWindow_) {
        _identity = identityRegistry_;
        _voidWindow = voidWindow_;
    }

    function identityRegistry() external view returns (address) {
        return _identity;
    }

    function voidWindow() external view returns (uint64) {
        return _voidWindow;
    }

    function recordCount() external view returns (uint256) {
        return _records.length;
    }

    // ── primaries ──

    function primaryOf(address reporter) public view returns (address) {
        address p = _primaryOf[reporter];
        return p == address(0) ? reporter : p;
    }

    function setPrimary(address primary) external {
        if (primary == address(0) || primary == msg.sender) {
            delete _primaryOf[msg.sender];
            delete proposedPrimary[msg.sender];
            emit PrimarySet(msg.sender, msg.sender);
        } else {
            proposedPrimary[msg.sender] = primary;
            emit PrimaryProposed(msg.sender, primary);
        }
    }

    function acceptPrimary(address reporter) external {
        if (proposedPrimary[reporter] != msg.sender || msg.sender == address(0)) revert LabNotProposed();
        _primaryOf[reporter] = msg.sender;
        delete proposedPrimary[reporter];
        emit PrimarySet(reporter, msg.sender);
    }

    function dropReporter(address reporter) external {
        if (primaryOf(reporter) != msg.sender) revert LabNotPrimary();
        delete _primaryOf[reporter];
        emit PrimarySet(reporter, reporter);
    }

    // ── records ──

    function recordDefault(uint256 agentId, address owner, address asset, uint256 principal, bytes32 loanRef) external returns (uint256 recordId) {
        if (owner == address(0)) revert LabZeroOwner();
        if (principal == 0) revert LabZeroPrincipal();
        if (loanRef == bytes32(0)) revert LabZeroLoanRef();
        address primary = primaryOf(msg.sender);
        uint256 live = liveRecordOf[primary][loanRef];
        if (live != 0) revert LabDuplicateLoanRef(live);
        _records.push(DefaultRecord(msg.sender, primary, agentId, owner, asset, principal, loanRef, uint64(block.timestamp), 0, 0, 0));
        recordId = _records.length;
        liveRecordOf[primary][loanRef] = recordId;
        _byPrimaryAgent[primary][agentId].push(recordId);
        _byPrimaryOwner[primary][owner].push(recordId);
        _byAgent[agentId].push(recordId);
        _byOwner[owner].push(recordId);
        emit DefaultRecorded(recordId, msg.sender, agentId, primary, owner, asset, principal, loanRef);
    }

    function recordCure(uint256 recordId, uint256 recovered) external {
        DefaultRecord storage r = _editable(recordId);
        r.curedAt = uint64(block.timestamp);
        r.recovered = recovered;
        emit DefaultCureRecorded(recordId, r.reporter, recovered);
    }

    function voidRecord(uint256 recordId) external {
        DefaultRecord storage r = _editable(recordId);
        if (r.recordedAt + _voidWindow <= block.timestamp) revert LabVoidWindowOver();
        r.voidedAt = uint64(block.timestamp);
        delete liveRecordOf[r.primary][r.loanRef];
        emit DefaultVoided(recordId, msg.sender);
    }

    function _editable(uint256 recordId) private view returns (DefaultRecord storage r) {
        if (recordId == 0 || recordId > _records.length) revert LabNoSuchRecord(recordId);
        r = _records[recordId - 1];
        if (msg.sender != r.reporter && msg.sender != r.primary) revert LabNotReporterOrPrimary();
        if (r.curedAt != 0) revert LabAlreadyCured();
        if (r.voidedAt != 0) revert LabAlreadyVoided();
    }

    function getRecord(uint256 recordId) external view returns (DefaultRecord memory) {
        if (recordId == 0 || recordId > _records.length) revert LabNoSuchRecord(recordId);
        return _records[recordId - 1];
    }

    // ── counting ──

    function agentDefaults(uint256 agentId, address[] calldata trustedPrimaries) external view returns (uint256 open, uint256 cured, uint256 provisional) {
        address[] memory list = _unique(trustedPrimaries);
        for (uint256 i; i < list.length; ++i) {
            (uint256 o, uint256 c, uint256 p) = _count(_byPrimaryAgent[list[i]][agentId]);
            open += o;
            cured += c;
            provisional += p;
        }
    }

    function ownerDefaults(address owner, address[] calldata trustedPrimaries) external view returns (uint256 open, uint256 cured, uint256 provisional) {
        address[] memory list = _unique(trustedPrimaries);
        for (uint256 i; i < list.length; ++i) {
            (uint256 o, uint256 c, uint256 p) = _count(_byPrimaryOwner[list[i]][owner]);
            open += o;
            cured += c;
            provisional += p;
        }
    }

    function _count(uint256[] storage ids) private view returns (uint256 open, uint256 cured, uint256 provisional) {
        for (uint256 i; i < ids.length; ++i) {
            DefaultRecord storage r = _records[ids[i] - 1];
            if (r.voidedAt != 0) continue;
            if (r.curedAt != 0) ++cured;
            else if (r.recordedAt + _voidWindow > block.timestamp) ++provisional;
            else ++open;
        }
    }

    function _unique(address[] calldata list) private pure returns (address[] memory out) {
        if (list.length > MAX_TRUSTED) revert LabTooManyTrusted();
        out = new address[](list.length);
        uint256 n;
        for (uint256 i; i < list.length; ++i) {
            bool seen;
            for (uint256 j; j < n; ++j) {
                if (out[j] == list[i]) {
                    seen = true;
                    break;
                }
            }
            if (!seen) out[n++] = list[i];
        }
        assembly ("memory-safe") {
            mstore(out, n)
        }
    }

    // ── listing ──

    function recordsOfAgent(uint256 agentId, uint256 start, uint256 limit) external view returns (uint256[] memory) {
        return _page(_byAgent[agentId], start, limit);
    }

    function recordsOfOwner(address owner, uint256 start, uint256 limit) external view returns (uint256[] memory) {
        return _page(_byOwner[owner], start, limit);
    }

    function _page(uint256[] storage ids, uint256 start, uint256 limit) private view returns (uint256[] memory out) {
        if (start >= ids.length) return new uint256[](0);
        uint256 end = ids.length - start < limit ? ids.length : start + limit;
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; ++i) out[i - start] = ids[i];
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IAgentDefaultRegistry).interfaceId;
    }
}
