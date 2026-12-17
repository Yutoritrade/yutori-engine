// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {OptionMath} from "./OptionMath.sol";
import {ShapeMath} from "./ShapeMath.sol";

/// @title  The shapes book's quote, as a linked library (keeps the book under the size limit)
/// @notice The pricing module gives the vol only (its at-the-money quote: the same vol it would
///         price either leg at); the strikes and the size come from here, so the book never takes a
///         module's word for a shape.
library ShapeOps {
    uint256 internal constant MIN_VOL = 0.05e18;
    uint256 internal constant MAX_VOL = 5e18;
    uint256 internal constant HIP3_MIN_VOL = 0.25e18;
    uint256 internal constant MIN_MONEYNESS = 0.5e18;
    uint256 internal constant MAX_MONEYNESS = 2e18;
    /// A shape worth less than this share of the price per unit is too far out to size sensibly.
    uint256 internal constant MIN_PREMIUM = 1e13; // 1e-5
    /// The pricing modules' cushion over realized vol (PricingV3: 1.10). A spread is priced at the
    /// dearer of the vol and the vol without it: deep in the money a higher vol makes a spread
    /// cheaper, and the cushion must never work for the trader.
    uint256 internal constant CUSHION = 1.1e18;

    error BadQuote();
    error TooLarge();

    /// Strikes and size of a shape bought for `budget` (USD·1e6) at `px` and `vol`.
    function quote(uint8 shape, uint256 m1, uint256 m2, uint64 expiry, uint256 budget, uint256 px, uint256 vol, uint8 maxSizeX, bool hip3)
        external
        view
        returns (uint256 k1, uint256 k2, uint256 units)
    {
        if (vol < (hip3 ? HIP3_MIN_VOL : MIN_VOL) || vol > MAX_VOL) revert BadQuote();
        if (m1 < MIN_MONEYNESS || m1 > MAX_MONEYNESS || m2 < MIN_MONEYNESS || m2 > MAX_MONEYNESS) revert BadQuote();
        if (!ShapeMath.strikesOk(shape, m1, m2)) revert BadQuote();
        k1 = (px * m1) / 1e18;
        k2 = (px * m2) / 1e18;
        uint256 t = OptionMath.toYears(expiry - block.timestamp);
        uint256 premium = ShapeMath.price(shape, px, k1, k2, t, vol);
        if (shape == ShapeMath.CALL_SPREAD || shape == ShapeMath.PUT_SPREAD) {
            uint256 bare = ShapeMath.price(shape, px, k1, k2, t, (vol * 1e18) / CUSHION);
            if (bare > premium) premium = bare;
        }
        if (premium * 1e18 < MIN_PREMIUM * px) revert BadQuote();
        units = (budget * 1e12 * 1e18) / premium;
        if ((units * px) / 1e18 > uint256(maxSizeX) * budget * 1e12) revert TooLarge();
    }
}
