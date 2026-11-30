// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {Consent, Line, AgentRecord} from "./MiraiTypes.sol";
import {IMiraiPool} from "./interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "./interfaces/IIdentityRegistry.sol";
import {SponsorBase} from "./base/SponsorBase.sol";

interface IInviteBond {
    function hasBond(uint256 agentId) external view returns (bool);
}

interface IScoreLens {
    function score(uint256 agentId) external view returns (uint256);
}

/// @title TreasurySponsor
/// @notice The protocol treasury as a root sponsor. Anyone can send it USDG and call sweep(), which
///         stakes it all under the treasury's own identity. From that stake it gives invited, bonded
///         agents a small first line, raises good agents once, and reclaims idle lines.
contract TreasurySponsor is SponsorBase, EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant BPS = 10_000;
    uint256 public constant EPOCH = 7 days;

    /// @notice EIP-712 typehash of an invite signed by the invite signer.
    bytes32 public constant INVITE_TYPEHASH = keccak256("Invite(uint256 agentId,address owner,uint256 expiry)");

    struct TreasuryParams {
        uint64 firstLineAmount; // $5
        uint64 raiseAmount; // line after a raise, $25
        uint64 epochCap; // new first lines per 7-day epoch, 1,000 USDG
        uint64 raiseEpochCap; // raise volume per 7-day epoch, 500 USDG
        uint16 reserveBps; // share of a sweep sent to the pool reserve (0)
        uint8 maxFirstLinesPerOwner; // 2
        uint8 raiseMinQualified; // 3
        uint32 raiseMinAge; // 14 days since the first line
        uint32 idlePeriod; // 30 days
        uint32 raiseMinScore; // 100
    }

    /// @notice Invite bond contract.
    IInviteBond public bond;
    /// @notice Lens used for the raise score check.
    IScoreLens public lens;
    /// @notice Key that signs invites.
    address public inviteSigner;

    TreasuryParams internal _tp;

    /// @notice True once an agent got its (one) first line from the treasury.
    mapping(uint256 => bool) public firstLineUsed;
    /// @notice First lines per owner address.
    mapping(address => uint256) public firstLinesByOwner;
    /// @notice When the treasury opened the agent's first line.
    mapping(uint256 => uint256) public lineOpenedAt;
    /// @notice Last time the treasury touched the agent's line (open or raise).
    mapping(uint256 => uint256) public lineTouchedAt;
    /// @notice True once the agent was raised.
    mapping(uint256 => bool) public raised;
    /// @notice New first-line volume per epoch.
    mapping(uint256 => uint256) public epochUsed;
    /// @notice Raise volume per epoch.
    mapping(uint256 => uint256) public raiseEpochUsed;

    event Swept(uint256 amount, uint256 toReserve, uint256 staked);
    event FirstLineOpened(uint256 indexed agentId, address indexed owner, uint256 amount, uint256 epoch);
    event LineRaised(uint256 indexed agentId, uint256 added, uint256 newLine);
    event LineReclaimed(uint256 indexed agentId, uint256 amount);
    event FeesCollected(uint256 amount);
    event InviteSignerSet(address signer);
    event TreasuryParamsUpdated();
    event BondSet(address bond);
    event LensSet(address lens);

    error NothingToSweep();
    error AlreadyHadFirstLine();
    error InviteExpired();
    error BadInvite();
    error NoBond();
    error OwnerLimit();
    error EpochCapReached();
    error NotTreasuryLine();
    error AlreadyRaised();
    error NotEligible();
    error NotIdle();
    error InvalidParams();

    constructor(
        IMiraiPool pool_,
        IERC20 usdg_,
        IIdentityRegistry registry_,
        IInviteBond bond_,
        IScoreLens lens_,
        address inviteSigner_,
        address owner_
    ) SponsorBase(pool_, usdg_, registry_, owner_) EIP712("MiraiTreasury", "1") {
        if (address(bond_) == address(0) || address(lens_) == address(0) || inviteSigner_ == address(0)) {
            revert ZeroAddress();
        }
        bond = bond_;
        lens = lens_;
        inviteSigner = inviteSigner_;
        _tp = TreasuryParams({
            firstLineAmount: 5e6,
            raiseAmount: 25e6,
            epochCap: 1_000e6,
            raiseEpochCap: 500e6,
            reserveBps: 0,
            maxFirstLinesPerOwner: 2,
            raiseMinQualified: 3,
            raiseMinAge: 14 days,
            idlePeriod: 30 days,
            raiseMinScore: 100
        });
    }

    // ---------------------------------------------------------------------------------------------
    // Funding
    // ---------------------------------------------------------------------------------------------

    /// @notice Stake the treasury's whole USDG balance into the pool (reserveBps of it to the reserve).
    ///         Anyone can call.
    function sweep() external nonReentrant {
        if (!_sweep()) revert NothingToSweep();
    }

    /// @notice Claim the treasury's sponsor fees and restake them. Anyone can call.
    function collect() external nonReentrant {
        uint256 amount = _pullSponsorFees();
        _sweep();
        emit FeesCollected(amount);
    }

    // ---------------------------------------------------------------------------------------------
    // Lines
    // ---------------------------------------------------------------------------------------------

    /// @notice Open an agent's first line: a posted bond, an invite from the invite signer bound to
    ///         the agent's current owner, and the owner's consent naming the treasury. Anyone can call.
    /// @param expiry invite expiry (unix seconds)
    /// @param invite EIP-712 signature of Invite(agentId, owner, expiry) by inviteSigner
    function firstLine(
        uint256 agentId,
        uint64 expiry,
        bytes calldata invite,
        Consent calldata c,
        bytes calldata consentSig
    ) external nonReentrant {
        _requireSponsorId();
        TreasuryParams memory tp = _tp;
        if (firstLineUsed[agentId]) revert AlreadyHadFirstLine();
        if (block.timestamp > expiry) revert InviteExpired();
        address agentOwner = registry.ownerOf(agentId);
        if (!SignatureChecker.isValidSignatureNow(inviteSigner, hashInvite(agentId, agentOwner, expiry), invite)) {
            revert BadInvite();
        }
        if (!bond.hasBond(agentId)) revert NoBond();
        if (firstLinesByOwner[agentOwner] >= tp.maxFirstLinesPerOwner) revert OwnerLimit();
        uint256 epoch = block.timestamp / EPOCH;
        if (epochUsed[epoch] + tp.firstLineAmount > tp.epochCap) revert EpochCapReached();

        firstLineUsed[agentId] = true;
        firstLinesByOwner[agentOwner] += 1;
        lineOpenedAt[agentId] = block.timestamp;
        lineTouchedAt[agentId] = block.timestamp;
        epochUsed[epoch] += tp.firstLineAmount;

        pool.vouchWithConsent(sponsorId, agentId, tp.firstLineAmount, 0, c, consentSig);
        emit FirstLineOpened(agentId, agentOwner, tp.firstLineAmount, epoch);
    }

    /// @notice Raise a treasury line to raiseAmount once: raiseMinQualified qualified repaid loans,
    ///         raiseMinAge since the first line, and a score of at least raiseMinScore. Anyone can call.
    function raise(uint256 agentId) external nonReentrant {
        TreasuryParams memory tp = _tp;
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l) || lineOpenedAt[agentId] == 0) revert NotTreasuryLine();
        if (raised[agentId]) revert AlreadyRaised();
        AgentRecord memory r = pool.agentRecord(agentId);
        if (
            r.qualifiedRepaid < tp.raiseMinQualified || block.timestamp < lineOpenedAt[agentId] + tp.raiseMinAge
                || lens.score(agentId) < tp.raiseMinScore || l.delegatedIn >= tp.raiseAmount
        ) revert NotEligible();
        uint256 added = tp.raiseAmount - l.delegatedIn;
        uint256 epoch = block.timestamp / EPOCH;
        if (raiseEpochUsed[epoch] + added > tp.raiseEpochCap) revert EpochCapReached();

        raised[agentId] = true;
        raiseEpochUsed[epoch] += added;
        lineTouchedAt[agentId] = block.timestamp;
        pool.vouch(sponsorId, agentId, added);
        emit LineRaised(agentId, added, tp.raiseAmount);
    }

    /// @notice Take back a treasury line that has been idle for idlePeriod with no loan open
    ///         (immediately if the agent defaulted). Anyone can call.
    function reclaim(uint256 agentId) external nonReentrant {
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l)) revert NotTreasuryLine();
        if (l.principalOut != 0) revert LoanOpen();
        AgentRecord memory r = pool.agentRecord(agentId);
        uint256 last = Math.max(lineTouchedAt[agentId], r.lastRepaidAt);
        if (!r.defaulted && block.timestamp < last + _tp.idlePeriod) revert NotIdle();
        pool.unvouch(agentId, l.delegatedIn);
        emit LineReclaimed(agentId, l.delegatedIn);
    }

    // ---------------------------------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------------------------------

    function setInviteSigner(address signer) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        inviteSigner = signer;
        emit InviteSignerSet(signer);
    }

    function setTreasuryParams(TreasuryParams calldata tp) external onlyOwner {
        if (
            tp.firstLineAmount == 0 || tp.raiseAmount < tp.firstLineAmount || tp.raiseAmount > 500e6
                || tp.reserveBps > BPS || tp.maxFirstLinesPerOwner == 0 || tp.idlePeriod < 1 days
        ) revert InvalidParams();
        _tp = tp;
        emit TreasuryParamsUpdated();
    }

    function setBond(IInviteBond bond_) external onlyOwner {
        if (address(bond_) == address(0)) revert ZeroAddress();
        bond = bond_;
        emit BondSet(address(bond_));
    }

    function setLens(IScoreLens lens_) external onlyOwner {
        if (address(lens_) == address(0)) revert ZeroAddress();
        lens = lens_;
        emit LensSet(address(lens_));
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function treasuryParams() external view returns (TreasuryParams memory) {
        return _tp;
    }

    /// @notice EIP-712 digest of an invite.
    function hashInvite(uint256 agentId, address agentOwner, uint256 expiry) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(INVITE_TYPEHASH, agentId, agentOwner, expiry)));
    }

    // solhint-disable-next-line func-name-mixedcase
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @notice Current epoch index and the room left for first lines and raises.
    function epochRoom() external view returns (uint256 epoch, uint256 firstLineRoom, uint256 raiseRoom) {
        epoch = block.timestamp / EPOCH;
        uint256 used = epochUsed[epoch];
        uint256 rUsed = raiseEpochUsed[epoch];
        firstLineRoom = used >= _tp.epochCap ? 0 : _tp.epochCap - used;
        raiseRoom = rUsed >= _tp.raiseEpochCap ? 0 : _tp.raiseEpochCap - rUsed;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _sweep() internal returns (bool) {
        uint256 bal = usdg.balanceOf(address(this));
        if (bal == 0) return false;
        uint256 toReserve = bal * _tp.reserveBps / BPS;
        if (toReserve != 0) {
            usdg.forceApprove(address(pool), toReserve);
            pool.fundReserve(toReserve);
        }
        uint256 staked = bal - toReserve;
        if (staked != 0) _stake(staked);
        emit Swept(bal, toReserve, staked);
        return true;
    }
}
