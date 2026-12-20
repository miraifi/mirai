// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice The Universal Router entry point (Uniswap v4 deployment on Robinhood Chain).
interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @notice The seat vault: anyone may add USDG to the stake that backs seat lines.
interface ISeatVaultFund {
    function fund(uint256 assets) external;
}

/// @notice A Uniswap v4 pool key. ETH (address 0) is always currency0 in an ETH-paired pool.
struct V4PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @title MiraiSeatFunder
/// @notice Turns the ETH it receives (the staking share of the $MIRAI creator fee) into USDG and adds it
///         to the seat vault, where it backs the USDG credit lines of agents whose owners stake $MIRAI.
///         There is no function that sends ETH or USDG anywhere else: ETH can only be swapped to USDG,
///         and USDG can only go into the seat vault.
/// @dev The swap runs in the Uniswap v4 ETH/USDG pool. That pool has no on-chain time-weighted price, so
///      swaps are started by the operator (or the owner) with a floor taken from a live ETH price, at most
///      `maxChunk` ETH each and at least `minInterval` apart. USDG that arrives here directly can be pushed
///      into the vault by anyone.
contract MiraiSeatFunder is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @dev Universal Router command V4_SWAP, then the v4 actions SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL.
    bytes internal constant COMMANDS = hex"10";
    bytes internal constant ACTIONS = hex"060c0f";

    IERC20 public immutable usdg;
    ISeatVaultFund public immutable seatVault;
    IUniversalRouter public immutable router;
    uint24 public immutable poolFee;
    int24 public immutable tickSpacing;
    address public immutable poolHooks;
    /// @notice The most ETH one swap may spend.
    uint256 public immutable maxChunk;
    /// @notice The least time between two swaps.
    uint256 public immutable minInterval;

    address public operator;
    uint256 public lastSwapAt;
    uint256 public swaps;
    uint256 public totalEthIn;
    uint256 public totalUsdgFunded;

    event Received(address indexed from, uint256 amount);
    event OperatorSet(address indexed operator);
    event Funded(address indexed caller, uint256 ethIn, uint256 usdgOut, uint256 minOut);
    event PushedUsdg(address indexed caller, uint256 usdgIn);

    error ZeroAddress();
    error BadParams();
    error NotOperator();
    error TooSoon();
    error NothingToSwap();
    error TooMuch();
    error ZeroFloor();
    error Slippage(uint256 got, uint256 minOut);

    struct Config {
        address usdg;
        address seatVault;
        address router;
        uint24 poolFee;
        int24 tickSpacing;
        address poolHooks;
        uint256 maxChunk;
        uint256 minInterval;
    }

    constructor(Config memory c, address owner_, address operator_) Ownable(owner_) {
        if (c.usdg == address(0) || c.seatVault == address(0) || c.router == address(0) || operator_ == address(0)) {
            revert ZeroAddress();
        }
        if (c.maxChunk == 0 || c.maxChunk > type(uint128).max) revert BadParams();
        usdg = IERC20(c.usdg);
        seatVault = ISeatVaultFund(c.seatVault);
        router = IUniversalRouter(c.router);
        poolFee = c.poolFee;
        tickSpacing = c.tickSpacing;
        poolHooks = c.poolHooks;
        maxChunk = c.maxChunk;
        minInterval = c.minInterval;
        operator = operator_;
        emit OperatorSet(operator_);
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    /// @notice Change who may start swaps (besides the owner).
    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice The ETH the next swap may spend.
    function nextChunk() public view returns (uint256) {
        uint256 b = address(this).balance;
        return b < maxChunk ? b : maxChunk;
    }

    /// @notice Swap `amountIn` ETH to USDG (at least `minUsdgOut`) and add all of it to the seat vault.
    function fund(uint256 amountIn, uint256 minUsdgOut) external nonReentrant returns (uint256 got) {
        if (msg.sender != operator && msg.sender != owner()) revert NotOperator();
        if (block.timestamp < lastSwapAt + minInterval) revert TooSoon();
        if (amountIn == 0) revert NothingToSwap();
        if (amountIn > nextChunk()) revert TooMuch();
        if (minUsdgOut == 0) revert ZeroFloor();
        lastSwapAt = block.timestamp;

        uint256 before = usdg.balanceOf(address(this));
        bytes[] memory params = new bytes[](3);
        // This chain's router reads one extra word (minHopPriceX36) after amountOutMinimum; 0 = unused.
        params[0] = abi.encode(
            V4PoolKey(address(0), address(usdg), poolFee, tickSpacing, poolHooks),
            true,
            // forge-lint: disable-next-line(unsafe-typecast)
            uint128(amountIn),
            // forge-lint: disable-next-line(unsafe-typecast)
            uint128(minUsdgOut),
            uint256(0),
            bytes("")
        );
        params[1] = abi.encode(address(0), amountIn);
        params[2] = abi.encode(address(usdg), minUsdgOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(ACTIONS, params);
        router.execute{value: amountIn}(COMMANDS, inputs, block.timestamp);
        got = usdg.balanceOf(address(this)) - before;
        if (got < minUsdgOut) revert Slippage(got, minUsdgOut);

        swaps += 1;
        totalEthIn += amountIn;
        _fundVault(usdg.balanceOf(address(this)));
        emit Funded(msg.sender, amountIn, got, minUsdgOut);
    }

    /// @notice Add any USDG held here to the seat vault. Anyone may call.
    function pushUsdg() external nonReentrant {
        uint256 bal = usdg.balanceOf(address(this));
        if (bal == 0) return;
        _fundVault(bal);
        emit PushedUsdg(msg.sender, bal);
    }

    function _fundVault(uint256 amount) internal {
        if (amount == 0) return;
        totalUsdgFunded += amount;
        usdg.forceApprove(address(seatVault), amount);
        seatVault.fund(amount);
    }
}
