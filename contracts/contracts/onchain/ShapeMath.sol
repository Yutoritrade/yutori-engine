// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {OptionMath} from "./OptionMath.sol";

/// What a shapes module sees of an option. Sizes and prices are WADs, money is USD·1e6.
struct ShapeView {
    uint8 shape;
    uint256 strike;
    uint256 strike2;
    uint256 units; // the shape's size in coin units: one unit is one of each leg
    uint256 vol;
    uint64 openedAt;
    uint64 expiry;
    uint256 budget;
    uint8 shrinks;
}

/// @title  Two-leg option shapes, every leg at the same vol (the engine's src/shapes.ts)
/// @notice CALL_SPREAD: a call at `strike` less a call at `strike2` (above it).
///         PUT_SPREAD: a put at `strike` less a put at `strike2` (below it).
///         STRADDLE: a put and a call, both at `strike` (`strike2` is the same).
///         STRANGLE: a put at `strike` and a call at `strike2` (above it).
///         Each is bought for its budget and never owes more: a spread's short leg only caps it.
library ShapeMath {
    uint8 internal constant CALL_SPREAD = 1;
    uint8 internal constant PUT_SPREAD = 2;
    uint8 internal constant STRADDLE = 3;
    uint8 internal constant STRANGLE = 4;

    /// How many options a shape is, for the fee: two for a straddle or a strangle (a put and a call), one for a spread.
    function legs(uint8 shape) internal pure returns (uint256) {
        return shape == STRADDLE || shape == STRANGLE ? 2 : 1;
    }

    /// The strikes in the order the shape needs them, with room between the legs of a spread or a
    /// strangle (at least 1% of the price) so it is a real shape and not two copies of one leg.
    function strikesOk(uint8 shape, uint256 m1, uint256 m2) internal pure returns (bool) {
        if (shape == STRADDLE) return m2 == m1;
        if (shape == PUT_SPREAD) return m1 >= m2 + 0.01e18;
        if (shape == CALL_SPREAD || shape == STRANGLE) return m2 >= m1 + 0.01e18;
        return false;
    }

    /// Price of one unit of the shape.
    function price(uint8 shape, uint256 s, uint256 k1, uint256 k2, uint256 t, uint256 vol) internal pure returns (uint256) {
        if (shape == CALL_SPREAD) return _sub(OptionMath.price(true, s, k1, t, vol), OptionMath.price(true, s, k2, t, vol));
        if (shape == PUT_SPREAD) return _sub(OptionMath.price(false, s, k1, t, vol), OptionMath.price(false, s, k2, t, vol));
        return OptionMath.price(false, s, k1, t, vol) + OptionMath.price(true, s, k2, t, vol);
    }

    /// Delta of one unit: a call spread in [0, 1], a put spread in [−1, 0], the others in [−1, 1].
    function delta(uint8 shape, uint256 s, uint256 k1, uint256 k2, uint256 t, uint256 vol) internal pure returns (int256) {
        if (shape == CALL_SPREAD) return OptionMath.delta(true, s, k1, t, vol) - OptionMath.delta(true, s, k2, t, vol);
        if (shape == PUT_SPREAD) return OptionMath.delta(false, s, k1, t, vol) - OptionMath.delta(false, s, k2, t, vol);
        return OptionMath.delta(false, s, k1, t, vol) + OptionMath.delta(true, s, k2, t, vol);
    }

    /// The most a shape of `units` may hold, long and short.
    function bounds(uint8 shape, int256 units) internal pure returns (int256 lo, int256 hi) {
        if (shape == CALL_SPREAD) return (0, units);
        if (shape == PUT_SPREAD) return (-units, 0);
        return (-units, units);
    }

    function _sub(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : 0;
    }
}
