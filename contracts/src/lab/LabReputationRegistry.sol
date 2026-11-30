// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IIdentity8004} from "./interfaces/IERC8004.sol";

/// @title MIRAI Lab reputation registry
/// @notice A small ERC-8004 style reputation registry for chains where the lab brings its own. Anyone but an agent's
///         owner or its approved operators can give it feedback; entries are numbered from 1 per (agent, client).
///         ERC-8458 income statements and ERC-8466 credit statements are posted here as ordinary feedback.
contract LabReputationRegistry {
    struct Feedback {
        int128 value;
        uint8 valueDecimals;
        bool isRevoked;
        string tag1;
        string tag2;
    }

    address private immutable _identity;
    mapping(uint256 => mapping(address => Feedback[])) private _feedback;
    mapping(uint256 => address[]) private _clients;
    mapping(uint256 => mapping(address => bool)) private _isClient;

    event NewFeedback(
        uint256 indexed agentId,
        address indexed clientAddress,
        uint64 feedbackIndex,
        int128 value,
        uint8 valueDecimals,
        string indexed indexedTag1,
        string tag1,
        string tag2,
        string endpoint,
        string feedbackURI,
        bytes32 feedbackHash
    );
    event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex);

    error LabSelfFeedback();
    error LabTooManyDecimals();
    error LabNoSuchFeedback();

    constructor(address identityRegistry_) {
        _identity = identityRegistry_;
    }

    function getIdentityRegistry() external view returns (address) {
        return _identity;
    }

    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string memory tag1,
        string memory tag2,
        string memory endpoint,
        string memory feedbackURI,
        bytes32 feedbackHash
    ) external {
        if (valueDecimals > 18) revert LabTooManyDecimals();
        _checkClient(agentId);
        uint64 index = _store(agentId, value, valueDecimals, tag1, tag2);
        emit NewFeedback(agentId, msg.sender, index, value, valueDecimals, tag1, tag1, tag2, endpoint, feedbackURI, feedbackHash);
    }

    function _checkClient(uint256 agentId) private {
        IIdentity8004 id = IIdentity8004(_identity);
        address owner = id.ownerOf(agentId); // reverts for an agent that does not exist
        if (msg.sender == owner || id.isApprovedForAll(owner, msg.sender) || id.getApproved(agentId) == msg.sender) revert LabSelfFeedback();
        if (!_isClient[agentId][msg.sender]) {
            _isClient[agentId][msg.sender] = true;
            _clients[agentId].push(msg.sender);
        }
    }

    function _store(uint256 agentId, int128 value, uint8 valueDecimals, string memory tag1, string memory tag2) private returns (uint64) {
        Feedback[] storage list = _feedback[agentId][msg.sender];
        list.push(Feedback(value, valueDecimals, false, tag1, tag2));
        return uint64(list.length);
    }

    function revokeFeedback(uint256 agentId, uint64 feedbackIndex) external {
        Feedback[] storage list = _feedback[agentId][msg.sender];
        if (feedbackIndex == 0 || feedbackIndex > list.length) revert LabNoSuchFeedback();
        list[feedbackIndex - 1].isRevoked = true;
        emit FeedbackRevoked(agentId, msg.sender, feedbackIndex);
    }

    function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex)
        external
        view
        returns (int128 value, uint8 valueDecimals, string memory tag1, string memory tag2, bool isRevoked)
    {
        Feedback[] storage list = _feedback[agentId][clientAddress];
        if (feedbackIndex == 0 || feedbackIndex > list.length) revert LabNoSuchFeedback();
        Feedback storage f = list[feedbackIndex - 1];
        return (f.value, f.valueDecimals, f.tag1, f.tag2, f.isRevoked);
    }

    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64) {
        return uint64(_feedback[agentId][clientAddress].length);
    }

    function getClients(uint256 agentId) external view returns (address[] memory) {
        return _clients[agentId];
    }

    /// @notice Mean of the matching entries (not revoked), each scaled to 18 decimals. Empty tags match any tag.
    function getSummary(uint256 agentId, address[] memory clientAddresses, string memory tag1, string memory tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)
    {
        bytes32 t1 = bytes(tag1).length == 0 ? bytes32(0) : keccak256(bytes(tag1));
        bytes32 t2 = bytes(tag2).length == 0 ? bytes32(0) : keccak256(bytes(tag2));
        int256 sum;
        for (uint256 c; c < clientAddresses.length; ++c) {
            (int256 part, uint64 n) = _sumClient(_feedback[agentId][clientAddresses[c]], t1, t2);
            sum += part;
            count += n;
        }
        if (count != 0) summaryValue = int128(sum / int256(uint256(count)));
        summaryValueDecimals = 18;
    }

    function _sumClient(Feedback[] storage list, bytes32 t1, bytes32 t2) private view returns (int256 sum, uint64 n) {
        for (uint256 i; i < list.length; ++i) {
            Feedback storage f = list[i];
            if (f.isRevoked) continue;
            if (t1 != bytes32(0) && keccak256(bytes(f.tag1)) != t1) continue;
            if (t2 != bytes32(0) && keccak256(bytes(f.tag2)) != t2) continue;
            sum += int256(f.value) * int256(10 ** (18 - f.valueDecimals));
            ++n;
        }
    }
}
