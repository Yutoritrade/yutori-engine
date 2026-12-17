// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IHedge, IPricing, OptionView} from "../onchain/IModules.sol";
import {OptionMath} from "../onchain/OptionMath.sol";
import {IPoolManager, Hop, SwapParams, V4} from "./V4.sol";

interface IFeed {
    function price(uint32 id) external view returns (uint256);
    function median(uint32 id) external view returns (uint256 px, uint256 newest, uint256 oldest);
    function spotNear(uint32 id, uint256 px) external view returns (bool);
    function tokenOf(uint32 id) external view returns (address);
    function decimalsOf(uint32 id) external view returns (uint8);
    function route(uint32 id) external view returns (Hop[] memory);
}

/// @title  yutori Elysium book: calls on tokens that trade in Uniswap v4 pools
/// @notice A call is run the way the other books run theirs: its budget is the most the trader can
///         lose, and the book holds the option's delta, here in the token itself, bought and sold in
///         the pools along the feed's route. So the trader puts in the budget and enough USDC to hold
///         the whole size (`need`), and gets back all of it but the loss. The book keeps each
///         option's USDC and tokens apart; nothing of one option ever pays for another.
///
///         What the book guarantees whatever a module says:
///         - an option holds between none and its own size of its token, and buys only with its own USDC;
///         - every trade is one swap at no worse than the feed's median price less the market's slippage, and only
///           while the spot sits near that median (a swap pushed just before cannot set the price);
///         - past expiry or at the floor anyone may close it; before that only its owner;
///         - money leaves only to the option's owner, once it is closed;
///         - a close that cannot trade for a day lets the owner take the USDC and the tokens as they are.
/// @dev    Money is USD·1e6 (USDC), prices WAD USD per whole token, sizes WAD coin units; what an
///         option holds is kept in the token's own units.
contract ElyBook is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ── limits no module can move ────────────────────────────────────────────
    uint256 public constant MIN_BUDGET = 20e6;
    uint64 public constant MIN_TERM = 1 days;
    uint64 public constant MAX_TERM = 366 days;
    uint256 internal constant MIN_MONEYNESS = 0.5e18;
    uint256 internal constant MAX_MONEYNESS = 2e18;
    uint256 internal constant STRIKE_TOLERANCE = 0.001e18;
    uint256 internal constant QUOTE_TOLERANCE = 0.01e18;
    uint256 internal constant MIN_VOL = 0.05e18;
    uint256 internal constant MAX_VOL = 30e18; // young meme tokens run past 1500%
    uint256 internal constant MIN_BAND = 0.01e18;
    uint256 internal constant MAX_BAND = 0.25e18;
    uint256 internal constant MAX_FLOOR_BUFFER = 0.1e18;
    uint256 public constant FEE_BPS = 5; // of the notional at open, to the treasury
    uint256 public constant NEED_BUDGETS = 1.05e18; // the budget, and 5% room for what trading costs
    /// A hedge trade gets at least the median less the market's slippage: what its pools' fees and
    /// hooks take (about 0.4% for KNTQ, 1.2-1.4% for launchpad pools), and some room. Never past 3%.
    uint256 public constant MIN_SLIPPAGE_BPS = 10;
    uint256 public constant MAX_SLIPPAGE_BPS = 300;
    /// No hedge trade smaller than this (USD·1e6): the pools' fees eat small ones, and some hooks refuse them.
    uint256 public constant MIN_TRADE = 15e6;
    uint256 internal constant ROOM_SHARE = 0.25e18; // a trade's worst cost stays within 25% of the room to the floor
    uint256 public constant CLOSE_SLIPPAGE_STEP = 0.01e18; // a due close starts at the market's slippage, widens 1% each 5 minutes...
    uint256 public constant CLOSE_SLIPPAGE = 0.06e18; // ...to at most 6%
    uint64 internal constant CLOSE_STEP_EVERY = 5 minutes;
    uint64 public constant IN_KIND_AFTER = 1 days; // a due close that has not traded by then: the owner may take it as it is

    enum Status {
        None,
        Active,
        Closed
    }

    struct Market {
        uint8 maxSizeX; // notional at most this many budgets
        bool live;
        uint64 cap; // the most notional open at once (USD·1e6)
        uint64 open; // notional open now (USD·1e6, at the prices they opened at)
        uint16 slipBps; // a hedge trade's slippage under the median
        uint64 maxTrade; // the most one hedge trade moves (USD·1e6): a thin pool takes the hedge in steps
    }

    struct Option {
        address owner;
        uint32 marketId;
        Status status;
        bool early; // closed by its owner before expiry, above the floor
        bool paid; // the owner took what it closed with
        uint8 shrinks;
        uint64 openedAt;
        uint64 expiry;
        uint64 dueAt; // when a close became due (expiry, or the floor first seen); 0 until then
        address pricing;
        address hedge;
        uint256 strike;
        uint256 units;
        uint256 vol;
        uint128 budget;
        uint128 deposit; // USDC put in for it, less the fee
        uint128 cash; // USDC it holds now
        uint128 notional;
        uint256 held; // tokens it holds now, token units
        int256 result; // cash at close less the deposit (in kind: the tokens left out)
    }

    struct OpenArgs {
        uint32 marketId;
        uint256 moneyness; // strike / price, WAD
        uint64 expiry;
        uint256 budget; // USD·1e6
        address pricing;
        address hedge;
        uint256 minUnits; // revert rather than open a smaller option than quoted
        uint256 maxPay; // revert rather than take more USDC than this (need + fee)
        bool hedgeNow; // take the first hedge step in the same transaction (the whole open reverts if it cannot)
    }

    IERC20 public immutable usdc;
    IPoolManager public immutable poolManager;
    IFeed public immutable feed;
    address public immutable treasury;

    address public guardian;
    bool public paused;
    mapping(uint32 => Market) public markets;
    uint32[] internal _marketIds;
    /// 1: pricing, 2: hedge; a module off is kept by the options that opened with it.
    mapping(address => uint8) public moduleKind;
    mapping(address => bool) public moduleLive;
    Option[] internal _options;
    mapping(address => uint256[]) internal _byOwner;

    event MarketSet(uint32 indexed id, uint8 maxSizeX, bool live, uint64 cap, uint16 slipBps, uint64 maxTrade);
    event ModuleSet(address indexed module, uint8 kind, bool live);
    event GuardianSet(address guardian);
    event Paused(bool paused);
    event Opened(uint256 indexed id, address indexed owner, uint32 indexed marketId, uint256 strike, uint256 units, uint256 vol, uint64 expiry, uint256 budget, uint256 deposit, uint256 fee);
    event Traded(uint256 indexed id, bool buy, uint256 amountIn, uint256 amountOut, uint256 held, uint256 cash);
    event Shrunk(uint256 indexed id, uint256 units);
    event Closed(uint256 indexed id, int256 result, bool early, bool inKind);
    event Paid(uint256 indexed id, address indexed to, uint256 cash, uint256 tokens);

    error IsPaused();
    error BadMarket();
    error BadModule();
    error BadTerm();
    error BadQuote();
    error TooLarge();
    error OverCap();
    error TooMuch(uint256 pay);
    error NotOwner();
    error NotActive();
    error NotYet();
    error NotClosed();
    error SpotOff();
    error Short(uint256 got, uint256 min);
    error NotPoolManager();

    constructor(IERC20 usdc_, IPoolManager poolManager_, IFeed feed_, address treasury_, address owner_, address guardian_) Ownable(owner_) {
        usdc = usdc_;
        poolManager = poolManager_;
        feed = feed_;
        treasury = treasury_;
        guardian = guardian_;
    }

    // ── setup ────────────────────────────────────────────────────────────────

    /// List market `id` (its route already on the feed) or change its size, cap or whether it opens.
    function setMarket(uint32 id, uint8 maxSizeX, bool live, uint64 cap, uint16 slipBps, uint64 maxTrade) external onlyOwner {
        if (feed.tokenOf(id) == address(0) || maxSizeX == 0 || maxSizeX > 25) revert BadMarket();
        if (slipBps < MIN_SLIPPAGE_BPS || slipBps > MAX_SLIPPAGE_BPS || maxTrade < MIN_TRADE) revert BadMarket();
        Market storage m = markets[id];
        if (m.maxSizeX == 0) _marketIds.push(id);
        m.maxSizeX = maxSizeX;
        m.live = live;
        m.cap = cap;
        m.slipBps = slipBps;
        m.maxTrade = maxTrade;
        emit MarketSet(id, maxSizeX, live, cap, slipBps, maxTrade);
    }

    function setModule(address module, uint8 kind, bool live) external onlyOwner {
        if (kind == 0 || kind > 2 || module.code.length == 0) revert BadModule();
        uint8 was = moduleKind[module];
        if (was != 0 && was != kind) revert BadModule();
        moduleKind[module] = kind;
        moduleLive[module] = live;
        emit ModuleSet(module, kind, live);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    /// The owner may pause and unpause; the guardian may only pause, at once.
    function setPaused(bool p) external {
        if (msg.sender != owner() && !(msg.sender == guardian && p)) revert NotOwner();
        paused = p;
        emit Paused(p);
    }

    /// The guardian may stop a market for new options, or lower its cap, at once.
    function guardMarket(uint32 id, bool live, uint64 cap) external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotOwner();
        Market storage m = markets[id];
        if (m.maxSizeX == 0) revert BadMarket();
        if (msg.sender == guardian && msg.sender != owner() && (live && !m.live || cap > m.cap)) revert NotOwner();
        m.live = live;
        m.cap = cap;
        emit MarketSet(id, m.maxSizeX, live, cap, m.slipBps, m.maxTrade);
    }

    // ── reading ──────────────────────────────────────────────────────────────

    function marketIds() external view returns (uint32[] memory) {
        return _marketIds;
    }

    function optionCount() external view returns (uint256) {
        return _options.length;
    }

    function option(uint256 id) external view returns (Option memory) {
        return _options[id];
    }

    function optionsOf(address owner_) external view returns (uint256[] memory) {
        return _byOwner[owner_];
    }

    /// What `a` would open: the quote, the USDC it takes (need and fee) and the notional.
    function preview(OpenArgs calldata a) public view returns (uint256 strike, uint256 units, uint256 vol, uint256 need, uint256 fee, uint256 px) {
        Market memory m = markets[a.marketId];
        if (m.maxSizeX == 0) revert BadMarket();
        if (moduleKind[a.pricing] != 1 || !moduleLive[a.pricing] || moduleKind[a.hedge] != 2 || !moduleLive[a.hedge]) revert BadModule();
        if (a.expiry < block.timestamp + MIN_TERM || a.expiry > block.timestamp + MAX_TERM) revert BadTerm();
        if (a.moneyness < MIN_MONEYNESS || a.moneyness > MAX_MONEYNESS || a.budget < MIN_BUDGET || a.budget > type(uint64).max) revert BadQuote();
        px = feed.price(a.marketId);
        (strike, units, vol) = IPricing(a.pricing).quote(a.marketId, true, a.moneyness, a.expiry, a.budget, px);
        _checkQuote(a, m, px, strike, units, vol);
        need = (a.budget * NEED_BUDGETS) / 1e18 + _usd(units, strike);
        fee = (_usd(units, px) * FEE_BPS) / 10_000;
    }

    function _checkQuote(OpenArgs calldata a, Market memory m, uint256 px, uint256 strike, uint256 units, uint256 vol) private view {
        if (units == 0 || vol < MIN_VOL || vol > MAX_VOL) revert BadQuote();
        uint256 want = (px * a.moneyness) / 1e18;
        uint256 dk = strike > want ? strike - want : want - strike;
        if (dk * 1e18 > STRIKE_TOLERANCE * want) revert BadQuote();
        uint256 budgetWad = a.budget * 1e12;
        if ((units * px) / 1e18 > uint256(m.maxSizeX) * budgetWad) revert TooLarge();
        uint256 premium = OptionMath.price(true, px, strike, OptionMath.toYears(a.expiry - block.timestamp), vol);
        uint256 cost = (units * premium) / 1e18;
        uint256 off = cost > budgetWad ? cost - budgetWad : budgetWad - cost;
        if (off * 1e18 > QUOTE_TOLERANCE * budgetWad) revert BadQuote();
    }

    /// USD·1e6 worth of `units` (WAD coin units) at `px` (WAD USD).
    function _usd(uint256 units, uint256 px) private pure returns (uint256) {
        return V4.mulDiv(units, px, 1e30);
    }

    /// Token units for `units` WAD coin units.
    function _raw(uint32 marketId, uint256 units) private view returns (uint256) {
        return V4.mulDiv(units, 10 ** uint256(feed.decimalsOf(marketId)), 1e18);
    }

    /// USD·1e6 worth of `raw` token units at `px`.
    function _value(uint32 marketId, uint256 raw, uint256 px) private view returns (uint256) {
        return V4.mulDiv(raw, px, 10 ** (uint256(feed.decimalsOf(marketId)) + 12));
    }

    /// Where an option stands at `px`: its value less what was put in (USD·1e6).
    function equityAt(uint256 id, uint256 px) public view returns (int256) {
        Option storage o = _options[id];
        return int256(uint256(o.cash) + _value(o.marketId, o.held, px)) - int256(uint256(o.deposit));
    }

    function floorOf(uint256 id) public view returns (int256) {
        Option storage o = _options[id];
        uint256 buffer = _word(o.hedge, abi.encodeCall(IHedge.floorBuffer, ()), MAX_FLOOR_BUFFER);
        if (buffer > MAX_FLOOR_BUFFER) buffer = MAX_FLOOR_BUFFER;
        return -int256((uint256(o.budget) * (1e18 - buffer)) / 1e18);
    }

    function _view(Option storage o) private view returns (OptionView memory) {
        return OptionView(true, o.strike, o.units, o.vol, o.openedAt, o.expiry, o.budget, o.shrinks);
    }

    // ── open ─────────────────────────────────────────────────────────────────

    function open(OpenArgs calldata a) external nonReentrant returns (uint256 id) {
        if (paused) revert IsPaused();
        Market storage m = markets[a.marketId];
        if (!m.live) revert BadMarket();
        (uint256 strike, uint256 units, uint256 vol, uint256 need, uint256 fee, uint256 px) = preview(a);
        if (units < a.minUnits) revert BadQuote();
        if (need + fee > a.maxPay) revert TooMuch(need + fee);
        if (!feed.spotNear(a.marketId, px)) revert SpotOff();
        uint256 notional = _usd(units, px);
        if (uint256(m.open) + notional > m.cap) revert OverCap();
        m.open += uint64(notional);

        usdc.safeTransferFrom(msg.sender, address(this), need + fee);
        if (fee > 0) usdc.safeTransfer(treasury, fee);

        id = _options.length;
        Option storage o = _options.push();
        o.owner = msg.sender;
        o.marketId = a.marketId;
        o.status = Status.Active;
        o.openedAt = uint64(block.timestamp);
        o.expiry = a.expiry;
        o.pricing = a.pricing;
        o.hedge = a.hedge;
        o.strike = strike;
        o.units = units;
        o.vol = vol;
        o.budget = uint128(a.budget);
        o.deposit = uint128(need);
        o.cash = uint128(need);
        o.notional = uint128(notional);
        _byOwner[msg.sender].push(id);
        emit Opened(id, msg.sender, a.marketId, strike, units, vol, a.expiry, a.budget, need, fee);
        if (a.hedgeNow) _hedgeStep(id, px, 0, floorOf(id));
    }

    // ── running ──────────────────────────────────────────────────────────────

    /// One hedge step: anyone may. Past expiry or at the floor it closes instead. True if it traded
    /// (or closed).
    function rebalance(uint256 id) external nonReentrant returns (bool) {
        Option storage o = _options[id];
        if (o.status != Status.Active) revert NotActive();
        uint256 px = feed.price(o.marketId);
        int256 eq = equityAt(id, px);
        int256 floor_ = floorOf(id);
        if (block.timestamp >= o.expiry || eq <= floor_) {
            if (o.dueAt == 0) o.dueAt = uint64(block.timestamp >= o.expiry ? o.expiry : block.timestamp);
            _close(id, px);
            return true;
        }
        return _hedgeStep(id, px, eq, floor_);
    }

    function _hedgeStep(uint256 id, uint256 px, int256 eq, int256 floor_) private returns (bool) {
        Option storage o = _options[id];
        if (!feed.spotNear(o.marketId, px)) return false;

        uint256 smaller = _word(o.hedge, abi.encodeCall(IHedge.shrinkTo, (_view(o), px, eq, block.timestamp)), o.units);
        if (smaller < o.units && smaller > 0 && o.shrinks < type(uint8).max) {
            o.units = smaller;
            o.shrinks++;
            emit Shrunk(id, smaller);
        }
        // Clamped to what a call can hold: none to its whole size.
        int256 t = int256(_word(o.hedge, abi.encodeCall(IHedge.target, (_view(o), px, block.timestamp)), uint256(_wantedFallback(o))));
        uint256 targetUnits = t <= 0 ? 0 : uint256(t) > o.units ? o.units : uint256(t);
        uint256 target = _raw(o.marketId, targetUnits);
        uint256 band = _word(o.hedge, abi.encodeCall(IHedge.band, ()), MAX_BAND);
        if (band < MIN_BAND) band = MIN_BAND;
        if (band > MAX_BAND) band = MAX_BAND;
        uint256 gap = target > o.held ? target - o.held : o.held - target;
        if (gap <= V4.mulDiv(_raw(o.marketId, o.units), band, 1e18)) return false;

        // The worst a trade can cost (its size × the slippage) stays within a share of the room left.
        uint256 slip = uint256(markets[o.marketId].slipBps) * 1e14;
        uint256 room = uint256(eq - floor_);
        uint256 maxValue = V4.mulDiv(room, ROOM_SHARE, slip);
        if (maxValue > markets[o.marketId].maxTrade) maxValue = markets[o.marketId].maxTrade;
        uint256 value = _value(o.marketId, gap, px);
        if (value > maxValue) {
            gap = V4.mulDiv(gap, maxValue, value);
            value = maxValue;
        }
        if (target > o.held) {
            uint256 usdIn = value > o.cash ? o.cash : value;
            if (usdIn < MIN_TRADE) return false;
            uint256 minOut = V4.mulDiv(V4.mulDiv(usdIn, 10 ** (uint256(feed.decimalsOf(o.marketId)) + 12), px), 1e18 - slip, 1e18);
            uint256 got = _swap(o.marketId, true, usdIn, minOut);
            o.cash -= uint128(usdIn);
            o.held += got;
            emit Traded(id, true, usdIn, got, o.held, o.cash);
        } else {
            if (value < MIN_TRADE) return false;
            uint256 minOut = V4.mulDiv(value, 1e18 - slip, 1e18);
            uint256 got = _swap(o.marketId, false, gap, minOut);
            o.held -= gap;
            o.cash += uint128(got);
            emit Traded(id, false, gap, got, o.held, o.cash);
        }
        return true;
    }

    /// The delta to hold when the hedge module cannot answer: the call's own, as the books price it.
    function _wantedFallback(Option storage o) private view returns (uint256) {
        uint256 px = feed.price(o.marketId);
        uint256 t = block.timestamp >= o.expiry ? 0 : OptionMath.toYears(o.expiry - block.timestamp);
        int256 d = OptionMath.delta(true, px, o.strike, t, o.vol);
        return d <= 0 ? 0 : (o.units * uint256(d)) / 1e18;
    }

    /// Close: before expiry and above the floor only its owner may (giving up nothing but the
    /// option); after, anyone. Sells everything it holds.
    function close(uint256 id) external nonReentrant {
        Option storage o = _options[id];
        if (o.status != Status.Active) revert NotActive();
        uint256 px = feed.price(o.marketId);
        bool due = block.timestamp >= o.expiry || equityAt(id, px) <= floorOf(id);
        if (!due) {
            if (msg.sender != o.owner) revert NotOwner();
            o.early = true;
        } else if (o.dueAt == 0) {
            o.dueAt = uint64(block.timestamp >= o.expiry ? o.expiry : block.timestamp);
        }
        _close(id, px);
    }

    function _close(uint256 id, uint256 px) private {
        Option storage o = _options[id];
        uint256 worth = _value(o.marketId, o.held, px);
        // Too little to sell (the pools' fees would take it, a hook may refuse it): it goes back as tokens.
        if (o.held > 0 && worth < MIN_TRADE) {
            _settle(id, true);
            return;
        }
        if (o.held > 0) {
            uint256 slip = uint256(markets[o.marketId].slipBps) * 1e14;
            if (o.dueAt != 0 && !o.early) {
                slip += CLOSE_SLIPPAGE_STEP * ((block.timestamp - o.dueAt) / CLOSE_STEP_EVERY);
                if (slip > CLOSE_SLIPPAGE) slip = CLOSE_SLIPPAGE;
            }
            uint256 minOut = V4.mulDiv(worth, 1e18 - slip, 1e18);
            uint256 sold = o.held;
            uint256 got = _swap(o.marketId, false, sold, minOut);
            o.held = 0;
            o.cash += uint128(got);
            emit Traded(id, false, sold, got, 0, o.cash);
        }
        _settle(id, false);
    }

    function _settle(uint256 id, bool inKind) private {
        Option storage o = _options[id];
        o.status = Status.Closed;
        o.result = int256(uint256(o.cash)) - int256(uint256(o.deposit));
        Market storage m = markets[o.marketId];
        m.open = m.open > o.notional ? m.open - uint64(o.notional) : 0;
        emit Closed(id, o.result, o.early, inKind);
    }

    /// A close that has been due for IN_KIND_AFTER and still cannot trade (a pool gone, a feed
    /// stopped): the owner takes the USDC and the tokens as they are.
    function closeInKind(uint256 id) external nonReentrant {
        Option storage o = _options[id];
        if (o.status != Status.Active) revert NotActive();
        if (msg.sender != o.owner) revert NotOwner();
        uint64 due = o.dueAt != 0 ? o.dueAt : o.expiry;
        if (block.timestamp < uint256(due) + IN_KIND_AFTER) revert NotYet();
        _settle(id, true);
    }

    /// The owner takes what a closed option holds.
    function withdraw(uint256 id, address to) external nonReentrant {
        Option storage o = _options[id];
        if (msg.sender != o.owner) revert NotOwner();
        if (o.status != Status.Closed || o.paid) revert NotClosed();
        o.paid = true;
        uint256 cash = o.cash;
        uint256 tokens = o.held;
        o.cash = 0;
        o.held = 0;
        if (cash > 0) usdc.safeTransfer(to, cash);
        if (tokens > 0) IERC20(feed.tokenOf(o.marketId)).safeTransfer(to, tokens);
        emit Paid(id, to, cash, tokens);
    }

    // ── swaps ────────────────────────────────────────────────────────────────

    /// Sell `amountIn` along the market's route (`buy`: USDC for the token, the route run backwards).
    function _swap(uint32 marketId, bool buy, uint256 amountIn, uint256 minOut) private returns (uint256 out) {
        out = abi.decode(poolManager.unlock(abi.encode(marketId, buy, amountIn)), (uint256));
        if (out < minOut || out == 0) revert Short(out, minOut);
    }

    /// Inside the PoolManager's lock: each hop sells exactly what the one before paid out, so only
    /// the first coin is owed and only the last is taken.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint32 marketId, bool buy, uint256 amountIn) = abi.decode(data, (uint32, bool, uint256));
        Hop[] memory hops = feed.route(marketId);
        uint256 n = hops.length;
        uint256 amount = amountIn;
        address coinIn;
        address coinOut;
        for (uint256 i; i < n; i++) {
            Hop memory h = hops[buy ? n - 1 - i : i];
            bool z = buy ? !h.zeroForOne : h.zeroForOne;
            int256 delta = poolManager.swap(
                h.key, SwapParams(z, -int256(amount), z ? V4.MIN_SQRT_PRICE_PLUS_ONE : V4.MAX_SQRT_PRICE_MINUS_ONE), ""
            );
            int128 d0 = int128(delta >> 128);
            int128 d1 = int128(delta);
            int128 paidIn = z ? d0 : d1;
            int128 got = z ? d1 : d0;
            // An exact-in swap that ran into its limit took less: the route would owe a coin it never got.
            if (paidIn != -int128(int256(amount)) || got <= 0) revert Short(0, 1);
            if (i == 0) coinIn = z ? h.key.currency0 : h.key.currency1;
            coinOut = z ? h.key.currency1 : h.key.currency0;
            amount = uint256(uint128(got));
        }
        poolManager.sync(coinIn);
        IERC20(coinIn).safeTransfer(address(poolManager), amountIn);
        poolManager.settle();
        poolManager.take(coinOut, address(this), amount);
        return abi.encode(amount);
    }

    // ── modules ──────────────────────────────────────────────────────────────

    /// One word back from a module, or `fallback_` when it reverts, runs out of gas or says nothing.
    /// Only the first word is copied back: a module answering with a huge blob cannot run the
    /// caller out of gas.
    function _word(address module, bytes memory data, uint256 fallback_) private view returns (uint256 v) {
        bool ok;
        uint256 size;
        assembly {
            ok := staticcall(300000, module, add(data, 32), mload(data), 0, 32)
            size := returndatasize()
            v := mload(0)
        }
        if (!ok || size < 32) return fallback_;
    }
}
