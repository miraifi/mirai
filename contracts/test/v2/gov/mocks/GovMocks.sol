// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test swap adapter: pays `rate` tokenOut units per 1e6 tokenIn units from its own balance. Modes let a test
///         make it short-pay, try to pull more than it was approved, or call back into the buyer.
contract MockSwapRouter {
    enum Mode {
        Normal,
        ShortPay, // ignores minOut and pays half
        PullExtra, // tries to pull amountIn + 1
        Reenter // calls back into the buyer before paying
    }

    uint256 public rate; // tokenOut units per 1e6 tokenIn units
    Mode public mode;
    address public reenterTarget;
    bytes public reenterData;
    uint256 public swaps;

    function setRate(uint256 rate_) external {
        rate = rate_;
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function setReenter(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address to)
        external
        returns (uint256 out)
    {
        uint256 pull = mode == Mode.PullExtra ? amountIn + 1 : amountIn;
        require(IERC20(tokenIn).transferFrom(msg.sender, address(this), pull), "router: pull");
        if (mode == Mode.Reenter) {
            (bool ok, bytes memory ret) = reenterTarget.call(reenterData);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        out = amountIn * rate / 1e6;
        if (mode == Mode.ShortPay) out = out / 2;
        else require(out >= minOut, "router: minOut");
        require(IERC20(tokenOut).transfer(to, out), "router: pay");
        swaps += 1;
    }
}

/// @notice 6-decimal token whose owner can freeze addresses (transfers to or from a frozen address revert), like a
///         regulated stablecoin.
contract MockFreezableUSD is ERC20 {
    mapping(address => bool) public frozen;

    constructor() ERC20("Freezable USD", "fUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFrozen(address a, bool on) external {
        frozen[a] = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!frozen[from] && !frozen[to], "frozen");
        super._update(from, to, value);
    }
}

/// @notice Stand-in for the pool's `fundReserve` (pulls the amount) and the treasury's `sweep` (records calls).
contract MockReserveSink {
    IERC20 public immutable token;
    uint256 public funded;
    uint256 public sweeps;
    bool public failSweep;

    constructor(IERC20 token_) {
        token = token_;
    }

    function setFailSweep(bool on) external {
        failSweep = on;
    }

    function fundReserve(uint256 amount) external {
        require(token.transferFrom(msg.sender, address(this), amount), "sink: pull");
        funded += amount;
    }

    function sweep() external {
        require(!failSweep, "sweep failed");
        sweeps += 1;
    }
}

/// @notice ERC-1271 wallet for tests: accepts any signature its `signer` made over the digest.
contract Mock1271Signer {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 digest, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        return ecrecover(digest, v, r, s) == signer ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// @notice The buyer's price source in tests: the shared mock oracle with the twelve extra digits MiraiBuyPrice carries.
contract MockBuyPrice {
    address public immutable source;

    constructor(address source_) {
        source = source_;
    }

    function getPrice(address token) external view returns (uint256 price, uint256 updatedAt, bool volatile_) {
        (bool ok, bytes memory r) = source.staticcall(abi.encodeWithSignature("getPrice(address)", token));
        require(ok, "oracle down");
        (price, updatedAt, volatile_) = abi.decode(r, (uint256, uint256, bool));
        price *= 1e12;
    }
}
