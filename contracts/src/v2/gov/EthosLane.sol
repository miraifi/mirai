// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {Consent, LoanStatus, Loan, Line, AgentRecord} from "../../MiraiTypes.sol";
import {IMiraiPool} from "../../interfaces/IMiraiPool.sol";
import {IIdentityRegistry} from "../../interfaces/IIdentityRegistry.sol";
import {ISponsorHook} from "../../interfaces/ISponsorHook.sol";
import {SponsorBase} from "../../base/SponsorBase.sol";
import {GuardianPause} from "./GuardianPause.sol";
import {DefaultBreaker} from "./base/DefaultBreaker.sol";

/// @title EthosLane
/// @notice A root sponsor that gives a brand-new agent a first line with no bond, when the agent's owner shows an
///         Ethos credibility score at or above `minScore`.
///
///         MIRAI's server reads the owner's score from the public Ethos API, checks the owner controls a wallet of
///         that Ethos profile, and signs an EIP-712 `EthosAttestation` with the attester key. The lane checks the
///         signature, the attestation's age, the score, and its own rules, then vouches `lineAmount` out of its own
///         stake with the owner's pool consent (no premium).
///
///         Rules: one lane line per agent, per owner address and per Ethos profile, ever; only agents that never had
///         a line anywhere and are not blocked; at most `maxLinesPerEpoch` new lines per epoch; the lane never vouches
///         more than `maxOutstanding` in total; loans on lane lines are capped at `maxLoanTerm`.
///
///         Defaults: the pool burns the lane root's own shares (lenders are never reached) and calls `onDefault`,
///         which adds the loss to a breaker; once `breakerLoss` is lost within `breakerWindow`, the lane opens no line
///         until the timelock clears it. A line whose agent changed hands, defaulted, or sat idle is taken back by
///         anyone (`reclaim`).
/// @dev The owner is the TimelockController. A leaked attester key can open at most `maxLinesPerEpoch` lines per
///      epoch and never more than `maxOutstanding` in total, each needing a fresh owner, agent and profile id.
contract EthosLane is SponsorBase, GuardianPause, DefaultBreaker, EIP712, ISponsorHook {
    using SafeERC20 for IERC20;

    /// @notice EIP-712 typehash of {EthosAttestation}.
    bytes32 public constant ATTESTATION_TYPEHASH =
        keccak256("EthosAttestation(uint256 agentId,address owner,uint256 profileId,uint256 score,uint256 issuedAt)");
    /// @notice Highest score Ethos gives; `minScore` can never be set above it.
    uint256 public constant MAX_ETHOS_SCORE = 2800;

    /// @notice What the attester signs after reading the public Ethos API.
    struct EthosAttestation {
        uint256 agentId; // the new agent
        address owner; // the agent NFT owner the score was proven for (current owner at open)
        uint256 profileId; // the Ethos profile id; one lane line per profile, whichever of its wallets
        uint256 score; // the profile's credibility score
        uint256 issuedAt; // unix seconds the attester signed; usable for attestationTtl
    }

    struct LaneParams {
        uint64 lineAmount; // the line every lane agent gets (25 USDG)
        uint64 maxOutstanding; // the most the lane vouches in total (1,000 USDG)
        uint64 breakerLoss; // loss within breakerWindow that trips the breaker (100 USDG)
        uint32 attestationTtl; // an attestation is usable this long after issuedAt (1 hour)
        uint32 epochLength; // (1 day)
        uint32 maxLoanTerm; // term cap of loans on lane lines (14 days)
        uint32 idlePeriod; // a line with no loan this long can be reclaimed (30 days)
        uint32 breakerWindow; // (30 days)
        uint16 minScore; // (1400)
        uint16 maxLinesPerEpoch; // (5)
    }

    struct LaneLine {
        address owner; // the owner the attestation named
        uint40 openedAt;
        uint256 profileId;
    }

    /// @notice The key whose EIP-712 signature proves an Ethos score (an EOA or an ERC-1271 contract).
    address public attester;
    /// @notice Where collected sponsor fees go (0 = restaked into the lane's own root).
    address public feeRecipient;

    LaneParams internal _lp;

    /// @notice Lane line data per agent (owner 0 = never had a lane line).
    mapping(uint256 => LaneLine) internal _lines;
    /// @notice True once an owner address took a lane line.
    mapping(address => bool) public ownerUsed;
    /// @notice True once an Ethos profile took a lane line.
    mapping(uint256 => bool) public profileUsed;
    /// @notice New lines opened per epoch index.
    mapping(uint256 => uint256) public linesInEpoch;
    /// @notice True once a defaulted loan of the lane was processed.
    mapping(uint256 => bool) public defaultProcessed;
    /// @notice Number of the lane root's defaults processed (compared with the pool's count).
    uint256 public defaultsProcessed;
    /// @notice Lines opened in total.
    uint256 public linesOpened;

    event LaneLineOpened(
        uint256 indexed agentId, address indexed owner, uint256 indexed profileId, uint256 score, uint256 amount
    );
    event LaneLineReclaimed(uint256 indexed agentId, uint256 amount, uint8 reason);
    event LaneDefault(uint256 indexed loanId, uint256 indexed agentId, uint256 loss);
    event LaneFeesCollected(address indexed to, uint256 amount, bool restaked);
    event AttesterSet(address indexed attester);
    event FeeRecipientSet(address indexed recipient);
    event LaneParamsSet();

    error AttestationMismatch();
    error AttestationExpired();
    error AttestationFromFuture();
    error BadAttestation();
    error ScoreTooLow(uint256 score, uint256 minScore);
    error AgentUsed();
    error OwnerUsed();
    error ProfileUsed();
    error NotNewAgent();
    error AgentBlocked();
    error EpochFull();
    error OutstandingCap();
    error DefaultsPending();
    error NotOurLoan();
    error NotReclaimable();
    error InvalidParams();

    /// @notice `LaneLineReclaimed` reasons.
    uint8 public constant RECLAIM_DEFAULTED = 1;
    uint8 public constant RECLAIM_OWNER_CHANGED = 2;
    uint8 public constant RECLAIM_IDLE = 3;

    /// @param pool_ the deployed MiraiPool
    /// @param usdg_ USDG
    /// @param registry_ the ERC-8004 identity registry
    /// @param attester_ the server key that signs Ethos attestations
    /// @param owner_ the TimelockController (or a deployer that hands over to it)
    /// @param guardian_ the guardian (pause only)
    constructor(
        IMiraiPool pool_,
        IERC20 usdg_,
        IIdentityRegistry registry_,
        address attester_,
        address owner_,
        address guardian_
    ) SponsorBase(pool_, usdg_, registry_, owner_) GuardianPause(guardian_) EIP712("MiraiEthosLane", "1") {
        if (attester_ == address(0)) revert ZeroAddress();
        attester = attester_;
        _lp = LaneParams({
            lineAmount: 25e6,
            maxOutstanding: 1_000e6,
            breakerLoss: 100e6,
            attestationTtl: 1 hours,
            epochLength: 1 days,
            maxLoanTerm: 14 days,
            idlePeriod: 30 days,
            breakerWindow: 30 days,
            minScore: 1400,
            maxLinesPerEpoch: 5
        });
        emit AttesterSet(attester_);
    }

    // ---------------------------------------------------------------------------------------------
    // Opening a line
    // ---------------------------------------------------------------------------------------------

    /// @notice Open the agent's lane line. Anyone may submit (a relayer, the owner); the attestation and the consent
    ///         both name the agent's current owner.
    /// @param a the attestation the attester signed
    /// @param attesterSig the attester's EIP-712 signature over `a`
    /// @param c the agent owner's pool consent naming this lane's sponsor id (premium 0 is used)
    /// @param consentSig the owner's signature over `c`
    function open(
        EthosAttestation calldata a,
        bytes calldata attesterSig,
        Consent calldata c,
        bytes calldata consentSig
    ) external nonReentrant whenNotPaused {
        _requireSponsorId();
        _requireBreakerOk();
        _requireDefaultsProcessed();
        LaneParams memory lp = _lp;
        uint256 agentId = a.agentId;
        address agentOwner = registry.ownerOf(agentId);

        // the attestation: right agent and owner, fresh, high enough, signed by the attester
        if (a.owner != agentOwner || c.owner != agentOwner || c.agentId != agentId) revert AttestationMismatch();
        if (a.issuedAt > block.timestamp) revert AttestationFromFuture();
        if (block.timestamp > a.issuedAt + lp.attestationTtl) revert AttestationExpired();
        if (a.score < lp.minScore) revert ScoreTooLow(a.score, lp.minScore);
        if (a.profileId == 0) revert BadAttestation();
        if (!SignatureChecker.isValidSignatureNow(attester, hashAttestation(a), attesterSig)) revert BadAttestation();

        // one line per agent, owner and profile, ever; new agents only
        if (_lines[agentId].owner != address(0)) revert AgentUsed();
        if (ownerUsed[agentOwner]) revert OwnerUsed();
        if (profileUsed[a.profileId]) revert ProfileUsed();
        AgentRecord memory r = pool.agentRecord(agentId);
        if (r.firstLineAt != 0 || r.repaidCount != 0 || r.openLoans != 0) revert NotNewAgent();
        if (pool.isBlocked(agentId)) revert AgentBlocked();

        // caps
        uint256 epoch = block.timestamp / lp.epochLength;
        if (linesInEpoch[epoch] >= lp.maxLinesPerEpoch) revert EpochFull();
        if (pool.sponsorInfo(sponsorId).delegatedOut + lp.lineAmount > lp.maxOutstanding) revert OutstandingCap();

        _lines[agentId] = LaneLine({owner: agentOwner, openedAt: uint40(block.timestamp), profileId: a.profileId});
        ownerUsed[agentOwner] = true;
        profileUsed[a.profileId] = true;
        linesInEpoch[epoch] += 1;
        linesOpened += 1;

        pool.vouchWithConsent(sponsorId, agentId, lp.lineAmount, 0, c, consentSig);
        emit LaneLineOpened(agentId, agentOwner, a.profileId, a.score, lp.lineAmount);
    }

    // ---------------------------------------------------------------------------------------------
    // Taking lines back (anyone)
    // ---------------------------------------------------------------------------------------------

    /// @notice Take back a lane line: in full once no loan is open and the agent defaulted, changed hands, or sat idle
    ///         for `idlePeriod`; while a loan is open, the unused part only, and only if the agent changed hands.
    ///         The agent, owner and profile stay used.
    function reclaim(uint256 agentId) external nonReentrant {
        Line memory l = pool.lines(agentId);
        if (!_isOurLine(l)) revert NotReclaimable();
        LaneLine memory ll = _lines[agentId];
        AgentRecord memory r = pool.agentRecord(agentId);
        bool ownerChanged = registry.ownerOf(agentId) != ll.owner;
        uint8 reason;
        if (r.defaulted) reason = RECLAIM_DEFAULTED;
        else if (ownerChanged) reason = RECLAIM_OWNER_CHANGED;
        else if (block.timestamp >= Math.max(ll.openedAt, r.lastRepaidAt) + _lp.idlePeriod) reason = RECLAIM_IDLE;
        else revert NotReclaimable();

        uint256 unused = l.delegatedIn - l.principalOut;
        // with a loan open only a sale frees the unused part (the buyer must not draw the seller's line)
        if (l.principalOut != 0 && reason != RECLAIM_OWNER_CHANGED && reason != RECLAIM_DEFAULTED) {
            revert NotReclaimable();
        }
        if (unused == 0) revert NotReclaimable();
        pool.unvouch(agentId, unused);
        emit LaneLineReclaimed(agentId, unused, reason);
    }

    // ---------------------------------------------------------------------------------------------
    // Defaults
    // ---------------------------------------------------------------------------------------------

    /// @inheritdoc ISponsorHook
    /// @dev Called by the pool with at most 800k gas; failure is tolerated by the pool and `processDefault` repeats it.
    function onDefault(uint256 loanId, uint256, uint256) external nonReentrant {
        if (msg.sender != address(pool)) revert NotPool();
        _processDefault(loanId);
    }

    /// @notice Process a defaulted lane loan whose hook did not run. Anyone can call.
    function processDefault(uint256 loanId) external nonReentrant {
        _processDefault(loanId);
    }

    // ---------------------------------------------------------------------------------------------
    // Funding and fees (anyone)
    // ---------------------------------------------------------------------------------------------

    /// @notice Add USDG to the lane's stake (enrolling the root on first use).
    function fund(uint256 assets) external nonReentrant {
        usdg.safeTransferFrom(msg.sender, address(this), assets);
        _stake(assets);
    }

    /// @notice Claim the lane's sponsor fees and send them to `feeRecipient`, or restake them when none is set.
    function collect() external nonReentrant returns (uint256 amount) {
        amount = _pullSponsorFees();
        if (amount == 0) revert ZeroAmount();
        address to = feeRecipient;
        if (to == address(0)) {
            _stake(amount);
        } else {
            usdg.safeTransfer(to, amount);
        }
        emit LaneFeesCollected(to, amount, to == address(0));
    }

    // ---------------------------------------------------------------------------------------------
    // Owner (timelock)
    // ---------------------------------------------------------------------------------------------

    function setAttester(address attester_) external onlyOwner {
        if (attester_ == address(0)) revert ZeroAddress();
        attester = attester_;
        emit AttesterSet(attester_);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    function setLaneParams(LaneParams calldata lp) external onlyOwner {
        if (
            lp.lineAmount < 1e6 || lp.lineAmount > 100e6 || lp.maxOutstanding > 1_000_000e6 || lp.breakerLoss == 0
                || lp.attestationTtl < 1 minutes || lp.attestationTtl > 1 days || lp.epochLength < 1 hours
                || lp.epochLength > 30 days || lp.maxLoanTerm < 1 days || lp.maxLoanTerm > 30 days
                || lp.idlePeriod < 1 days || lp.idlePeriod > 365 days || lp.breakerWindow < 1 days
                || lp.breakerWindow > 90 days || lp.minScore == 0 || lp.minScore > MAX_ETHOS_SCORE
                || lp.maxLinesPerEpoch == 0 || lp.maxLinesPerEpoch > 1000
        ) revert InvalidParams();
        _lp = lp;
        if (hasSponsorId) pool.setSponsorMaxTerm(sponsorId, lp.maxLoanTerm);
        emit LaneParamsSet();
    }

    /// @notice Clear a tripped breaker.
    function clearBreaker() external onlyOwner {
        _clearBreaker();
    }

    /// @notice Ownership cannot be renounced (see GuardianPause).
    function renounceOwnership() public view override(Ownable, GuardianPause) onlyOwner {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function laneParams() external view returns (LaneParams memory) {
        return _lp;
    }

    function laneLine(uint256 agentId) external view returns (LaneLine memory) {
        return _lines[agentId];
    }

    /// @notice EIP-712 digest the attester signs.
    function hashAttestation(EthosAttestation calldata a) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(ATTESTATION_TYPEHASH, a.agentId, a.owner, a.profileId, a.score, a.issuedAt))
        );
    }

    // solhint-disable-next-line func-name-mixedcase
    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @notice Lines left in the current epoch and USDG left under the outstanding cap.
    function room() external view returns (uint256 epoch, uint256 linesLeft, uint256 outstandingLeft) {
        LaneParams memory lp = _lp;
        epoch = block.timestamp / lp.epochLength;
        uint256 used = linesInEpoch[epoch];
        linesLeft = used >= lp.maxLinesPerEpoch ? 0 : lp.maxLinesPerEpoch - used;
        uint256 out = hasSponsorId ? pool.sponsorInfo(sponsorId).delegatedOut : 0;
        outstandingLeft = out >= lp.maxOutstanding ? 0 : lp.maxOutstanding - out;
    }

    /// @notice True when the lane would open a line now, apart from the per-agent checks.
    function isOpen() external view returns (bool) {
        if (!hasSponsorId || paused() || breakerTripped) return false;
        if (pool.sponsorInfo(sponsorId).childrenDefaulted != defaultsProcessed) return false;
        LaneParams memory lp = _lp;
        if (linesInEpoch[block.timestamp / lp.epochLength] >= lp.maxLinesPerEpoch) return false;
        if (pool.sponsorInfo(sponsorId).delegatedOut + lp.lineAmount > lp.maxOutstanding) return false;
        return pool.free(sponsorId) >= lp.lineAmount;
    }

    // ---------------------------------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------------------------------

    function _afterSponsorIdSet(uint256 id) internal override {
        pool.setSponsorHook(id, address(this));
        pool.setSponsorMaxTerm(id, _lp.maxLoanTerm);
    }

    /// @dev The breaker must see every default before a new line opens (a failed hook leaves one unseen).
    function _requireDefaultsProcessed() internal view {
        if (pool.sponsorInfo(sponsorId).childrenDefaulted != defaultsProcessed) revert DefaultsPending();
    }

    function _processDefault(uint256 loanId) internal {
        if (defaultProcessed[loanId]) return;
        Loan memory ln = pool.loans(loanId);
        if (!hasSponsorId || ln.sponsorId != sponsorId || ln.status != LoanStatus.Defaulted) revert NotOurLoan();
        defaultProcessed[loanId] = true;
        defaultsProcessed += 1;
        uint256 loss = uint256(ln.principal) + ln.fee;
        _recordLoss(loss, _lp.breakerWindow, _lp.breakerLoss);
        // the defaulted agent can never borrow again: give the unused rest of its line back to the root
        Line memory l = pool.lines(ln.agentId);
        if (_isOurLine(l) && l.delegatedIn > l.principalOut) {
            uint256 unused = l.delegatedIn - l.principalOut;
            pool.unvouch(ln.agentId, unused);
            emit LaneLineReclaimed(ln.agentId, unused, RECLAIM_DEFAULTED);
        }
        emit LaneDefault(loanId, ln.agentId, loss);
    }
}
