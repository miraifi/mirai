// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ILaunchDirectoryViews} from "./interfaces/ILaunchDeclarations.sol";

/// @title MIRAI Lab launch directory
/// @notice The part of an ERC-8376 launch directory the lab needs: an escrow lists a launch (token, deployer, venue)
///         and gets its launch id, keccak256(abi.encode(chainId, escrow, token, deployer, nonce)); anyone reads a
///         launch's venue, token and deployer, and the launches of a token or a deployer. It does not implement
///         ERC-8376's detectors, signals or bonds.
contract LabLaunchDirectory is ILaunchDirectoryViews {
    struct Launch {
        address escrow;
        address venue;
        address token;
        address deployer;
        uint64 listedAt;
    }

    mapping(bytes32 => Launch) private _launches;
    mapping(bytes32 => uint256) private _nonces;
    mapping(address => bytes32[]) private _byToken;
    mapping(address => bytes32[]) private _byDeployer;

    event LaunchListed(bytes32 indexed launchId, address indexed token, address indexed deployer, address escrow, address venue);

    error LabZeroAddress();

    function launchIdFor(address escrow, address token, address deployer, uint256 nonce) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, escrow, token, deployer, nonce));
    }

    function nextNonce(address escrow, address token, address deployer) public view returns (uint256) {
        return _nonces[keccak256(abi.encode(escrow, token, deployer))];
    }

    /// @notice The caller is the escrow of the launch it lists.
    function list(address token, address deployer, address venue) external returns (bytes32 launchId) {
        if (token == address(0) || deployer == address(0) || venue == address(0)) revert LabZeroAddress();
        bytes32 k = keccak256(abi.encode(msg.sender, token, deployer));
        launchId = launchIdFor(msg.sender, token, deployer, _nonces[k]++);
        _launches[launchId] = Launch(msg.sender, venue, token, deployer, uint64(block.timestamp));
        _byToken[token].push(launchId);
        _byDeployer[deployer].push(launchId);
        emit LaunchListed(launchId, token, deployer, msg.sender, venue);
    }

    function venueOf(bytes32 launchId) external view returns (address) {
        return _launches[launchId].venue;
    }

    function tokenOf(bytes32 launchId) external view returns (address) {
        return _launches[launchId].token;
    }

    function deployerOf(bytes32 launchId) external view returns (address) {
        return _launches[launchId].deployer;
    }

    function escrowOf(bytes32 launchId) external view returns (address) {
        return _launches[launchId].escrow;
    }

    function launchesOf(address token) external view returns (bytes32[] memory) {
        return _byToken[token];
    }

    function launchesBy(address deployer) external view returns (bytes32[] memory) {
        return _byDeployer[deployer];
    }
}
