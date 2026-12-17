// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// The few Uniswap v4 PoolManager pieces the Elysium book uses (same ABI as v4-core).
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

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// One pool on a route, read from the token's side: `zeroForOne` is true when the coin coming in
/// (the token on the first hop, then what the hop before paid out) is the pool's currency0.
struct Hop {
    PoolKey key;
    bool zeroForOne;
}

library V4 {
    /// PoolManager's `pools` mapping sits at this slot; a pool's Slot0 is the first word of its state.
    uint256 internal constant POOLS_SLOT = 6;
    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE = 1461446703485210103287273052203988822378723970341;
    uint256 internal constant Q128 = 1 << 128;

    function id(PoolKey memory key) internal pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    /// The pool's sqrt price (Q64.96); zero when it was never initialized.
    function sqrtPrice(IPoolManager pm, PoolKey memory key) internal view returns (uint160) {
        bytes32 slot = keccak256(abi.encode(id(key), POOLS_SLOT));
        return uint160(uint256(pm.extsload(slot)));
    }

    /// What one raw unit of the coin coming in is worth in raw units of the coin going out, Q128.
    /// Zero when the pool has no price.
    function hopPrice(IPoolManager pm, Hop memory h) internal view returns (uint256) {
        uint256 sp = sqrtPrice(pm, h.key);
        if (sp == 0) return 0;
        // currency1 per currency0 = sp² / 2^192, as Q128: sp² / 2^64.
        uint256 p = mulDiv(sp, sp, 1 << 64);
        if (p == 0) return 0;
        return h.zeroForOne ? p : mulDiv(Q128, Q128, p);
    }

    /// What the coin coming in on `h` is, and what goes out.
    function ends(Hop memory h) internal pure returns (address tokenIn, address tokenOut) {
        return h.zeroForOne ? (h.key.currency0, h.key.currency1) : (h.key.currency1, h.key.currency0);
    }

    /// floor(a·b/d) with a 512-bit product (Remco Bloemen's, as in Uniswap's FullMath).
    function mulDiv(uint256 a, uint256 b, uint256 d) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(d > 0);
                assembly {
                    result := div(prod0, d)
                }
                return result;
            }
            require(d > prod1);
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, d)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = d & (~d + 1);
            assembly {
                d := div(d, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * d) ^ 2;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            inv *= 2 - d * inv;
            result = prod0 * inv;
        }
    }
}
