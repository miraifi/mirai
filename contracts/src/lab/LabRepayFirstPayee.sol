// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IRepayFirstPayee, IRepayFirstCreditor} from "./interfaces/IRepayFirst.sol";
import {IIdentity8004} from "./interfaces/IERC8004.sol";
import {LabCalls} from "./LabCalls.sol";

/// @title MIRAI Lab repay-first payee
/// @notice ERC-8464: an agent's revenue address. A sweep pays each creditor what it says it is owed, most senior first
///         and up to the share it agreed to, keeps what a creditor did not take in reserve for it, and forwards the rest
///         to the agent's owner or the address the owner chose. The owner cannot remove a creditor that has a claim.
///         Made per agent through the lab factory. The optional ERC-8183 provider and ERC-7254 holder parts are not
///         implemented here.
contract LabRepayFirstPayee is IRepayFirstPayee, IERC165, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_CREDITORS = 8;
    uint256 public constant OWED_GAS = 100_000;
    uint256 public constant COLLECT_GAS = 300_000;
    uint256 public constant CLAIM_GAS = 100_000;
    uint256 public constant OWNER_GAS = 100_000;

    bool private _initialized;
    address private _registry;
    uint256 private _agentId;
    address[] private _creditors;
    mapping(address => uint16) private _share;
    mapping(address => uint256) private _epoch;
    mapping(bytes32 => uint256) private _reserve;
    address private _beneficiary;
    address private _beneficiarySetBy;

    event PayeeInitialized(address indexed registry, uint256 indexed agentId);

    error LabAlreadyInitialized();
    error LabNotOwner();
    error LabZeroAddress();
    error LabAlreadyCreditor();
    error LabNotCreditor();
    error LabBadShare();
    error LabTooManyCreditors();
    error LabCreditorHasClaim();

    constructor() {
        _initialized = true;
    }

    function initialize(address registry_, uint256 agentId_) external {
        if (_initialized) revert LabAlreadyInitialized();
        if (registry_ == address(0)) revert LabZeroAddress();
        _initialized = true;
        _registry = registry_;
        _agentId = agentId_;
        emit PayeeInitialized(registry_, agentId_);
    }

    // ── views ──

    function identityRegistry() external view returns (address) {
        return _registry;
    }

    function agentId() external view returns (uint256) {
        return _agentId;
    }

    /// @notice The identity's owner, or zero when the registry cannot name one (a burned identity). The read has a
    ///         fixed gas allowance and reverts without it, so nobody can make it read "no owner" by starving it of gas.
    function owner() public view returns (address) {
        (bool ok, uint256 word, uint256 size) = LabCalls.staticLimited(_registry, abi.encodeCall(IIdentity8004.ownerOf, (_agentId)), OWNER_GAS);
        return ok && size == 32 ? address(uint160(word)) : address(0);
    }

    function beneficiary() public view returns (address) {
        address o = owner();
        if (o == address(0)) return _beneficiary;
        if (_beneficiary != address(0) && _beneficiarySetBy == o) return _beneficiary;
        return o;
    }

    function creditors() external view returns (address[] memory) {
        return _creditors;
    }

    function maxShareBps(address creditor) external view returns (uint16) {
        return _share[creditor];
    }

    function reserved(address creditor, address token) public view returns (uint256) {
        if (_share[creditor] == 0) return 0;
        return _reserve[_key(creditor, token)];
    }

    // ── owner ──

    modifier onlyOwner() {
        if (msg.sender != owner() || msg.sender == address(0)) revert LabNotOwner();
        _;
    }

    function addCreditor(address creditor, uint16 maxShareBps_) external onlyOwner {
        if (creditor == address(0)) revert LabZeroAddress();
        if (_share[creditor] != 0) revert LabAlreadyCreditor();
        if (maxShareBps_ == 0 || maxShareBps_ > 10_000) revert LabBadShare();
        if (_creditors.length >= MAX_CREDITORS) revert LabTooManyCreditors();
        _creditors.push(creditor);
        _share[creditor] = maxShareBps_;
        emit CreditorAdded(creditor, maxShareBps_);
    }

    function removeCreditor(address creditor) external {
        if (_share[creditor] == 0) revert LabNotCreditor();
        if (msg.sender != creditor) {
            if (msg.sender != owner() || msg.sender == address(0)) revert LabNotOwner();
            (bool ok, uint256 word, uint256 size) =
                LabCalls.staticLimited(creditor, abi.encodeCall(IRepayFirstCreditor.hasClaim, (_agentId)), CLAIM_GAS);
            if (!ok || size != 32 || word != 0) revert LabCreditorHasClaim();
        }
        uint256 n = _creditors.length;
        for (uint256 i; i < n; ++i) {
            if (_creditors[i] == creditor) {
                for (uint256 j = i; j + 1 < n; ++j) _creditors[j] = _creditors[j + 1];
                _creditors.pop();
                break;
            }
        }
        delete _share[creditor];
        ++_epoch[creditor];
        emit CreditorRemoved(creditor);
    }

    function setBeneficiary(address beneficiary_) external onlyOwner {
        _beneficiary = beneficiary_;
        _beneficiarySetBy = msg.sender;
        emit BeneficiarySet(beneficiary_);
    }

    // ── sweep ──

    struct Slot {
        address creditor;
        uint256 owed;
        uint256 res;
        uint256 stored;
    }

    function sweep(address token) external nonReentrant returns (uint256 toCreditors, uint256 forwarded) {
        (Slot[] memory slots, uint256 sumRes) = _slots(token);
        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 b = bal > sumRes ? bal - sumRes : 0;
        uint256 remain = b;
        for (uint256 i; i < slots.length; ++i) {
            Slot memory s = slots[i];
            uint256 give = s.owed > s.res ? s.owed - s.res : 0;
            uint256 cap = (b * _share[s.creditor]) / 10_000;
            if (cap < give) give = cap;
            if (remain < give) give = remain;
            remain -= give;
            toCreditors += _offer(token, s, s.res + give);
        }
        address ben = beneficiary();
        if (ben != address(0) && remain != 0) {
            IERC20(token).safeTransfer(ben, remain);
            forwarded = remain;
        }
        emit Swept(token, toCreditors, forwarded);
    }

    /// @dev Each creditor's owed amount (zero when the read fails) and its reserve lowered to that.
    function _slots(address token) private view returns (Slot[] memory slots, uint256 sumRes) {
        uint256 n = _creditors.length;
        slots = new Slot[](n);
        for (uint256 i; i < n; ++i) {
            address c = _creditors[i];
            (bool ok, uint256 word, uint256 size) = LabCalls.staticLimited(c, abi.encodeCall(IRepayFirstCreditor.amountOwed, (_agentId, token)), OWED_GAS);
            uint256 owed = ok && size == 32 ? word : 0;
            uint256 stored = _reserve[_key(c, token)];
            uint256 res = stored < owed ? stored : owed;
            slots[i] = Slot(c, owed, res, stored);
            sumRes += res;
        }
    }

    /// @dev Offers exactly `offer` to a creditor, counts what left this payee, and keeps the rest in its reserve.
    function _offer(address token, Slot memory s, uint256 offer) private returns (uint256 paid) {
        if (offer != 0) {
            IERC20(token).forceApprove(s.creditor, offer);
            uint256 before = IERC20(token).balanceOf(address(this));
            LabCalls.callLimited(s.creditor, abi.encodeCall(IRepayFirstCreditor.collect, (_agentId, token, offer)), COLLECT_GAS);
            uint256 afterBal = IERC20(token).balanceOf(address(this));
            IERC20(token).forceApprove(s.creditor, 0);
            paid = before > afterBal ? before - afterBal : 0;
            if (paid > offer) paid = offer;
        }
        uint256 newRes = offer - paid;
        if (newRes != s.stored) {
            _reserve[_key(s.creditor, token)] = newRes;
            emit Reserved(s.creditor, token, newRes);
        }
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IRepayFirstPayee).interfaceId;
    }

    function _key(address creditor, address token) private view returns (bytes32) {
        return keccak256(abi.encode(creditor, _epoch[creditor], token));
    }
}
