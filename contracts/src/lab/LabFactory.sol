// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {LabCreditLine} from "./LabCreditLine.sol";
import {LabCreditBacker} from "./LabCreditBacker.sol";
import {LabRepayFirstPayee} from "./LabRepayFirstPayee.sol";
import {LabCreditMatchedLiquidity} from "./LabCreditMatchedLiquidity.sol";
import {LabRangePositions} from "./LabRange.sol";
import {LabBaseToken, LabPriceFeed, LabTradingStatus} from "./LabMarket.sol";

/// @title MIRAI Lab factory
/// @notice Makes the contracts a lab visitor owns: a credit line (ERC-8460/8467), a backer (ERC-8467), a payee for an
///         agent (ERC-8464), a credit-matched liquidity escrow (ERC-8465), and a mock market for it (base token,
///         price feed, trading status and range pool). Each is a minimal clone of a fixed implementation, or a small
///         contract, and is remembered here so the lab can tell its own contracts from others.
contract LabFactory {
    uint8 public constant KIND_LINE = 1;
    uint8 public constant KIND_BACKER = 2;
    uint8 public constant KIND_PAYEE = 3;
    uint8 public constant KIND_CML = 4;
    uint8 public constant KIND_BASE = 5;
    uint8 public constant KIND_FEED = 6;
    uint8 public constant KIND_STATUS = 7;
    uint8 public constant KIND_POOL = 8;

    address public immutable lineImpl;
    address public immutable backerImpl;
    address public immutable payeeImpl;
    address public immutable cmlImpl;
    address public immutable identityRegistry;
    address public immutable asset;
    address public immutable defaultRegistry;
    address public immutable positions;

    mapping(address => uint8) public kindOf;
    mapping(address => address) public makerOf;
    mapping(address => address[]) private _made;
    mapping(uint256 => address) public payeeOfAgent;

    event Made(address indexed maker, address indexed instance, uint8 indexed kind);
    event MarketMade(address indexed maker, address base, address feed, address status, address pool);

    constructor(
        address lineImpl_,
        address backerImpl_,
        address payeeImpl_,
        address cmlImpl_,
        address identityRegistry_,
        address asset_,
        address defaultRegistry_,
        address positions_
    ) {
        lineImpl = lineImpl_;
        backerImpl = backerImpl_;
        payeeImpl = payeeImpl_;
        cmlImpl = cmlImpl_;
        identityRegistry = identityRegistry_;
        asset = asset_;
        defaultRegistry = defaultRegistry_;
        positions = positions_;
    }

    function createLine(uint16 feeBpsPer30Days, uint32 graceSeconds, uint32 maxTerm) external returns (address line) {
        line = Clones.clone(lineImpl);
        LabCreditLine(line).initialize(msg.sender, identityRegistry, asset, defaultRegistry, feeBpsPer30Days, graceSeconds, maxTerm);
        _record(line, KIND_LINE);
    }

    function createBacker(uint256 maxLoan, uint64 maxTerm) external returns (address backer) {
        backer = Clones.clone(backerImpl);
        LabCreditBacker(backer).initialize(msg.sender, asset, maxLoan, maxTerm);
        _record(backer, KIND_BACKER);
    }

    function createPayee(uint256 agentId) external returns (address payee) {
        payee = Clones.clone(payeeImpl);
        LabRepayFirstPayee(payee).initialize(identityRegistry, agentId);
        payeeOfAgent[agentId] = payee;
        _record(payee, KIND_PAYEE);
    }

    function createCml(address lenderFallback, LabCreditMatchedLiquidity.Terms calldata terms) external returns (address cml) {
        cml = Clones.clone(cmlImpl);
        LabCreditMatchedLiquidity(cml).initialize(msg.sender, asset, identityRegistry, positions, lenderFallback, terms);
        _record(cml, KIND_CML);
    }

    /// @notice A mock market for ERC-8465: a base token (1,000,000 to the caller), a feed and a trading status the
    ///         caller sets, and a range pool of the base against the lab dollar.
    function createMarket(string calldata name, string calldata symbol, int256 answer)
        external
        returns (address base, address feed, address status, address pool)
    {
        base = address(new LabBaseToken(name, symbol, msg.sender));
        feed = address(new LabPriceFeed(msg.sender, answer));
        status = address(new LabTradingStatus(msg.sender));
        pool = LabRangePositions(positions).createPool(base, asset);
        _record(base, KIND_BASE);
        _record(feed, KIND_FEED);
        _record(status, KIND_STATUS);
        _record(pool, KIND_POOL);
        emit MarketMade(msg.sender, base, feed, status, pool);
    }

    function madeHere(address a) external view returns (bool) {
        return kindOf[a] != 0;
    }

    function madeBy(address maker) external view returns (address[] memory) {
        return _made[maker];
    }

    function _record(address instance, uint8 kind) private {
        kindOf[instance] = kind;
        makerOf[instance] = msg.sender;
        _made[msg.sender].push(instance);
        emit Made(msg.sender, instance, kind);
    }
}
