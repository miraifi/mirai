// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

/// @notice A contract sponsor for tests: owns an identity, forwards calls, and has a configurable
///         onDefault hook (ok / revert / burn gas / huge revert data).
contract HookSponsor is IERC721Receiver {
    enum Mode {
        Ok,
        Revert,
        BurnGas,
        HugeRevert
    }

    address public immutable pool;
    Mode public mode;
    uint256 public calls;
    uint256 public lastLoanId;
    uint256 public lastAgentId;
    uint256 public lastOwed;

    constructor(address pool_) {
        pool = pool_;
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function exec(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function onDefault(uint256 loanId, uint256 agentId, uint256 owed) external {
        require(msg.sender == pool, "not pool");
        if (mode == Mode.Revert) revert("hook failed");
        if (mode == Mode.BurnGas) {
            uint256 x;
            while (true) {
                x++;
            }
        }
        if (mode == Mode.HugeRevert) {
            assembly {
                revert(0, 1000000)
            }
        }
        calls += 1;
        lastLoanId = loanId;
        lastAgentId = agentId;
        lastOwed = owed;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
