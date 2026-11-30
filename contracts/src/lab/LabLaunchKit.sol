// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title A token launched in the lab: a fixed supply minted once.
contract LabLaunchToken is ERC20 {
    constructor(string memory name_, string memory symbol_, uint256 supply, address to) ERC20(name_, symbol_) {
        _mint(to, supply);
    }
}

/// @title MIRAI Lab pair
/// @notice A constant-product pool of a launched token (token0) and the quote token (token1). Its pool token is this
///         contract itself, as in a v2-style pair: ERC-8463 locks it as "pool tokens". 0.3% of each swap stays in the
///         reserves for the pool token's holders. The first deposit burns 1,000 base units of pool token.
contract LabPair is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MINIMUM_LIQUIDITY = 1_000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable token0;
    address public immutable token1;
    uint112 private _reserve0;
    uint112 private _reserve1;

    event Mint(address indexed sender, uint256 amount0, uint256 amount1, uint256 liquidity, address indexed to);
    event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to);
    event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to);
    event Sync(uint112 reserve0, uint112 reserve1);

    error LabInsufficientLiquidity();
    error LabInsufficientOutput();
    error LabInsufficientInput();
    error LabK();
    error LabOverflow();
    error LabBadTo();

    constructor(address token0_, address token1_) ERC20("MIRAI Lab pool token", "labLP") {
        token0 = token0_;
        token1 = token1_;
    }

    function getReserves() public view returns (uint112, uint112) {
        return (_reserve0, _reserve1);
    }

    /// @notice Amount out for `amountIn` of token0 (zeroForOne) or token1, after the 0.3% pool fee.
    function getAmountOut(uint256 amountIn, bool zeroForOne) public view returns (uint256) {
        (uint256 rIn, uint256 rOut) = zeroForOne ? (uint256(_reserve0), uint256(_reserve1)) : (uint256(_reserve1), uint256(_reserve0));
        if (amountIn == 0 || rIn == 0 || rOut == 0) return 0;
        uint256 inWithFee = amountIn * 997;
        return (inWithFee * rOut) / (rIn * 1000 + inWithFee);
    }

    function mint(address to) external nonReentrant returns (uint256 liquidity) {
        uint256 bal0 = IERC20(token0).balanceOf(address(this));
        uint256 bal1 = IERC20(token1).balanceOf(address(this));
        uint256 a0 = bal0 - _reserve0;
        uint256 a1 = bal1 - _reserve1;
        uint256 ts = totalSupply();
        if (ts == 0) {
            liquidity = Math.sqrt(a0 * a1);
            if (liquidity <= MINIMUM_LIQUIDITY) revert LabInsufficientLiquidity();
            liquidity -= MINIMUM_LIQUIDITY;
            _mint(DEAD, MINIMUM_LIQUIDITY);
        } else {
            liquidity = Math.min((a0 * ts) / _reserve0, (a1 * ts) / _reserve1);
        }
        if (liquidity == 0) revert LabInsufficientLiquidity();
        _mint(to, liquidity);
        _sync(bal0, bal1);
        emit Mint(msg.sender, a0, a1, liquidity, to);
    }

    function burn(address to) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        uint256 bal0 = IERC20(token0).balanceOf(address(this));
        uint256 bal1 = IERC20(token1).balanceOf(address(this));
        uint256 liquidity = balanceOf(address(this));
        uint256 ts = totalSupply();
        amount0 = (liquidity * bal0) / ts;
        amount1 = (liquidity * bal1) / ts;
        if (amount0 == 0 || amount1 == 0) revert LabInsufficientLiquidity();
        _burn(address(this), liquidity);
        IERC20(token0).safeTransfer(to, amount0);
        IERC20(token1).safeTransfer(to, amount1);
        _sync(IERC20(token0).balanceOf(address(this)), IERC20(token1).balanceOf(address(this)));
        emit Burn(msg.sender, amount0, amount1, to);
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to) external nonReentrant {
        if (amount0Out == 0 && amount1Out == 0) revert LabInsufficientOutput();
        (uint112 r0, uint112 r1) = (_reserve0, _reserve1);
        if (amount0Out >= r0 || amount1Out >= r1) revert LabInsufficientLiquidity();
        if (to == token0 || to == token1) revert LabBadTo();
        if (amount0Out != 0) IERC20(token0).safeTransfer(to, amount0Out);
        if (amount1Out != 0) IERC20(token1).safeTransfer(to, amount1Out);
        uint256 bal0 = IERC20(token0).balanceOf(address(this));
        uint256 bal1 = IERC20(token1).balanceOf(address(this));
        uint256 a0In = bal0 > r0 - amount0Out ? bal0 - (r0 - amount0Out) : 0;
        uint256 a1In = bal1 > r1 - amount1Out ? bal1 - (r1 - amount1Out) : 0;
        if (a0In == 0 && a1In == 0) revert LabInsufficientInput();
        uint256 adj0 = bal0 * 1000 - a0In * 3;
        uint256 adj1 = bal1 * 1000 - a1In * 3;
        if (adj0 * adj1 < uint256(r0) * uint256(r1) * 1_000_000) revert LabK();
        _sync(bal0, bal1);
        emit Swap(msg.sender, a0In, a1In, amount0Out, amount1Out, to);
    }

    function _sync(uint256 bal0, uint256 bal1) private {
        if (bal0 > type(uint112).max || bal1 > type(uint112).max) revert LabOverflow();
        _reserve0 = uint112(bal0);
        _reserve1 = uint112(bal1);
        emit Sync(_reserve0, _reserve1);
    }
}

/// @title Deploys lab tokens and pairs with CREATE2, so a launch's addresses are known before it happens.
/// @dev The caller is mixed into every salt: only the launchpad can land at the launchpad's addresses.
contract LabLaunchKit {
    function deployToken(bytes32 salt, string calldata name_, string calldata symbol_, uint256 supply, address to) external returns (address) {
        return address(new LabLaunchToken{salt: keccak256(abi.encode(msg.sender, salt))}(name_, symbol_, supply, to));
    }

    function deployPair(address token0, address token1) external returns (address) {
        return address(new LabPair{salt: keccak256(abi.encode(msg.sender, token0, token1))}(token0, token1));
    }

    function predictToken(address deployer, bytes32 salt, string calldata name_, string calldata symbol_, uint256 supply, address to)
        external
        view
        returns (address)
    {
        bytes memory code = abi.encodePacked(type(LabLaunchToken).creationCode, abi.encode(name_, symbol_, supply, to));
        return _predict(keccak256(abi.encode(deployer, salt)), keccak256(code));
    }

    function predictPair(address deployer, address token0, address token1) external view returns (address) {
        bytes memory code = abi.encodePacked(type(LabPair).creationCode, abi.encode(token0, token1));
        return _predict(keccak256(abi.encode(deployer, token0, token1)), keccak256(code));
    }

    function _predict(bytes32 salt, bytes32 codeHash) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }
}
