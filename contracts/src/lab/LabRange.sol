// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title MIRAI Lab range pool
/// @notice A constant-product pool of a base token (token0) and a quote token (token1) whose liquidity is held as
///         positions of the lab position manager. 0.3% of each swap's input is kept aside as fees for the positions,
///         per unit of liquidity. Only the manager adds or removes liquidity and pays tokens out; anyone swaps.
contract LabRangePool is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 30;

    address public immutable manager;
    address public immutable token0;
    address public immutable token1;
    uint256 public reserve0;
    uint256 public reserve1;
    uint128 public liquidity;
    uint256 public feeGrowth0X128;
    uint256 public feeGrowth1X128;

    event Swap(address indexed sender, bool baseIn, uint256 amountIn, uint256 amountOut, uint256 fee, address indexed to);

    error LabNotManager();
    error LabNoLiquidity();
    error LabZeroAmount();
    error LabSlippage(uint256 out, uint256 minOut);

    constructor(address manager_, address token0_, address token1_) {
        manager = manager_;
        token0 = token0_;
        token1 = token1_;
    }

    modifier onlyManager() {
        if (msg.sender != manager) revert LabNotManager();
        _;
    }

    /// @notice Quote token base units that 1e18 base units of the base token are worth at the pool's own reserves.
    function poolPrice() external view returns (uint256) {
        return reserve0 == 0 ? 0 : Math.mulDiv(reserve1, 1e18, reserve0);
    }

    /// @notice The liquidity and exact amounts a mint of at most these amounts would take now.
    function amountsForMint(uint256 amount0Max, uint256 amount1Max) public view returns (uint128 liq, uint256 amount0, uint256 amount1) {
        if (liquidity == 0) {
            uint256 l = Math.sqrt(amount0Max * amount1Max);
            return (uint128(l), amount0Max, amount1Max);
        }
        uint256 l0 = Math.mulDiv(amount0Max, liquidity, reserve0);
        uint256 l1 = Math.mulDiv(amount1Max, liquidity, reserve1);
        uint256 lq = l0 < l1 ? l0 : l1;
        liq = uint128(lq);
        amount0 = Math.mulDiv(lq, reserve0, liquidity, Math.Rounding.Ceil);
        amount1 = Math.mulDiv(lq, reserve1, liquidity, Math.Rounding.Ceil);
    }

    function addLiquidity(uint128 liq, uint256 amount0, uint256 amount1) external onlyManager {
        reserve0 += amount0;
        reserve1 += amount1;
        liquidity += liq;
    }

    /// @notice Removes liquidity; the amounts stay in this pool, owed to the position until the manager pays them.
    function removeLiquidity(uint128 liq) external onlyManager returns (uint256 amount0, uint256 amount1) {
        amount0 = Math.mulDiv(reserve0, liq, liquidity);
        amount1 = Math.mulDiv(reserve1, liq, liquidity);
        reserve0 -= amount0;
        reserve1 -= amount1;
        liquidity -= liq;
    }

    function pay(address token, address to, uint256 amount) external onlyManager {
        IERC20(token).safeTransfer(to, amount);
    }

    function swap(bool baseIn, uint256 amountIn, uint256 minOut, address to) external nonReentrant returns (uint256 out) {
        if (liquidity == 0) revert LabNoLiquidity();
        if (amountIn == 0) revert LabZeroAmount();
        (address tIn, address tOut) = baseIn ? (token0, token1) : (token1, token0);
        uint256 before = IERC20(tIn).balanceOf(address(this));
        IERC20(tIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 got = IERC20(tIn).balanceOf(address(this)) - before;
        uint256 fee = (got * FEE_BPS) / 10_000;
        uint256 net = got - fee;
        if (baseIn) {
            feeGrowth0X128 += Math.mulDiv(fee, 1 << 128, liquidity);
            out = (net * reserve1) / (reserve0 + net);
            reserve0 += net;
            reserve1 -= out;
        } else {
            feeGrowth1X128 += Math.mulDiv(fee, 1 << 128, liquidity);
            out = (net * reserve0) / (reserve1 + net);
            reserve1 += net;
            reserve0 -= out;
        }
        if (out == 0 || out < minOut) revert LabSlippage(out, minOut);
        IERC20(tOut).safeTransfer(to, out);
        emit Swap(msg.sender, baseIn, got, out, fee, to);
    }
}

/// @title MIRAI Lab position manager
/// @notice ERC-721 positions in lab range pools, shaped like a v3-style position manager (mint, decrease, collect,
///         amounts owed to the token). Lab simplification: every position is full range; ticks other than the full
///         range are refused. `amountsAt` values a position's liquidity at any price with the pool's own math.
contract LabRangePositions is ERC721, ReentrancyGuard {
    using SafeERC20 for IERC20;

    int24 public constant MIN_TICK = -887272;
    int24 public constant MAX_TICK = 887272;

    struct Pos {
        address pool;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint256 fee0Last;
        uint256 fee1Last;
        uint256 owed0;
        uint256 owed1;
    }

    struct MintParams {
        address pool;
        uint256 amount0Max;
        uint256 amount1Max;
        int24 tickLower;
        int24 tickUpper;
        address recipient;
    }

    uint256 public lastId;
    mapping(uint256 => Pos) private _pos;
    mapping(address => mapping(address => address)) public poolOf;
    mapping(address => bool) public isPool;

    event PoolCreated(address indexed pool, address indexed base, address indexed quote);
    event Minted(uint256 indexed tokenId, address indexed pool, uint128 liquidity, uint256 amount0, uint256 amount1);
    event Decreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event Collected(uint256 indexed tokenId, address indexed recipient, uint256 amount0, uint256 amount1);

    error LabPoolExists(address pool);
    error LabNotPool(address pool);
    error LabFullRangeOnly();
    error LabNoLiquidity();
    error LabNotApproved();
    error LabTooMuch();
    error LabZeroAddress();

    constructor() ERC721("MIRAI Lab position", "LABPOS") {}

    function createPool(address base, address quote) external returns (address pool) {
        if (base == address(0) || quote == address(0) || base == quote) revert LabZeroAddress();
        if (poolOf[base][quote] != address(0)) revert LabPoolExists(poolOf[base][quote]);
        pool = address(new LabRangePool(address(this), base, quote));
        poolOf[base][quote] = pool;
        isPool[pool] = true;
        emit PoolCreated(pool, base, quote);
    }

    function mint(MintParams calldata p) external nonReentrant returns (uint256 tokenId, uint128 liq, uint256 amount0, uint256 amount1) {
        if (!isPool[p.pool]) revert LabNotPool(p.pool);
        if (p.tickLower != MIN_TICK || p.tickUpper != MAX_TICK) revert LabFullRangeOnly();
        if (p.recipient == address(0)) revert LabZeroAddress();
        LabRangePool pool = LabRangePool(p.pool);
        (liq, amount0, amount1) = pool.amountsForMint(p.amount0Max, p.amount1Max);
        if (liq == 0) revert LabNoLiquidity();
        IERC20(pool.token0()).safeTransferFrom(msg.sender, p.pool, amount0);
        IERC20(pool.token1()).safeTransferFrom(msg.sender, p.pool, amount1);
        pool.addLiquidity(liq, amount0, amount1);
        tokenId = ++lastId;
        _pos[tokenId] = Pos(p.pool, p.tickLower, p.tickUpper, liq, pool.feeGrowth0X128(), pool.feeGrowth1X128(), 0, 0);
        _safeMint(p.recipient, tokenId);
        emit Minted(tokenId, p.pool, liq, amount0, amount1);
    }

    function decreaseLiquidity(uint256 tokenId, uint128 liq) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        _approvedOnly(tokenId);
        Pos storage s = _pos[tokenId];
        if (liq > s.liquidity) revert LabTooMuch();
        _poke(s);
        (amount0, amount1) = LabRangePool(s.pool).removeLiquidity(liq);
        s.liquidity -= liq;
        s.owed0 += amount0;
        s.owed1 += amount1;
        emit Decreased(tokenId, liq, amount0, amount1);
    }

    /// @notice Pays up to the given amounts of what is owed to the position (fees included) to `recipient`.
    function collect(uint256 tokenId, address recipient, uint256 amount0Max, uint256 amount1Max) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        _approvedOnly(tokenId);
        if (recipient == address(0)) revert LabZeroAddress();
        Pos storage s = _pos[tokenId];
        _poke(s);
        amount0 = s.owed0 < amount0Max ? s.owed0 : amount0Max;
        amount1 = s.owed1 < amount1Max ? s.owed1 : amount1Max;
        s.owed0 -= amount0;
        s.owed1 -= amount1;
        LabRangePool pool = LabRangePool(s.pool);
        if (amount0 != 0) pool.pay(pool.token0(), recipient, amount0);
        if (amount1 != 0) pool.pay(pool.token1(), recipient, amount1);
        emit Collected(tokenId, recipient, amount0, amount1);
    }

    // ── reading ──

    function positionInfo(uint256 tokenId) external view returns (address pool, uint128 liq) {
        Pos storage s = _pos[tokenId];
        return (s.pool, s.liquidity);
    }

    function positions(uint256 tokenId) external view returns (Pos memory) {
        return _pos[tokenId];
    }

    /// @notice What is owed to the position now, fees not yet credited included.
    function owedNow(uint256 tokenId) public view returns (uint256 owed0, uint256 owed1) {
        Pos storage s = _pos[tokenId];
        (uint256 f0, uint256 f1) = _pending(s);
        return (s.owed0 + f0, s.owed1 + f1);
    }

    /// @notice Base and quote the position holds at price `priceX18` (quote base units per 1e18 base units): its
    ///         liquidity at that price (square root rounded down, amounts rounded down) plus what is already credited
    ///         to the token. Fees not yet credited are left out.
    function amountsAt(uint256 tokenId, uint256 priceX18) external view returns (uint256 base, uint256 quote) {
        Pos storage s = _pos[tokenId];
        uint256 sqrtX = Math.sqrt(priceX18 * 1e18);
        if (sqrtX != 0 && s.liquidity != 0) {
            base = Math.mulDiv(s.liquidity, 1e18, sqrtX);
            quote = Math.mulDiv(s.liquidity, sqrtX, 1e18);
        }
        base += s.owed0;
        quote += s.owed1;
    }

    // ── internals ──

    function _approvedOnly(uint256 tokenId) private view {
        address owner = _requireOwned(tokenId);
        if (!_isAuthorized(owner, msg.sender, tokenId)) revert LabNotApproved();
    }

    function _pending(Pos storage s) private view returns (uint256 f0, uint256 f1) {
        if (s.pool == address(0)) return (0, 0);
        LabRangePool pool = LabRangePool(s.pool);
        f0 = Math.mulDiv(pool.feeGrowth0X128() - s.fee0Last, s.liquidity, 1 << 128);
        f1 = Math.mulDiv(pool.feeGrowth1X128() - s.fee1Last, s.liquidity, 1 << 128);
    }

    function _poke(Pos storage s) private {
        (uint256 f0, uint256 f1) = _pending(s);
        LabRangePool pool = LabRangePool(s.pool);
        s.fee0Last = pool.feeGrowth0X128();
        s.fee1Last = pool.feeGrowth1X128();
        s.owed0 += f0;
        s.owed1 += f1;
    }
}
