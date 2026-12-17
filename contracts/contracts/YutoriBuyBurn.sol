// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// The few Uniswap v4 PoolManager calls this needs (same ABI as v4-core).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManagerLite {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @title  yutori buy & burn
/// @notice On Elysium: buys $YTR with the HYPE sent along, in the token's Uniswap v4 pool against
///         native HYPE, and burns every token bought in the same transaction. It holds nothing
///         between calls and has no owner: anyone may buy and burn with their own HYPE. The engine
///         sends the open fees here, turned into HYPE, once a day; `usdcSpent` is what that HYPE
///         cost, for the record. `minOut` guards the price: the call reverts below it.
contract YutoriBuyBurn is ReentrancyGuard {
    /// Uniswap v4's lowest price limit plus one (a sell of currency0 down to any price).
    uint160 private constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;

    IPoolManagerLite public immutable poolManager;
    IERC20 public immutable token;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;

    uint256 public rounds;
    uint256 public totalHypeIn;
    uint256 public totalBurned;
    uint256 public totalUsdcSpent; // 6 decimals, as reported by the caller

    event Burned(uint256 indexed round, address indexed from, uint256 hypeIn, uint256 burned, uint256 usdcSpent, bytes32 ref);

    error Zero();
    error NotPoolManager();
    error TooLittle(uint256 got);
    error RefundFailed();

    constructor(IPoolManagerLite poolManager_, IERC20 token_, uint24 fee_, int24 tickSpacing_, address hooks_) {
        if (address(poolManager_) == address(0) || address(token_) == address(0)) revert Zero();
        poolManager = poolManager_;
        token = token_;
        fee = fee_;
        tickSpacing = tickSpacing_;
        hooks = hooks_;
    }

    function poolKey() public view returns (PoolKey memory) {
        return PoolKey(address(0), address(token), fee, tickSpacing, hooks);
    }

    /// The v4 pool id of `poolKey()`.
    function poolId() external view returns (bytes32) {
        return keccak256(abi.encode(poolKey()));
    }

    /// @param minOut    Fewest tokens to accept (after the pool's and its hook's fees).
    /// @param usdcSpent What the HYPE sent cost, in USDC (6 decimals), for the record.
    /// @param ref       Free reference (the engine's round id).
    /// @return burned   Tokens bought and burned.
    function buyAndBurn(uint256 minOut, uint256 usdcSpent, bytes32 ref) external payable nonReentrant returns (uint256 burned) {
        if (msg.value == 0) revert Zero();
        uint256 before = token.balanceOf(address(this));
        uint256 paid = abi.decode(poolManager.unlock(abi.encode(msg.value)), (uint256));
        burned = token.balanceOf(address(this)) - before;
        if (burned < minOut || burned == 0) revert TooLittle(burned);
        IBurnable(address(token)).burn(burned);
        rounds += 1;
        totalHypeIn += paid;
        totalBurned += burned;
        totalUsdcSpent += usdcSpent;
        emit Burned(rounds, msg.sender, paid, burned, usdcSpent, ref);
        // HYPE the pool did not take (a price limit reached) goes back.
        if (paid < msg.value) {
            (bool ok,) = msg.sender.call{value: msg.value - paid}("");
            if (!ok) revert RefundFailed();
        }
    }

    /// The swap, inside the PoolManager's lock: sell all the HYPE for tokens, pay, take.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        uint256 amountIn = abi.decode(data, (uint256));
        int256 delta = poolManager.swap(poolKey(), SwapParams(true, -int256(amountIn), MIN_SQRT_PRICE_PLUS_ONE), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        uint256 pay = d0 < 0 ? uint256(uint128(-d0)) : 0;
        uint256 got = d1 > 0 ? uint256(uint128(d1)) : 0;
        if (pay > 0) poolManager.settle{value: pay}();
        if (got > 0) poolManager.take(address(token), address(this), got);
        return abi.encode(pay);
    }
}
