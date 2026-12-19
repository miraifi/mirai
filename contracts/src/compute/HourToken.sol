// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @title HourToken
/// @notice One series of prepaid GPU hours: 1 token (1e18) = 1 hour on one GPU model, one expiry.
///         A plain ERC-20 that holders can transfer or sell. Only the desk that created it can mint
///         and burn, and the desk can move a holder's tokens without an allowance (it does so only
///         when that holder calls ComputeDesk.start, to escrow hours for a session).
/// @dev Deployed once as an implementation and cloned per series (EIP-1167); `initialize` replaces
///      the constructor on each clone.
contract HourToken is IERC20, IERC20Metadata {
    /// @notice The ComputeDesk that created this series. Zero only before `initialize`.
    address public desk;

    string private _name;
    string private _symbol;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    error AlreadyInitialized();
    error NotDesk();
    error ZeroAddress();
    error InsufficientBalance(address from, uint256 balance, uint256 needed);
    error InsufficientAllowance(address spender, uint256 allowance, uint256 needed);

    modifier onlyDesk() {
        if (msg.sender != desk) revert NotDesk();
        _;
    }

    /// @dev Locks the implementation itself: it can never be initialized, minted or burned.
    constructor() {
        desk = address(this);
    }

    /// @notice Set the name and symbol and bind the token to the caller as its desk. Once.
    function initialize(string calldata name_, string calldata symbol_) external {
        if (desk != address(0)) revert AlreadyInitialized();
        desk = msg.sender;
        _name = name_;
        _symbol = symbol_;
    }

    function name() external view returns (string memory) {
        return _name;
    }

    function symbol() external view returns (string memory) {
        return _symbol;
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    // ---------------------------------------------------------------------------------------------
    // ERC-20
    // ---------------------------------------------------------------------------------------------

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    /// @notice Standard transferFrom, except that the desk needs no allowance.
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (msg.sender != desk) {
            uint256 allowed = allowance[from][msg.sender];
            if (allowed != type(uint256).max) {
                if (allowed < amount) revert InsufficientAllowance(msg.sender, allowed, amount);
                unchecked {
                    allowance[from][msg.sender] = allowed - amount;
                }
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    // ---------------------------------------------------------------------------------------------
    // Desk only
    // ---------------------------------------------------------------------------------------------

    /// @notice Mint `amount` to `to`. Desk only.
    function mint(address to, uint256 amount) external onlyDesk {
        if (to == address(0)) revert ZeroAddress();
        totalSupply += amount;
        unchecked {
            balanceOf[to] += amount; // cannot exceed totalSupply
        }
        emit Transfer(address(0), to, amount);
    }

    /// @notice Burn `amount` from `from`. Desk only, no allowance needed.
    function burn(address from, uint256 amount) external onlyDesk {
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance(from, bal, amount);
        unchecked {
            balanceOf[from] = bal - amount;
            totalSupply -= amount; // a balance never exceeds totalSupply
        }
        emit Transfer(from, address(0), amount);
    }

    function _transfer(address from, address to, uint256 amount) internal {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance(from, bal, amount);
        unchecked {
            balanceOf[from] = bal - amount;
            balanceOf[to] += amount; // the sum of balances is totalSupply
        }
        emit Transfer(from, to, amount);
    }
}
