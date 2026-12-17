// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {HyperCore} from "./HyperCore.sol";
import {OptionMath} from "./OptionMath.sol";
import {OptionAccount} from "./OptionAccount.sol";

/// A market as the book knows it. Fixed once added, except `live`.
struct Market {
    uint32 orderAsset; // the id orders use
    uint32 readId; // the id precompiles use
    uint32 dex; // 0 for the main perps
    uint8 szDecimals;
    uint8 maxLeverage;
    uint8 maxSizeX; // largest option notional, in budgets
    bool coverable; // the pool covers gaps here: only where the price cannot be pushed cheaply
    bool live;
}

/// A withdrawal not yet seen to leave the account.
struct Withdrawal {
    uint64 at;
    uint256 amount;
    int256 totalBefore;
}

/// Sweeping leftovers off an idle account.
struct Sweep {
    uint64 at;
    uint8 tries;
    int64 held;
}

/// What a quote must pass at open.
struct QuoteCheck {
    bool isCall;
    uint256 moneyness;
    uint64 expiry;
    uint256 budget;
    uint8 maxSizeX;
    uint256 px;
    uint256 strike;
    uint256 units;
    uint256 vol;
    bool hip3; // a builder-dex market: its deployer sets the oracle
}

/// @title  The book's heavier checks and moves, as a linked library (keeps YutoriBook under the
///         contract size limit). Called by delegatecall: it acts as the book itself.
library BookOps {
    using SafeCast for uint256;

    uint256 internal constant MIN_VOL = 0.05e18;
    uint256 internal constant MAX_VOL = 5e18;
    /// Whatever a pricing module says, a builder-dex market is never priced below this.
    uint256 internal constant HIP3_MIN_VOL = 0.25e18;
    uint256 internal constant QUOTE_TOLERANCE = 0.01e18;
    uint256 internal constant STRIKE_TOLERANCE = 0.001e18;
    uint256 internal constant LIQUIDATION_REACH = 0.95e18;
    uint256 internal constant DEFAULT_LEVERAGE = 20;
    /// The largest option next to its budget on a main perp: above ~25 budgets a gap cost the pool
    /// more than its premiums in the replays (SOL at 38: -71%; BTC at 25: +5%).
    uint256 internal constant MAX_SIZE_X = 25;
    /// HIP-3 markets: a deployer can move the price, so an option there stays small next to its budget.
    uint256 internal constant HIP3_MAX_SIZE_X = 10;
    /// A price under 10^4 in read units has ticks over 0.01% (up to 0.1% at the least taken): such a
    /// market keeps options small next to their budget, and the pool does not cover it.
    uint256 internal constant COARSE_PX = 1e4;
    uint256 internal constant MIN_PX = 1e3;
    uint256 internal constant COARSE_MAX_SIZE_X = 10;
    /// An option held back by the size cap costs less than its budget; under this share of it the
    /// option is too little of one to sell (WAD).
    uint256 internal constant MIN_COST = 0.05e18;

    error BadMarket();
    error BadQuote();
    error TooLarge();

    /**
     * A new market, checked against Hyperliquid itself: the ids must point at the same coin, the
     * decimals and leverage must be the exchange's, the market must allow cross margin, and the
     * size cap must keep Hyperliquid's own liquidation within about two budgets: it comes at a loss
     * of 1.05·budget + notional·(1/lev − 1/(2·maxLev)).
     */
    function checkMarket(Market memory m) external view {
        if (m.maxSizeX == 0 || m.maxSizeX > (m.dex == 0 ? MAX_SIZE_X : HIP3_MAX_SIZE_X)) revert BadMarket();
        if (m.dex != m.readId / 10_000 || m.orderAsset != (m.dex == 0 ? m.readId : 100_000 + m.readId)) revert BadMarket();
        HyperCore.AssetInfo memory info = HyperCore.assetInfo(m.readId);
        if (info.szDecimals != m.szDecimals || info.maxLeverage != m.maxLeverage || info.onlyIsolated || m.szDecimals > 6 || m.maxLeverage == 0) revert BadMarket();
        // The pool covers main perps only: a HIP-3 deployer sets its own oracle and moves its mark.
        if (m.coverable && m.dex != 0) revert BadMarket();
        uint256 raw = HyperCore.oraclePx(m.readId);
        if (raw < MIN_PX || (raw < COARSE_PX && (m.coverable || m.maxSizeX > COARSE_MAX_SIZE_X))) revert BadMarket();
        uint256 lev = m.maxLeverage < DEFAULT_LEVERAGE ? m.maxLeverage : DEFAULT_LEVERAGE;
        if (uint256(m.maxSizeX) * (1e18 / lev - 1e18 / (2 * uint256(m.maxLeverage))) > LIQUIDATION_REACH) revert BadMarket();
    }

    /// Whether Hyperliquid still sizes the market as it was listed, at no less leverage (a lower
    /// one would bring its liquidation inside the budget the size cap was set for).
    function sameSizes(Market memory m) external view returns (bool) {
        HyperCore.AssetInfo memory info = HyperCore.assetInfo(m.readId);
        return info.szDecimals == m.szDecimals && info.maxLeverage >= m.maxLeverage && !info.onlyIsolated;
    }

    /// The quote must be a real option at the quoted vol: strike where the moneyness puts it, sized
    /// within the market's cap, costing the budget within 1%. One at the cap itself (within 1%) may
    /// cost less: a short term buys more size than the cap takes, so the trader gets the largest
    /// option allowed and the budget stays the most it can lose.
    function checkQuote(QuoteCheck memory q) external view {
        if (q.units == 0 || q.vol < (q.hip3 ? HIP3_MIN_VOL : MIN_VOL) || q.vol > MAX_VOL) revert BadQuote();
        uint256 want = (q.px * q.moneyness) / 1e18;
        uint256 dk = q.strike > want ? q.strike - want : want - q.strike;
        if (dk * 1e18 > STRIKE_TOLERANCE * want) revert BadQuote();
        uint256 budgetWad = q.budget * 1e12;
        uint256 cap = uint256(q.maxSizeX) * budgetWad;
        uint256 notional = (q.units * q.px) / 1e18;
        if (notional > cap) revert TooLarge();
        uint256 premium = OptionMath.price(q.isCall, q.px, q.strike, OptionMath.toYears(q.expiry - block.timestamp), q.vol);
        uint256 cost = (q.units * premium) / 1e18;
        uint256 off = cost > budgetWad ? cost - budgetWad : budgetWad - cost;
        if (off * 1e18 <= QUOTE_TOLERANCE * budgetWad) return;
        if (cost > budgetWad || notional * 1e18 < (1e18 - QUOTE_TOLERANCE) * cap) revert BadQuote();
        if (cost * 1e18 < MIN_COST * budgetWad) revert TooLarge();
    }

    /// Put `need` on the market's dex and park the rest on spot, where it does not back the hedge,
    /// so Hyperliquid's own liquidation comes about at the collateral. True if anything was sent.
    function placeCollateral(address account, uint32 dex, uint256 need) external returns (bool moved) {
        OptionAccount acct = OptionAccount(account);
        // Every balance here is read with spot and perps apart: make sure the account keeps them so.
        acct.act(HyperCore.standardMode(account));
        int256 perp = HyperCore.summary(0, account).accountValue;
        uint256 spot = uint256(HyperCore.spotUsdc(account)) / 100;
        if (dex == 0) {
            if (perp > int256(need + 1e6)) {
                acct.act(HyperCore.usdClassTransfer((uint256(perp) - need).toUint64(), false));
                return true;
            }
            if (perp < int256(need)) {
                acct.act(HyperCore.usdClassTransfer(_min(need - _pos(perp), spot).toUint64(), true));
                return true;
            }
            return false;
        }
        int256 onDex = HyperCore.summary(dex, account).accountValue;
        uint256 p = _pos(perp);
        if (onDex < int256(need)) {
            uint256 move = need - _pos(onDex);
            if (p < move) {
                uint256 fromSpot = _min(move - p, spot);
                acct.act(HyperCore.usdClassTransfer(fromSpot.toUint64(), true));
                p += fromSpot;
            }
            move = _min(move, p);
            acct.act(HyperCore.sendAsset(account, 0, dex, (move * 100).toUint64()));
            p -= move;
            moved = true;
        } else if (onDex > int256(need + 1e6)) {
            uint256 back = uint256(onDex) - need;
            acct.act(HyperCore.sendAsset(account, dex, 0, (back * 100).toUint64()));
            p += back;
            moved = true;
        }
        if (p > 1e6) {
            acct.act(HyperCore.usdClassTransfer(p.toUint64(), false));
            moved = true;
        }
    }

    /// Spot, main perps and every dex the account ever traded, each counted once.
    function totalAll(address account, Market[] storage traded) external view returns (int256) {
        return _totalAll(account, traded);
    }

    function _totalAll(address account, Market[] storage traded) private view returns (int256 t) {
        t = int256(HyperCore.summary(0, account).accountValue) + int256(uint256(HyperCore.spotUsdc(account)) / 100);
        for (uint256 i; i < traded.length; i++) {
            uint32 d = traded[i].dex;
            if (d == 0) continue;
            bool seen;
            for (uint256 j; j < i; j++) if (traded[j].dex == d) seen = true;
            if (seen) continue;
            // A dex Hyperliquid no longer answers for counts as empty rather than blocking the account.
            (bool ok, bytes memory v) = HyperCore.MARGIN_SUMMARY.staticcall{gas: 60_000}(abi.encode(d, account));
            if (ok && v.length >= 32) t += abi.decode(v, (int64));
        }
    }

    /// Whether money may be sent out from `dex`: spot, the main perps, or a dex the account traded.
    function knownDex(uint32 dex, Market[] storage traded) external view returns (bool) {
        if (dex == 0 || dex == HyperCore.SPOT_DEX) return true;
        for (uint256 i; i < traded.length; i++) if (traded[i].dex == dex) return true;
        return false;
    }

    /// The limit `slip` through the oracle, rounded toward filling by under one tick (at most 0.01%,
    /// or 0.1% on a coarse market, see checkMarket): as a WAD and as an order price.
    function limit(Market memory m, bool isBuy, uint256 slip) external view returns (uint256 wad, uint64 px) {
        return _limit(m, isBuy, slip);
    }

    function _limit(Market memory m, bool isBuy, uint256 slip) private view returns (uint256 wad, uint64 px) {
        uint256 oracle = HyperCore.pxToWad(HyperCore.oraclePx(m.readId), m.szDecimals);
        uint256 raw = isBuy ? (oracle * (1e18 + slip)) / 1e18 : (oracle * (1e18 - slip)) / 1e18;
        px = HyperCore.orderPx(raw, m.szDecimals, isBuy);
        wad = uint256(px) * 1e10;
    }

    /// An IOC order from `account` (run as the book, which the account obeys).
    /// Send USDC out of an account. From spot, a shortfall is first brought over from the main
    /// perps in the same call (Hyperliquid runs the two in order), so one withdrawal takes it all.
    /// Not with a position left open (an order that landed after its option settled): Hyperliquid
    /// would refuse the margin it holds, and the withdrawal would only hold the account. Sweep first.
    /// Money already on spot backs nothing, so it may always leave.
    function withdraw(address account, uint32 dex, uint256 amount, address to, Market[] storage traded) external {
        uint256 spot = dex == HyperCore.SPOT_DEX ? uint256(HyperCore.spotUsdc(account)) / 100 : 0;
        if (dex != HyperCore.SPOT_DEX || amount > spot) {
            for (uint256 i; i < traded.length; i++) {
                // A market Hyperliquid no longer answers for (a delisting) cannot hold anything up here.
                (bool ok, bytes memory out) = HyperCore.POSITION.staticcall{gas: 60_000}(abi.encode(account, traded[i].readId));
                if (ok && out.length >= 32 && abi.decode(out, (int64)) != 0) revert NotFlat();
            }
        }
        if (dex == HyperCore.SPOT_DEX && amount > spot) OptionAccount(account).act(HyperCore.usdClassTransfer((amount - spot).toUint64(), false));
        // The first transfer to an address new to Hyperliquid costs the sender $1 more.
        if (!HyperCore.userExists(to)) amount -= _min(amount, 1e6);
        OptionAccount(account).act(HyperCore.sendAsset(to, dex, dex, (amount * 100).toUint64()));
    }

    function send(address account, Market memory m, bool isBuy, uint256 lots, bool reduce, uint64 px, uint128 cloid) external {
        _send(account, m, isBuy, lots, reduce, px, cloid);
    }

    function _send(address account, Market memory m, bool isBuy, uint256 lots, bool reduce, uint64 px, uint128 cloid) private {
        uint64 sz = (lots * 10 ** (8 - m.szDecimals)).toUint64();
        OptionAccount(account).act(HyperCore.limitOrder(m.orderAsset, isBuy, px, sz, reduce, cloid));
    }

    error NotFlat();
    error TooManyMarkets();

    /// The account must be flat on every market it ever traded; the new market joins that list.
    function checkFlat(address account, Market memory m, Market[] storage traded, uint256 maxMarkets) external {
        bool known;
        for (uint256 i; i < traded.length; i++) {
            if (HyperCore.position(account, traded[i].readId).szi != 0) revert NotFlat();
            if (traded[i].readId == m.readId) known = true;
        }
        if (!known) {
            if (traded.length >= maxMarkets) revert TooManyMarkets();
            if (HyperCore.position(account, m.readId).szi != 0) revert NotFlat();
            traded.push(m);
        }
    }

    /// The book's fee on each option opened: 0.05% of its size in USDC, to the treasury (the team's
    /// Safe, at its Hyperliquid address). Fixed here: a different fee is a new book.
    address internal constant TREASURY = 0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f;
    uint256 internal constant FEE_BPS = 5;
    uint256 internal constant FEE_ROOM = 2e6;

    event FeePaid(address indexed account, uint256 fee);
    error Underfunded(int256 have, uint256 need);

    error NoPrice();

    /// The oracle price as a WAD, if it has one and the mark is within `maxGap` (WAD) of it.
    function priceOk(Market memory m, uint256 maxGap) external view returns (uint256) {
        uint64 markRaw = HyperCore.markPx(m.readId);
        uint64 oracleRaw = HyperCore.oraclePx(m.readId);
        if (oracleRaw == 0 || markRaw == 0) revert NoPrice();
        uint256 d = markRaw > oracleRaw ? markRaw - oracleRaw : oracleRaw - markRaw;
        if ((d * 1e18) / oracleRaw > maxGap) revert PriceGap();
        return HyperCore.pxToWad(oracleRaw, m.szDecimals);
    }

    /// The fee for an option of `units` at `px` (USD·1e6).
    function feeFor(uint256 units, uint256 px) public pure returns (uint256) {
        return (((units * px) / 1e30) * FEE_BPS) / 10_000;
    }

    /**
     * At open, last: the account must hold the collateral and the fee. The collateral move just
     * queued parks everything beyond it on spot, so the fee leaves from spot, after it (Hyperliquid
     * runs an account's actions in order), and before the option's starting value is read: it never
     * counts in the option's result or floor.
     */
    function payFee(address account, uint256 units, uint256 px, int256 total, uint256 need) external returns (uint256 fee) {
        fee = feeFor(units, px);
        // Placement may leave up to $1 over the need on the main perps and $1 on the option's dex:
        // with that room the fee is always on spot when it is sent, never silently dropped.
        if (total < int256(need + fee + FEE_ROOM)) revert Underfunded(total, need + fee + FEE_ROOM);
        if (fee == 0) return 0;
        OptionAccount(account).act(HyperCore.sendAsset(TREASURY, HyperCore.SPOT_DEX, HyperCore.SPOT_DEX, (fee * 100).toUint64()));
        emit FeePaid(account, fee);
    }

    /**
     * What an account must hold for an option: the budget with a 5% cushion plus the initial margin
     * of the full hedge at the account's leverage, so the hedge can always be placed after losses.
     * The market's size cap keeps Hyperliquid's own liquidation within about two budgets.
     */
    function required(Market memory m, address account, uint256 units, uint256 px, uint256 budget) external view returns (uint256) {
        uint256 lev = HyperCore.position(account, m.readId).leverage;
        if (lev == 0) lev = DEFAULT_LEVERAGE;
        if (lev > m.maxLeverage) lev = m.maxLeverage;
        uint256 notional = (units * px) / 1e30; // USD·1e6
        return (budget * 105) / 100 + notional / lev;
    }

    /**
     * (may an option open, was the withdrawal seen to leave). Seen once the account's total is down
     * by the amount (within $1 and 1%, so a stranger's small gift cannot hide it). Unseen, an option
     * may still open after `landMax`: Hyperliquid runs or drops an action within seconds, so by then
     * it was dropped (or hidden by a deposit), and the option keeps its cover.
     */
    function withdrawalState(address account, Withdrawal storage w, Market[] storage traded, uint64 busy, uint64 landMax) external view returns (bool landed, bool seen) {
        if (w.at == 0) return (true, true);
        if (block.timestamp < w.at + busy) return (false, false);
        if (_totalAll(account, traded) <= w.totalBefore - int256(w.amount) + 1e6 + int256(w.amount / 100)) return (true, true);
        return (block.timestamp >= w.at + landMax, false);
    }

    error InFlight();
    error NothingToDo();
    error PriceGap();
    event Swept(address indexed account, uint32 readId, int256 size);

    /**
     * Close a position left on an idle account, reduce-only. Starts at 0.5% and widens by 0.5% only
     * after a try that filled nothing, to 5% at most; one try per 30 s. Set from the oracle, which a
     * mark far off (a weekend, a halted feed) does not move.
     */
    function sweep(address account, Market memory m, Sweep storage st) external {
        if (block.timestamp < st.at + 30) revert InFlight();
        int256 held = HyperCore.position(account, m.readId).szi;
        if (held == 0) revert NothingToDo();
        uint64 mk = HyperCore.markPx(m.readId);
        // The limit is set from the oracle, so a mark far from it cannot make the fill worse: an order
        // that does not reach just widens the next one.
        if (HyperCore.oraclePx(m.readId) == 0 || mk == 0) revert PriceGap();
        if (st.at != 0 && held == st.held) {
            if (st.tries < 9) st.tries++;
        } else {
            st.tries = 0;
        }
        st.held = int64(held);
        st.at = uint64(block.timestamp);
        (, uint64 px) = _limit(m, held < 0, 0.005e18 + 0.005e18 * st.tries);
        _send(account, m, held < 0, uint256(held < 0 ? -held : held), true, px, 0);
        emit Swept(account, m.readId, held);
    }

    error NotYet();

    /// Drop a market whose position Hyperliquid no longer reports, once its dex holds no money.
    function forget(address account, Market[] storage traded, uint256 index) external {
        Market memory m = traded[index];
        (bool ok, bytes memory out) = HyperCore.POSITION.staticcall{gas: 60_000}(abi.encode(account, m.readId));
        if (ok && out.length >= 32) revert NotYet();
        if (m.dex != 0) {
            (bool ok2, bytes memory v) = HyperCore.MARGIN_SUMMARY.staticcall{gas: 60_000}(abi.encode(m.dex, account));
            if (ok2 && v.length >= 32 && abi.decode(v, (int64)) > 0) revert NotYet();
        }
        traded[index] = traded[traded.length - 1];
        traded.pop();
    }

    function _pos(int256 x) private pure returns (uint256) {
        return x > 0 ? uint256(x) : 0;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
