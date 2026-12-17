// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FixedPointMathLib as M} from "solady/src/utils/FixedPointMathLib.sol";

/// @title  Option math in WAD (1e18 = 1), the same formulas as the engine's src/math.ts
/// @notice Black–Scholes with zero rates. Normal CDF by Abramowitz–Stegun 7.1.26 (error < 1.5e-7),
///         as in the engine, so a delta here matches the engine's to that precision.
library OptionMath {
    int256 internal constant WAD = 1e18;
    uint256 internal constant YEAR = 365 days;

    function normCdf(int256 x) internal pure returns (int256) {
        int256 z = M.sDivWad(x < 0 ? -x : x, 1_414213562373095049); // |x| / √2
        int256 t = M.sDivWad(WAD, WAD + M.sMulWad(327591100000000000, z));
        int256 poly = 1_061405429000000000;
        poly = M.sMulWad(t, poly) - 1_453152027000000000;
        poly = M.sMulWad(t, poly) + 1_421413741000000000;
        poly = M.sMulWad(t, poly) - 284496736000000000;
        poly = M.sMulWad(t, poly) + 254829592000000000;
        poly = M.sMulWad(t, poly);
        int256 erf = WAD - M.sMulWad(poly, M.expWad(-M.sMulWad(z, z)));
        return x >= 0 ? (WAD + erf) / 2 : (WAD - erf) / 2;
    }

    /// Years from `seconds_` as a WAD.
    function toYears(uint256 seconds_) internal pure returns (uint256) {
        return (seconds_ * 1e18) / YEAR;
    }

    function _d1(uint256 s, uint256 k, uint256 t, uint256 vol) private pure returns (int256 d1, int256 volSqrtT) {
        volSqrtT = int256(M.mulWad(vol, M.sqrt(t * 1e18)));
        int256 lnSK = M.lnWad(int256(M.divWad(s, k)));
        int256 half = int256(M.mulWad(M.mulWad(vol, vol), t)) / 2;
        d1 = M.sDivWad(lnSK + half, volSqrtT);
    }

    /// Delta per unit: a call in [0, 1], a put in [−1, 0].
    function delta(bool isCall, uint256 s, uint256 k, uint256 t, uint256 vol) internal pure returns (int256) {
        if (t == 0 || vol == 0) {
            if (isCall) return s > k ? WAD : int256(0);
            return s < k ? -WAD : int256(0);
        }
        (int256 d1,) = _d1(s, k, t, vol);
        int256 n = normCdf(d1);
        return isCall ? n : n - WAD;
    }

    /// Price of one option on one unit, in the price's own units.
    function price(bool isCall, uint256 s, uint256 k, uint256 t, uint256 vol) internal pure returns (uint256) {
        if (t == 0 || vol == 0) return isCall ? (s > k ? s - k : 0) : (k > s ? k - s : 0);
        (int256 d1, int256 vst) = _d1(s, k, t, vol);
        int256 d2 = d1 - vst;
        int256 p = isCall
            ? M.sMulWad(int256(s), normCdf(d1)) - M.sMulWad(int256(k), normCdf(d2))
            : M.sMulWad(int256(k), normCdf(-d2)) - M.sMulWad(int256(s), normCdf(-d1));
        return p > 0 ? uint256(p) : 0;
    }
}
