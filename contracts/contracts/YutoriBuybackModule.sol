// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./onchain/HyperCore.sol";

interface ISafeModuleExec {
    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation) external returns (bool success);
}

interface ICoreWriterRaw {
    function sendRawAction(bytes calldata data) external;
}

/// @title  yutori buyback module
/// @notice A Safe module on HyperEVM for the treasury Safe. The books pay their open fees in USDC
///         to the treasury's HyperCore spot account; this module lets the engine move part of that
///         USDC to one fixed address that buys back and burns $YTR, and nothing else:
///         - only `keeper` may call it, and only `pull`;
///         - the USDC can go only to `recipient`, fixed at deploy;
///         - at most `dailyCap` a day (a rolling 24 h window);
///         - the Safe's owners turn it off by disabling the module, as with any Safe module.
///         It cannot move other assets, sign for the Safe, change owners or call anything but
///         HyperCore's spot transfer of USDC.
/// @dev    HyperCore runs the transfer a moment after this call and drops a refused one silently
///         (see HyperCore.sol): the engine checks the recipient's balance, not this call.
contract YutoriBuybackModule {
    ISafeModuleExec public immutable safe;
    address public immutable keeper;
    address public immutable recipient;
    /// USDC per rolling day, 6 decimals.
    uint64 public immutable dailyCap;

    uint64 public windowStart;
    uint64 public usedInWindow;
    uint256 public pulls;
    uint256 public totalPulled; // 6 decimals

    event Pulled(uint256 indexed n, uint256 usdc, uint256 totalPulled, bytes32 ref);

    error NotKeeper();
    error Zero();
    error OverCap(uint256 left);
    error SafeRefused();

    constructor(ISafeModuleExec safe_, address keeper_, address recipient_, uint64 dailyCap_) {
        if (address(safe_) == address(0) || keeper_ == address(0) || recipient_ == address(0) || dailyCap_ == 0) revert Zero();
        safe = safe_;
        keeper = keeper_;
        recipient = recipient_;
        dailyCap = dailyCap_;
    }

    /// What may still be pulled in the current window, 6 decimals.
    function left() public view returns (uint256) {
        if (block.timestamp >= uint256(windowStart) + 1 days) return dailyCap;
        return dailyCap - usedInWindow;
    }

    /// @param usdc USDC to move from the Safe's spot to `recipient`'s spot, 6 decimals.
    /// @param ref  Free reference for the record (the engine's round id).
    function pull(uint64 usdc, bytes32 ref) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (usdc == 0) revert Zero();
        if (block.timestamp >= uint256(windowStart) + 1 days) {
            windowStart = uint64(block.timestamp);
            usedInWindow = 0;
        }
        uint256 room = dailyCap - usedInWindow;
        if (usdc > room) revert OverCap(room);
        usedInWindow += usdc;
        pulls += 1;
        totalPulled += usdc;
        // Spot USDC on HyperCore has 8 decimals.
        bytes memory action = HyperCore.sendAsset(recipient, HyperCore.SPOT_DEX, HyperCore.SPOT_DEX, uint64(usdc) * 100);
        bool ok = safe.execTransactionFromModule(HyperCore.CORE_WRITER, 0, abi.encodeCall(ICoreWriterRaw.sendRawAction, (action)), 0);
        if (!ok) revert SafeRefused();
        emit Pulled(pulls, usdc, totalPulled, ref);
    }
}
