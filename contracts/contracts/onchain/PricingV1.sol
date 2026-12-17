// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {FixedPointMathLib as M} from "solady/src/utils/FixedPointMathLib.sol";
import {HyperCore} from "./HyperCore.sol";
import {IPricing} from "./IModules.sol";
import {Market} from "./BookOps.sol";
import {OptionMath} from "./OptionMath.sol";

interface IBookMarkets {
    function market(uint256 id) external view returns (Market memory);
}

/**
 * @title  Pricing from Hyperliquid's own oracle, kept on chain
 * @notice Realized volatility the way the engine's best setting reads it: hourly prices, an EWMA
 *         whose half-life grows with the option's term (max(24 h, 12 h per day of term), so a
 *         7-day option looks at about two weeks and a 30-day one at about two months), times a
 *         cushion (1.10 in the first version).
 *
 *         Anyone records each market's oracle price once an hour, in the first minute of the hour
 *         only: whoever records first can choose the moment, so the window is kept short enough
 *         that the cushion outweighs any choice (a 60 s window lowers the read vol by about 5% at
 *         worst). Each record updates eight EWMA accumulators with half-lives from 1 to 183 days;
 *         a quote reads the two around the half-life it needs, with the move since the last
 *         record folded in, so a jump not yet recorded still prices the option. Nothing here has an owner: a new setting is a new module, and an
 *         option keeps the module it was opened with.
 * @dev    A gap of k hours between records counts as k hours of the same variance (its squared
 *         return over k), so a late record neither hides nor inflates a move. A gap past
 *         MAX_GAP_HOURS starts the series over: prices that old say nothing about today. A term
 *         is quoted only once the series is as old as the half-life it needs: a year-long option
 *         is never priced on a week of history.
 */
contract PricingV1 is IPricing {
    IBookMarkets public immutable book;
    /// The cushion over realized vol (WAD).
    uint256 public immutable markup;

    uint256 public constant SAMPLES = 8;
    /// Records are taken in the first this many seconds of each hour.
    uint256 public constant RECORD_WINDOW = 60;
    /// History needed before any quote: 8 days of hourly prices.
    uint256 public constant WARMUP_HOURS = 192;
    /// No quote when the last record is older than this.
    uint256 public constant STALE_HOURS = 2;
    /// A longer gap starts the series over.
    uint256 public constant MAX_GAP_HOURS = 48;
    uint256 internal constant HOURS_PER_YEAR = 8760;
    uint256 internal constant MIN_VOL = 0.05e18;
    /// HIP-3 markets: the deployer could hold its oracle still at every record for days; never
    /// priced below this, whatever the history says.
    uint256 public constant HIP3_MIN_VOL = 0.25e18;
    uint256 internal constant MAX_VOL = 5e18;

    struct Series {
        uint64 lastPx; // oracle price, read units
        uint32 lastHour;
        uint32 firstHour;
        uint32 samples;
        // Per half-life: EWMA of hourly squared log returns (WAD) and its weight (WAD).
        uint128[SAMPLES] v;
        uint128[SAMPLES] w;
    }

    mapping(uint32 => Series) internal _series;

    event Recorded(uint32 indexed marketId, uint32 hour, uint64 px);
    event Restarted(uint32 indexed marketId, uint32 hour);

    error NotNow();
    error Done();
    error NoPrice();
    error NotWarm();
    error Stale();
    error VolOutOfRange(uint256 vol);
    error Worthless();
    error BadTerm();

    constructor(IBookMarkets book_, uint256 markup_) {
        if (markup_ < 1e18 || markup_ > 2e18) revert BadTerm();
        book = book_;
        markup = markup_;
    }

    /// The half-lives, in hours: 1, 2, 4, 7, 14, 30, 60 and 183 days.
    function halfLife(uint256 i) public pure returns (uint256) {
        return [uint256(24), 48, 96, 168, 336, 720, 1440, 4392][i];
    }

    // ── recording ────────────────────────────────────────────────────────────

    /// Record a market's oracle price for this hour. Anyone may; the pool's keepers do every hour.
    function record(uint32 marketId) external {
        if (block.timestamp % 1 hours >= RECORD_WINDOW) revert NotNow();
        _record(marketId, true);
    }

    /// Record several markets in one transaction: the keepers' way, one send an hour instead of one
    /// per market inside a 60-second window. A market already in this hour, with no price, or not
    /// listed is skipped, never fails the rest; `lastHours` says what went in.
    function recordMany(uint32[] calldata marketIds) external returns (uint256 n) {
        if (block.timestamp % 1 hours >= RECORD_WINDOW) revert NotNow();
        for (uint256 i; i < marketIds.length; i++) {
            if (_record(marketIds[i], false)) n++;
        }
    }

    /// The hour each market was last recorded in (0: never).
    function lastHours(uint32[] calldata marketIds) external view returns (uint32[] memory hours_) {
        hours_ = new uint32[](marketIds.length);
        for (uint256 i; i < marketIds.length; i++) {
            Series storage s = _series[marketIds[i]];
            if (s.samples != 0) hours_[i] = s.lastHour;
        }
    }

    /// `strict`: a market that cannot be recorded reverts; otherwise it is skipped (false).
    function _record(uint32 marketId, bool strict) internal returns (bool) {
        uint32 hour = uint32(block.timestamp / 1 hours);
        Series storage s = _series[marketId];
        if (s.samples != 0 && hour <= s.lastHour) {
            if (strict) revert Done();
            return false;
        }
        uint64 px;
        if (strict) {
            px = HyperCore.oraclePx(book.market(marketId).readId);
        } else {
            try book.market(marketId) returns (Market memory m) {
                // A failed price read is skipped too: one broken market never holds up the others.
                try this.pxOf(m.readId) returns (uint64 p) {
                    px = p;
                } catch {
                    return false;
                }
            } catch {
                return false;
            }
        }
        if (px == 0) {
            if (strict) revert NoPrice();
            return false;
        }
        uint256 gap = s.samples == 0 ? 0 : hour - s.lastHour;
        if (gap == 0 || gap > MAX_GAP_HOURS) {
            if (gap != 0) emit Restarted(marketId, hour);
            delete _series[marketId];
            s.firstHour = hour;
        } else {
            int256 r = M.lnWad(int256(M.divWad(px, s.lastPx)));
            uint256 r2PerHour = M.mulWad(uint256(r < 0 ? -r : r), uint256(r < 0 ? -r : r)) / gap;
            for (uint256 i; i < SAMPLES; i++) {
                // λ^gap with λ = 0.5^(1/halfLife): the weight older hours keep.
                uint256 keep = uint256(M.expWad(-int256((693147180559945309 * gap) / halfLife(i))));
                uint256 fresh = 1e18 - keep;
                s.v[i] = uint128(M.mulWad(s.v[i], keep) + M.mulWad(r2PerHour, fresh));
                s.w[i] = uint128(M.mulWad(s.w[i], keep) + fresh);
            }
        }
        s.lastPx = px;
        s.lastHour = hour;
        s.samples += 1;
        emit Recorded(marketId, hour, px);
        return true;
    }

    /// The oracle price read, as an external call so a batch can catch a read that fails.
    function pxOf(uint32 readId) external view returns (uint64) {
        return HyperCore.oraclePx(readId);
    }

    // ── reading ──────────────────────────────────────────────────────────────

    /// The vol a new option on `marketId` expiring at `expiry` is priced at (annualized WAD).
    function volFor(uint32 marketId, uint64 expiry) public view returns (uint256 vol) {
        Series storage s = _series[marketId];
        uint256 hour = block.timestamp / 1 hours;
        if (s.samples < WARMUP_HOURS || hour - s.firstHour < WARMUP_HOURS) revert NotWarm();
        if (hour - s.lastHour > STALE_HOURS) revert Stale();
        if (expiry <= block.timestamp) revert BadTerm();
        uint256 want = (uint256(expiry) - block.timestamp) / 2 hours; // 12 h per day of term
        if (want < 24) want = 24;
        if (hour - s.firstHour < want) revert NotWarm(); // not enough history for this term yet
        // The move since the last record, as a record now would count it.
        Market memory mk = book.market(marketId);
        uint64 px = HyperCore.oraclePx(mk.readId);
        if (px == 0) revert NoPrice();
        // Weighted by the time it really took: a move of a few minutes is a few minutes of variance,
        // not an hour's (a floor keeps the division sane right after a record).
        uint256 since = block.timestamp - uint256(s.lastHour) * 1 hours;
        if (since < 60) since = 60;
        int256 r = M.lnWad(int256(M.divWad(px, s.lastPx)));
        uint256 pending = (M.mulWad(uint256(r < 0 ? -r : r), uint256(r < 0 ? -r : r)) * 1 hours) / since;
        uint256 perHour = _variance(s, want, pending, since);
        // The pending move may only raise the read, never lower it: a trader could otherwise open
        // at a moment the price is back where it was recorded and fold a quiet stretch in.
        uint256 recorded = _variance(s, want, 0, 0);
        if (recorded > perHour) perHour = recorded;
        vol = M.mulWad(M.sqrt(perHour * HOURS_PER_YEAR * 1e18), markup);
        if (mk.dex != 0 && vol < HIP3_MIN_VOL) vol = HIP3_MIN_VOL;
        if (vol < MIN_VOL || vol > MAX_VOL) revert VolOutOfRange(vol);
    }

    /// Hourly variance at half-life `h` hours: between the two accumulators around it, linear in
    /// the log of the half-life, each with the pending move folded in.
    function _variance(Series storage s, uint256 h, uint256 pending, uint256 since) internal view returns (uint256) {
        if (h <= halfLife(0)) return _at(s, 0, pending, since);
        if (h >= halfLife(SAMPLES - 1)) return _at(s, SAMPLES - 1, pending, since);
        uint256 i = 1;
        while (halfLife(i) < h) i++;
        uint256 lo = halfLife(i - 1);
        uint256 hi = halfLife(i);
        uint256 t = uint256(M.lnWad(int256((h * 1e18) / lo))) * 1e18 / uint256(M.lnWad(int256((hi * 1e18) / lo)));
        uint256 a = _at(s, i - 1, pending, since);
        uint256 b = _at(s, i, pending, since);
        return M.mulWad(a, 1e18 - t) + M.mulWad(b, t);
    }

    function _at(Series storage s, uint256 i, uint256 pending, uint256 since) internal view returns (uint256) {
        uint256 keep = uint256(M.expWad(-int256((693147180559945309 * since) / (halfLife(i) * 1 hours))));
        uint256 v = M.mulWad(s.v[i], keep) + M.mulWad(pending, 1e18 - keep);
        uint256 w = M.mulWad(s.w[i], keep) + (1e18 - keep);
        return M.divWad(v, w);
    }

    function series(uint32 marketId) external view returns (uint64 lastPx, uint32 lastHour, uint32 firstHour, uint32 samples) {
        Series storage s = _series[marketId];
        return (s.lastPx, s.lastHour, s.firstHour, s.samples);
    }

    // ── quoting ──────────────────────────────────────────────────────────────

    /// @inheritdoc IPricing
    function quote(uint32 marketId, bool isCall, uint256 moneyness, uint64 expiry, uint256 budget, uint256 px)
        external
        view
        returns (uint256 strike, uint256 units, uint256 vol)
    {
        vol = volFor(marketId, expiry);
        strike = (px * moneyness) / 1e18;
        uint256 premium = OptionMath.price(isCall, px, strike, OptionMath.toYears(expiry - block.timestamp), vol);
        if (premium == 0) revert Worthless();
        units = (budget * 1e12 * 1e18) / premium;
    }
}
