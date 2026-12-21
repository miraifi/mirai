// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Local stand-ins used by the @miraifi/x402 tests on anvil (chain id 4663). Each one is written to the address of
// the real contract with anvil_setCode, so none of them relies on a constructor or on immutables.

/// USDG stand-in: ERC-20 plus EIP-3009 transferWithAuthorization, with the EIP-712 domain the real token uses
/// ("Global Dollar", version "1", chain 4663, the token's address) and the custom errors it reverts with.
contract MockUsdg3009 {
    string public constant name = "Global Dollar";
    string public constant symbol = "USDG";
    uint8 public constant decimals = 6;
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    uint256 public totalSupply;
    /// When on, replaying a used authorization returns quietly and moves nothing (lets tests check that a
    /// facilitator judges a settlement by the token's logs, not by the transaction status).
    bool public quietReplay;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);

    error InsufficientFunds();
    error InvalidSignature();
    error AuthorizationExpired();
    error AuthorizationNotYetValid();
    error AuthorizationAlreadyUsed();

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes("1")),
                block.chainid,
                address(this)
            )
        );
    }

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        totalSupply += value;
        emit Transfer(address(0), to, value);
    }

    function setQuietReplay(bool on) external {
        quietReplay = on;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (block.timestamp <= validAfter) revert AuthorizationNotYetValid();
        if (block.timestamp >= validBefore) revert AuthorizationExpired();
        if (authorizationState[from][nonce]) {
            if (quietReplay) return;
            revert AuthorizationAlreadyUsed();
        }
        bytes32 structHash =
            keccak256(abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce));
        address signer = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), v, r, s);
        if (signer == address(0) || signer != from) revert InvalidSignature();
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        _move(from, to, value);
    }

    function _move(address from, address to, uint256 value) internal {
        if (balanceOf[from] < value) revert InsufficientFunds();
        unchecked {
            balanceOf[from] -= value;
        }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// ERC-8004 identity registry stand-in: owner and payment wallet per agent id.
contract MockIdentityRegistry {
    mapping(uint256 => address) internal _owners;
    mapping(uint256 => address) internal _wallets;

    function setAgent(uint256 agentId, address owner, address wallet) external {
        _owners[agentId] = owner;
        _wallets[agentId] = wallet;
    }

    function ownerOf(uint256 agentId) external view returns (address owner) {
        owner = _owners[agentId];
        require(owner != address(0), "no such agent");
    }

    function getAgentWallet(uint256 agentId) external view returns (address) {
        return _wallets[agentId];
    }
}

interface IMintableToken {
    function mint(address to, uint256 value) external;
}

interface IRegistryLookup {
    function ownerOf(uint256 agentId) external view returns (address);
    function getAgentWallet(uint256 agentId) external view returns (address);
}

/// MiraiPool stand-in with the views and the borrow entry point the SDK uses. A borrow mints the principal.
contract MockMiraiPool {
    address internal constant TOKEN = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant REGISTRY = 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432;

    struct Params {
        uint64 minLoan;
        uint64 maxLoan;
        uint32 minTerm;
        uint32 maxTerm;
        uint32 grace;
        uint16 feeBps;
        uint16 sponsorFeeBps;
        uint16 protocolFeeBps;
        uint64 minStake;
        uint16 maxUtilizationBps;
        uint64 keeperBounty;
        uint32 minScoreTerm;
        uint16 earlyExitBps;
        uint32 earlyExitWindow;
        uint64 reserveFloor;
    }

    struct LineState {
        uint256 sponsorId;
        uint256 line;
        uint256 out;
    }

    mapping(uint256 => LineState) internal _lines;
    mapping(uint256 => mapping(address => mapping(address => bool))) internal _operators;
    uint256 public loanCount;

    event Borrowed(
        uint256 indexed loanId,
        uint256 indexed agentId,
        uint256 indexed sponsorId,
        uint256 principal,
        uint256 fee,
        uint256 term,
        uint256 dueAt,
        address to
    );

    error NotAuthorized();
    error LineTooSmall();
    error FeeTooHigh();
    error BadLoan();

    function getParams() external pure returns (Params memory p) {
        p.minLoan = 5e6;
        p.maxLoan = 500e6;
        p.minTerm = 1 days;
        p.maxTerm = 30 days;
        p.grace = 3 days;
        p.feeBps = 100;
        p.minScoreTerm = 7 days;
    }

    function setLine(uint256 agentId, uint256 sponsorId, uint256 line) external {
        _lines[agentId].sponsorId = sponsorId;
        _lines[agentId].line = line;
    }

    function setOperator(uint256 agentId, address operator, bool allowed) external {
        _operators[agentId][IRegistryLookup(REGISTRY).ownerOf(agentId)][operator] = allowed;
    }

    function isOperator(uint256 agentId, address owner_, address operator) external view returns (bool) {
        return _operators[agentId][owner_][operator];
    }

    function lineOf(uint256 agentId)
        external
        view
        returns (uint256 sponsorId, uint256 line, uint256 principalOut, uint256 available)
    {
        LineState storage l = _lines[agentId];
        return (l.sponsorId, l.line, l.out, l.line > l.out ? l.line - l.out : 0);
    }

    function borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee)
        external
        returns (uint256 loanId)
    {
        address owner = IRegistryLookup(REGISTRY).ownerOf(agentId);
        if (
            msg.sender != owner && !_operators[agentId][owner][msg.sender]
                && IRegistryLookup(REGISTRY).getAgentWallet(agentId) != msg.sender
        ) revert NotAuthorized();
        if (amount < 5e6 || amount > 500e6 || term < 1 days || term > 30 days) revert BadLoan();
        LineState storage l = _lines[agentId];
        if (l.line < l.out + amount) revert LineTooSmall();
        uint256 fee = (amount * 100 * term) / 30 days / 10000;
        if (fee > maxFee) revert FeeTooHigh();
        l.out += amount;
        loanId = ++loanCount;
        IMintableToken(TOKEN).mint(to, amount);
        emit Borrowed(loanId, agentId, l.sponsorId, amount, fee, term, block.timestamp + term, to);
    }
}

/// MiraiLens stand-in: the 1% per 30 days base fee, no premium.
contract MockMiraiLens {
    function quoteFee(uint256, uint256 amount, uint256 term) external pure returns (uint256 fee, uint256 premium) {
        fee = (amount * 100 * term) / 30 days / 10000;
        premium = 0;
    }
}

interface IPoolBorrow {
    function borrow(uint256 agentId, uint256 amount, uint64 term, address to, uint256 maxFee) external returns (uint256);
}

/// Stand-in for the two vaults that lend on $MIRAI and stock lines: it says what can be drawn, and draw() borrows from
/// the pool as an operator of the agent's owner.
contract MockVault {
    address internal constant POOL = 0x59225f52d334E0C86ef6301e25CccF3cA56dD5E1;
    uint256 public sponsorId;
    uint256 public canDraw;
    uint8 public reason;

    error NotDrawable();

    function set(uint256 sponsorId_, uint256 canDraw_, uint8 reason_) external {
        sponsorId = sponsorId_;
        canDraw = canDraw_;
        reason = reason_;
    }

    function drawable(uint256) external view returns (uint256 available, uint8 why, uint256 price) {
        return (canDraw, reason, canDraw);
    }

    function draw(uint256 agentId, uint256 amount, uint32 term, address to, uint256 maxFee) external returns (uint256) {
        if (amount > canDraw) revert NotDrawable();
        return IPoolBorrow(POOL).borrow(agentId, amount, term, to, maxFee);
    }
}
