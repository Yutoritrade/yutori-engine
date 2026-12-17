// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IPoolManager, PoolKey, SwapParams, V4} from "./V4.sol";

/// @title  HYPE ⇄ USDC on Elysium, for the site's Deposit and Withdraw
/// @notice One Uniswap V4 pool (native HYPE / USDC), exact in, the caller's own minimum out. The
///         caller pays in and is paid out in the same transaction: this contract holds nothing
///         between calls and has no owner.
contract ElySwap {
    using SafeERC20 for IERC20;

    IPoolManager public immutable poolManager;
    IERC20 public immutable usdc;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;

    error Short(uint256 got, uint256 min);
    error Late();
    error Zero();
    error NotPoolManager();
    error BadPool();

    event Swapped(address indexed who, bool hypeIn, uint256 amountIn, uint256 amountOut);

    constructor(IPoolManager poolManager_, IERC20 usdc_, uint24 fee_, int24 tickSpacing_, address hooks_) {
        // Native HYPE (address 0) sorts first: the pool is (HYPE, USDC).
        if (address(usdc_) == address(0)) revert BadPool();
        poolManager = poolManager_;
        usdc = usdc_;
        fee = fee_;
        tickSpacing = tickSpacing_;
        hooks = hooks_;
    }

    function key() public view returns (PoolKey memory) {
        return PoolKey(address(0), address(usdc), fee, tickSpacing, hooks);
    }

    /// Sell all the HYPE sent for USDC, to the caller.
    function hypeToUsdc(uint256 minOut, uint256 deadline) external payable returns (uint256 out) {
        if (block.timestamp > deadline) revert Late();
        if (msg.value == 0) revert Zero();
        out = abi.decode(poolManager.unlock(abi.encode(true, msg.value, msg.sender)), (uint256));
        if (out < minOut) revert Short(out, minOut);
        emit Swapped(msg.sender, true, msg.value, out);
    }

    /// Sell `amount` USDC (approved to this contract) for HYPE, to the caller.
    function usdcToHype(uint256 amount, uint256 minOut, uint256 deadline) external returns (uint256 out) {
        if (block.timestamp > deadline) revert Late();
        if (amount == 0) revert Zero();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        out = abi.decode(poolManager.unlock(abi.encode(false, amount, msg.sender)), (uint256));
        if (out < minOut) revert Short(out, minOut);
        emit Swapped(msg.sender, false, amount, out);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (bool hypeIn, uint256 amountIn, address to) = abi.decode(data, (bool, uint256, address));
        // HYPE in is currency0: zeroForOne.
        int256 delta = poolManager.swap(
            key(), SwapParams(hypeIn, -int256(amountIn), hypeIn ? V4.MIN_SQRT_PRICE_PLUS_ONE : V4.MAX_SQRT_PRICE_MINUS_ONE), ""
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        int128 paidIn = hypeIn ? d0 : d1;
        int128 got = hypeIn ? d1 : d0;
        // An exact-in swap that ran into its price limit took less than it was given.
        if (paidIn != -int128(int256(amountIn)) || got <= 0) revert Short(0, 1);
        uint256 out = uint256(uint128(got));
        if (hypeIn) {
            poolManager.settle{value: amountIn}();
            poolManager.take(address(usdc), to, out);
        } else {
            poolManager.sync(address(usdc));
            usdc.safeTransfer(address(poolManager), amountIn);
            poolManager.settle();
            poolManager.take(address(0), to, out);
        }
        return abi.encode(out);
    }
}
