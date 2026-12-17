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
 * Version 4 of the pricing module. Over V3: the cushion follows the term (realized variance ran past
 * the forecast on a day and stayed under it over months, reports/replication); an option larger than
 * the market's cap is quoted at the cap instead of refused, and costs less than its budget.
 *
 * @title  Pricing from Hyperliquid's own oracle, kept on chain, started from past hours (v4)
 * @notice PricingV1, plus a one-time start: before `seal` the deployer loads each market's past
 *         hourly prices (Hyperliquid's hourly candles, in the calldata for anyone to check), so
 *         quotes start at once instead of after eight days of records. `seal` checks each loaded
 *         market ends at the live oracle price, then removes the deployer for good; nothing is
 *         recorded or quoted before it.
 *
 *          Realized volatility the way the engine's best setting reads it: hourly prices, an EWMA
 *         whose half-life grows with the option's term (max(24 h, 12 h per day of term), so a
 *         7-day option looks at about two weeks and a 30-day one at about two months), times a
 *         cushion set by the term (`markupFor`).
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
contract PricingV4 is IPricing {
    IBookMarkets public immutable book;
    uint256 public constant SAMPLES = 8;
    /// Records are taken in the first this many seconds of each hour.
    uint256 public constant RECORD_WINDOW = 20;
    /// This many records in a row at the very same price: the feed is taken as stuck, no quote.
    uint256 public constant FROZEN_RECORDS = 6;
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
        uint16 still; // records in a row at the same price as the one before
        // Per half-life: EWMA of hourly squared log returns (WAD) and its weight (WAD).
        uint128[SAMPLES] v;
        uint128[SAMPLES] w;
    }

    mapping(uint32 => Series) internal _series;
    uint32[] internal _seeded;

    /// Who may load past hours, until `seal`; zero after.
    address public seeder;
    /// Once true: no more history is loaded, records and quotes run, and nobody holds any power.
    bool public isSealed;
    /// A seeded market's last price must sit within this of the live oracle at `seal` (WAD).
    uint256 public constant SEAL_TOLERANCE = 0.1e18;

    event Recorded(uint32 indexed marketId, uint32 hour, uint64 px);
    event Restarted(uint32 indexed marketId, uint32 hour);
    event Seeded(uint32 indexed marketId, uint32 fromHour, uint32 count);
    event Sealed();

    error NotSeeder();
    error NotSealed();
    error AlreadySealed();
    error BadSeed();
    error SeedOff(uint32 marketId);
    error NotNow();
    error Done();
    error NoPrice();
    error NotWarm();
    error Stale();
    error Frozen();
    error VolOutOfRange(uint256 vol);
    error Worthless();
    error BadTerm();

    constructor(IBookMarkets book_, address seeder_) {
        book = book_;
        seeder = seeder_;
    }

    // ── history, once ────────────────────────────────────────────────────────

    /// Load a market's past hourly prices (read units), oldest first, from `fromHour` on, one per
    /// hour with no gaps: the same update a record makes, so the series reads as if it had been
    /// recorded all along. In chunks: a chunk continues where the last one ended. Only hours already
    /// past, only before `seal`. The prices are in the calldata for anyone to check against
    /// Hyperliquid's own hourly candles.
    function seed(uint32 marketId, uint32 fromHour, uint64[] calldata pxs) external {
        if (msg.sender != seeder) revert NotSeeder();
        if (isSealed) revert AlreadySealed();
        uint256 n = pxs.length;
        if (n == 0 || uint256(fromHour) + n > block.timestamp / 1 hours) revert BadSeed();
        book.market(marketId); // listed
        Series storage s = _series[marketId];
        uint256 i;
        if (s.samples == 0) {
            if (pxs[0] == 0) revert BadSeed();
            _seeded.push(marketId);
            s.firstHour = fromHour;
            s.lastHour = fromHour;
            s.lastPx = pxs[0];
            s.samples = 1;
            i = 1;
        } else if (fromHour != s.lastHour + 1) {
            revert BadSeed();
        }
        uint256 start = i;
        // Every step is one hour: the weights each accumulator keeps are the same at every step.
        uint256[SAMPLES] memory keep;
        uint256[SAMPLES] memory v;
        uint256[SAMPLES] memory w;
        for (uint256 k; k < SAMPLES; k++) {
            keep[k] = uint256(M.expWad(-int256(693147180559945309 / halfLife(k))));
            v[k] = s.v[k];
            w[k] = s.w[k];
        }
        uint256 last = s.lastPx;
        uint256 still = s.still;
        for (; i < n; i++) {
            uint256 px = pxs[i];
            if (px == 0) revert BadSeed();
            still = px == last ? still + 1 : 0;
            int256 r = M.lnWad(int256(M.divWad(px, last)));
            uint256 r2 = M.mulWad(uint256(r < 0 ? -r : r), uint256(r < 0 ? -r : r));
            for (uint256 k; k < SAMPLES; k++) {
                v[k] = M.mulWad(v[k], keep[k]) + M.mulWad(r2, 1e18 - keep[k]);
                w[k] = M.mulWad(w[k], keep[k]) + (1e18 - keep[k]);
            }
            last = px;
        }
        for (uint256 k; k < SAMPLES; k++) {
            s.v[k] = uint128(v[k]);
            s.w[k] = uint128(w[k]);
        }
        s.lastPx = uint64(last);
        s.still = uint16(still > type(uint16).max ? type(uint16).max : still);
        s.lastHour = uint32(uint256(fromHour) + n - 1);
        s.samples += uint32(n - start);
        emit Seeded(marketId, fromHour, uint32(n));
    }

    /// Every market that was loaded, in the order it was first loaded.
    function seededMarkets() external view returns (uint32[] memory) {
        return _seeded;
    }

    /// End the loading for good. Every loaded market must end close to now and at the live oracle's
    /// price: a slip in units or a stale tail stops the seal, not a quote. None can be left out.
    function seal() external {
        if (msg.sender != seeder) revert NotSeeder();
        if (isSealed) revert AlreadySealed();
        uint256 hour = block.timestamp / 1 hours;
        for (uint256 i; i < _seeded.length; i++) {
            uint32 id = _seeded[i];
            Series storage s = _series[id];
            if (s.samples < WARMUP_HOURS || hour - s.lastHour > STALE_HOURS) revert SeedOff(id);
            uint256 live = HyperCore.oraclePx(book.market(id).readId);
            uint256 lo = M.mulWad(live, 1e18 - SEAL_TOLERANCE);
            uint256 hi = M.mulWad(live, 1e18 + SEAL_TOLERANCE);
            if (s.lastPx < lo || s.lastPx > hi) revert SeedOff(id);
        }
        isSealed = true;
        seeder = address(0);
        emit Sealed();
    }

    /// The half-lives, in hours: 1, 2, 4, 7, 14, 30, 60 and 183 days.
    function halfLife(uint256 i) public pure returns (uint256) {
        return [uint256(24), 48, 96, 168, 336, 720, 1440, 4392][i];
    }

    // ── recording ────────────────────────────────────────────────────────────

    /// Record a market's oracle price for this hour. Anyone may; the pool's keepers do every hour.
    function record(uint32 marketId) external {
        if (!isSealed) revert NotSealed();
        if (block.timestamp % 1 hours >= RECORD_WINDOW) revert NotNow();
        _record(marketId, true);
    }

    /// Record several markets in one transaction: the keepers' way, one send an hour instead of one
    /// per market inside a 60-second window. A market already in this hour, with no price, or not
    /// listed is skipped, never fails the rest; `lastHours` says what went in.
    function recordMany(uint32[] calldata marketIds) external returns (uint256 n) {
        if (!isSealed) revert NotSealed();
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
            s.still = px == s.lastPx ? (s.still == type(uint16).max ? s.still : s.still + 1) : 0;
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
        if (!isSealed) revert NotSealed();
        Series storage s = _series[marketId];
        uint256 hour = block.timestamp / 1 hours;
        if (s.samples < WARMUP_HOURS || hour - s.firstHour < WARMUP_HOURS) revert NotWarm();
        if (hour - s.lastHour > STALE_HOURS) revert Stale();
        if (s.still >= FROZEN_RECORDS) revert Frozen();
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
        vol = M.mulWad(M.sqrt(perHour * HOURS_PER_YEAR * 1e18), markupFor(uint256(expiry) - block.timestamp, mk.dex != 0));
        if (mk.dex != 0 && vol < HIP3_MIN_VOL) vol = HIP3_MIN_VOL;
        if (vol < MIN_VOL || vol > MAX_VOL) revert VolOutOfRange(vol);
    }

    /// The cushion over realized vol for a term (WAD): 1.20 up to a day, 1.10 at a week, 1.05 at 30
    /// days, none from 90 days on, straight lines between. A HIP-3 market, whose deployer sets its
    /// oracle, never gets less than 1.10.
    function markupFor(uint256 term, bool hip3) public pure returns (uint256 m) {
        if (term <= 1 days) m = 1.2e18;
        else if (term <= 7 days) m = 1.2e18 - (0.1e18 * (term - 1 days)) / 6 days;
        else if (term <= 30 days) m = 1.1e18 - (0.05e18 * (term - 7 days)) / 23 days;
        else if (term <= 90 days) m = 1.05e18 - (0.05e18 * (term - 30 days)) / 60 days;
        else m = 1e18;
        if (hip3 && m < 1.1e18) m = 1.1e18;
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
        // No more than the market's cap: the book takes an option at the cap for less than its budget.
        uint256 cap = (uint256(book.market(marketId).maxSizeX) * budget * 1e12 * 1e18) / px;
        if (units > cap) units = cap;
    }
}
