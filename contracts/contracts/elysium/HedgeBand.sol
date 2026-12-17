// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IHedge, OptionView} from "../onchain/IModules.sol";
import {OptionMath} from "../onchain/OptionMath.sol";

/// @title  Hedge v1 with its band set at deployment
/// @notice HedgeV1's rules (hold the delta, close 3% before the budget runs out, shrink at 70% and
///         90% of it lost), trading only when the gap passes `band` of the option's size. For pools
///         whose fees and hooks take over 1% a trade, a wider band trades less often for the same
///         cover. Fixed once deployed.
contract HedgeBand is IHedge {
    uint256 public constant FLOOR_BUFFER = 0.03e18;
    uint256 public constant SHRINK_SPEND = 0.8e18;
    uint256 public constant SHRINK_MAX = 0.5e18;
    uint256 public constant SHRINK_MIN_LEFT = 1 hours;
    /// Trade when the gap to target passes this share of the option's size (WAD; the book keeps it within 1%-25%).
    uint256 public immutable BAND;

    error BadBand();

    constructor(uint256 band_) {
        if (band_ < 0.01e18 || band_ > 0.25e18) revert BadBand();
        BAND = band_;
    }

    function band() external view returns (uint256) {
        return BAND;
    }

    function floorBuffer() external pure returns (uint256) {
        return FLOOR_BUFFER;
    }

    function target(OptionView calldata o, uint256 px, uint256 now_) external pure returns (int256) {
        uint256 t = now_ >= o.expiry ? 0 : OptionMath.toYears(o.expiry - now_);
        return (int256(o.units) * OptionMath.delta(o.isCall, px, o.strike, t, o.vol)) / 1e18;
    }

    function _level(uint8 shrinks) private pure returns (uint256) {
        if (shrinks == 0) return 0.7e18;
        if (shrinks == 1) return 0.9e18;
        return 0;
    }

    function shrinkTo(OptionView calldata o, uint256 px, int256 equity, uint256 now_) external pure returns (uint256) {
        uint256 level = _level(o.shrinks);
        if (level == 0 || now_ + SHRINK_MIN_LEFT >= o.expiry) return o.units;
        int256 budget = int256(o.budget);
        int256 floor = -(budget * int256(1e18 - FLOOR_BUFFER)) / 1e18;
        if (equity > -(budget * int256(level)) / 1e18 || equity <= floor) return o.units;
        uint256 room = uint256(equity - floor) * 1e12;
        uint256 premium = OptionMath.price(o.isCall, px, o.strike, OptionMath.toYears(o.expiry - now_), o.vol);
        if (premium == 0) return o.units;
        uint256 byRoom = (room * SHRINK_SPEND) / premium;
        uint256 half = (o.units * SHRINK_MAX) / 1e18;
        return byRoom < half ? byRoom : half;
    }
}
