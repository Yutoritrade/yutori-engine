// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {OptionMath} from "./OptionMath.sol";
import {ShapeMath, ShapeView} from "./ShapeMath.sol";

/// Runs a shape: what to hold, when to trade, when to shrink. It only proposes: the shapes book
/// clamps every target to the shape's own bounds and keeps the floor whatever it says.
interface IShapeHedge {
    /// Signed size to hold at `px` (WAD; positive long).
    function target(ShapeView calldata o, uint256 px, uint256 now_) external view returns (int256);

    /// Trade only when the gap to target is more than this share of the shape's size (WAD).
    function band() external view returns (uint256);

    /// Close this share of the budget before the floor, to leave room for slippage (WAD).
    function floorBuffer() external view returns (uint256);

    /// A smaller size to shrink to near the floor, or the current size to leave it.
    function shrinkTo(ShapeView calldata o, uint256 px, int256 equity, uint256 now_) external view returns (uint256);
}

/// @title  Hedge for shapes v1: HedgeV1's rules on a two-leg shape
/// @notice Hold the shape's delta; trade when the gap passes 5% of its size; close 3% before the
///         budget runs out; near the floor (70% and 90% of the budget lost) shrink to a smaller
///         shape of the same strikes and expiry. Fixed once deployed.
contract HedgeShapesV1 is IShapeHedge {
    uint256 public constant BAND = 0.05e18;
    uint256 public constant FLOOR_BUFFER = 0.03e18;
    uint256 public constant SHRINK_SPEND = 0.8e18;
    uint256 public constant SHRINK_MAX = 0.5e18;
    uint256 public constant SHRINK_MIN_LEFT = 1 hours;

    function band() external pure returns (uint256) {
        return BAND;
    }

    function floorBuffer() external pure returns (uint256) {
        return FLOOR_BUFFER;
    }

    function target(ShapeView calldata o, uint256 px, uint256 now_) external pure returns (int256) {
        uint256 t = now_ >= o.expiry ? 0 : OptionMath.toYears(o.expiry - now_);
        return (int256(o.units) * ShapeMath.delta(o.shape, px, o.strike, o.strike2, t, o.vol)) / 1e18;
    }

    function _level(uint8 shrinks) private pure returns (uint256) {
        if (shrinks == 0) return 0.7e18;
        if (shrinks == 1) return 0.9e18;
        return 0;
    }

    function shrinkTo(ShapeView calldata o, uint256 px, int256 equity, uint256 now_) external pure returns (uint256) {
        uint256 level = _level(o.shrinks);
        if (level == 0 || now_ + SHRINK_MIN_LEFT >= o.expiry) return o.units;
        int256 budget = int256(o.budget);
        int256 floor = -(budget * int256(1e18 - FLOOR_BUFFER)) / 1e18;
        if (equity > -(budget * int256(level)) / 1e18 || equity <= floor) return o.units;
        uint256 room = uint256(equity - floor) * 1e12;
        uint256 premium = ShapeMath.price(o.shape, px, o.strike, o.strike2, OptionMath.toYears(o.expiry - now_), o.vol);
        if (premium == 0) return o.units;
        uint256 byRoom = (room * SHRINK_SPEND) / premium;
        uint256 half = (o.units * SHRINK_MAX) / 1e18;
        return byRoom < half ? byRoom : half;
    }
}
