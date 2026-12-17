// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {HyperCore} from "./HyperCore.sol";
import {OptionAccount} from "./OptionAccount.sol";
import {IHedge, IPricing, OptionView} from "./IModules.sol";
import {BookOps, Market, QuoteCheck, Withdrawal, Sweep} from "./BookOps.sol";

/// @title  yutori book: synthetic options run on chain
/// @notice The part that never changes. Every option lives in its own account on Hyperliquid (a
///         clone of OptionAccount) and is hedged with perps by whoever calls `rebalance`. What to
///         hold comes from a hedge module and the price from a pricing module; both only propose,
///         and an option keeps the modules (and the market terms) it was opened with to the end.
///
///         What the book guarantees whatever a module says:
///         - an account trades only its option's coin; no hedge order is sent while an earlier one
///           might still land, so orders in flight cannot stack past the option's size;
///         - money leaves an account only on its owner's word;
///         - past expiry or the floor anyone can close at once; a broken module, an order in flight,
///           a caller short of gas or a market that stopped quoting cannot keep an option open
///           (the last one costs the cover and takes a week);
///         - the result is the account's own value on Hyperliquid less its value once the option's
///           collateral was exactly in place, read only after every transfer has landed;
///         - the pool's cover (`overshoot`) is the loss past the budget measured where the close
///           began, at the oracle, on main-perp markets only, and only if a keeper saw the option
///           above its floor shortly before. Never: what the close itself cost, an early close by
///           the owner, an option whose size changed in a way none of its own orders explains (a
///           liquidation).
/// @dev    Money is USD·1e6, prices and sizes WADs, Hyperliquid sizes in lots (10^-szDecimals).
contract YutoriBook is Ownable2Step {
    using SafeCast for uint256;
    using SafeCast for int256;

    // ── limits no module can move ────────────────────────────────────────────
    /// How long a HIP-3 floor breach must last before anyone may close the option on it.
    uint256 internal constant BREACH_HOLD = 60;
    uint256 public constant MIN_BUDGET = 20e6;
    uint256 internal constant MIN_MONEYNESS = 0.5e18;
    uint256 internal constant MAX_MONEYNESS = 2e18;
    uint64 public constant MIN_TERM = 1 days;
    /// A Funding option not started by then may be voided by anyone: its budget stops holding module room.
    uint64 internal constant FUNDING_MAX = 1 hours;
    uint64 public constant MAX_TERM = 366 days;
    uint256 internal constant MIN_BAND = 0.01e18; // no hedge module can make it trade on every tick
    uint256 internal constant MAX_BAND = 0.25e18;
    uint256 internal constant MAX_FLOOR_BUFFER = 0.1e18;
    uint256 public constant MAX_DEVIATION = 0.01e18; // no opens or hedge trades while mark is >1% off oracle
    uint256 internal constant HEDGE_SLIPPAGE_START = 0.002e18; // a hedge order starts tight...
    uint256 internal constant HEDGE_SLIPPAGE_STEP = 0.002e18; // ...widens only after a miss...
    uint256 internal constant SLIPPAGE = 0.01e18; // ...to at most 1% through the oracle,
    uint256 internal constant ROOM_SHARE = 0.25e18; // and its worst cost stays within 25% of the room to the floor
    uint256 internal constant CLOSE_SLIPPAGE_START = 0.005e18; // a close starts tight and widens only after a miss
    uint256 internal constant CLOSE_SLIPPAGE_STEP = 0.005e18;
    uint256 internal constant CLOSE_SLIPPAGE = 0.03e18;
    uint64 internal constant ORDER_TIMEOUT = 30 seconds;
    uint64 internal constant LATE_WINDOW = 2 minutes; // after its timeout, an order is assumed able to land this long
    uint64 internal constant SETTLE_DELAY = 30 seconds;
    uint64 internal constant FUNDING_TIMEOUT = 30 seconds;
    uint64 internal constant BUSY_AFTER_WITHDRAW = 60 seconds;
    uint64 internal constant WITHDRAW_LAND_MAX = 10 minutes;
    uint64 public constant OBSERVE_WINDOW = 5 minutes; // cover needs a sighting above the floor this recent
    uint64 public constant FORCE_AFTER = 7 days;
    uint256 internal constant MAX_MARKETS_PER_ACCOUNT = 16;
    uint256 internal constant MIN_ORDER_USD = 10e6; // Hyperliquid refuses smaller orders
    uint32 internal constant DEFAULT_LEVERAGE = 20; // a new Hyperliquid account's leverage
    uint256 internal constant MODULE_GAS = 300_000;
    uint256 public constant MIN_GAS = 1_200_000; // a caller cannot starve the module calls
    uint128 private constant CLOID_TAG = uint128(0x79757472) << 96; // "ytr"

    enum Status {
        None,
        Funding, // money moving into place; nothing traded yet
        Active,
        Closing,
        Closed,
        Void // never started: closed with nothing traded
    }

    enum Kind {
        None,
        Pricing,
        Hedge
    }

    enum Pending {
        None,
        Transfer,
        Order
    }

    struct Module {
        Kind kind;
        bool live; // retired modules take no new options; the ones running keep it
        uint128 cap; // most budget it may run at once (USD·1e6): new versions start small
        uint128 running;
    }

    struct Option {
        address owner;
        address account;
        uint32 marketId;
        bool isCall;
        Status status;
        Pending pending;
        bool lastReduce;
        bool closeMissed; // the last close order timed out without filling
        bool noCover;
        uint8 shrinks;
        uint8 closeTries;
        uint8 hedgeMisses;
        uint32 orders;
        uint64 openedAt;
        uint64 expiry;
        uint64 pendingAt;
        uint64 lastOrderAt;
        uint64 lateUntil; // orders that timed out unseen might still land until then
        uint64 closeAt;
        uint64 okAt; // last time a keeper saw it above its floor
        int64 pendLots; // signed size of the order in flight
        int64 lateGrow; // signed size of growing orders that timed out unseen (they could still land)
        int64 lateCut; // the same for reduce-only orders (these cannot open anything on a flat account)
        int64 seenHeld; // the size last seen
        Market m;
        address pricing;
        address hedge;
        uint256 strike;
        uint256 units;
        uint256 vol;
        uint256 budget;
        uint256 need;
        int256 deposit;
        int256 closeEquity;
        int256 result;
        uint256 overshoot;
    }

    address public immutable accountImpl;
    address public guardian;
    bool public paused;

    Market[] internal _markets;
    Option[] internal _options;
    mapping(address => Module) public modules;
    mapping(address => address) public accountOwner;
    mapping(address => uint256) public liveOption; // account => option id + 1
    mapping(address => uint256) public accountCount;
    mapping(address => Withdrawal) public lastWithdrawal;
    mapping(address => Market[]) internal _traded; // every market the account ever traded
    mapping(address => Sweep) public sweeps;
    /// The last block an account queued an action on Hyperliquid. Precompiles show HyperCore as of
    /// the block's start, so in that block a balance read may still hold money already on its way
    /// out: no starting value is ever taken then.
    mapping(address => uint256) internal _actedIn;
    /// When a HIP-3 option was first seen below its floor at both prices (0: it is not).
    mapping(uint256 => uint256) public breachAt;
    /// The profit (USD·1e6) at which the owner lets anyone close the option; 0: none.
    mapping(uint256 => uint128) public takeProfit;

    event AccountCreated(address indexed owner, address account);
    event MarketSet(uint256 indexed marketId, Market market);
    event ModuleSet(address indexed module, Kind kind, bool live, uint128 cap);
    event GuardianSet(address guardian);
    event Paused(bool paused);
    event Opened(uint256 indexed id, address indexed owner, address account, uint32 marketId, bool isCall, uint256 strike, uint256 units, uint256 vol, uint64 expiry, uint256 budget, uint256 need);
    event Activated(uint256 indexed id, int256 deposit);
    event Voided(uint256 indexed id);
    event CollateralMoved(uint256 indexed id);
    event Order(uint256 indexed id, bool isBuy, uint256 lots, bool reduceOnly, uint64 limitPx);
    event Shrunk(uint256 indexed id, uint256 units);
    event Liquidated(uint256 indexed id, int256 seen, int256 now_);
    event Closing(uint256 indexed id, int256 equityAtOracle, bool byOwnerEarly);
    event Closed(uint256 indexed id, int256 result, uint256 overshoot, bool forced);
    event TakeProfitSet(uint256 indexed id, uint128 profit);
    event WithdrawSent(address indexed account, address indexed to, uint32 dex, uint256 amount);

    error IsPaused();
    error NotGuardian();
    error NotOwner();
    error BadMarket();
    error MarketFixed();
    error BadModule();
    error ModuleFull();
    error AccountBusy();
    error BadTerm();
    error BadQuote();
    error Underfunded(int256 have, uint256 need);
    error NotActive();
    error InFlight();
    error NothingToDo();
    error NotYet();
    error PriceGap();
    error NoPrice();
    error LowGas();
    error NoCover();

    constructor(address owner_, address guardian_) Ownable(owner_) {
        accountImpl = address(new OptionAccount());
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    modifier enoughGas() {
        if (gasleft() < MIN_GAS) revert LowGas();
        _;
    }

    // ── setup (owner: the timelock) ──────────────────────────────────────────

    /// A new market, checked against Hyperliquid itself (BookOps.checkMarket). After that only
    /// `live` can change: anything else is a new market.
    function setMarket(uint256 marketId, Market calldata m) external onlyOwner {
        if (marketId < _markets.length) {
            Market storage old = _markets[marketId];
            if (
                old.orderAsset != m.orderAsset || old.readId != m.readId || old.dex != m.dex || old.szDecimals != m.szDecimals || old.maxLeverage != m.maxLeverage
                    || old.maxSizeX != m.maxSizeX || old.coverable != m.coverable
            ) revert MarketFixed();
            old.live = m.live;
        } else {
            if (marketId != _markets.length) revert BadMarket();
            BookOps.checkMarket(m);
            _markets.push(m);
        }
        emit MarketSet(marketId, m);
    }

    function setModule(address module, Kind kind, bool live, uint128 cap) external onlyOwner {
        Module storage md = modules[module];
        if (kind == Kind.None || (md.kind != Kind.None && md.kind != kind)) revert BadModule();
        md.kind = kind;
        md.live = live;
        md.cap = cap;
        emit ModuleSet(module, kind, live, cap);
    }

    /// Without an owner a pause could never be lifted.
    function renounceOwnership() public pure override {
        revert NotGuardian();
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    /// The guardian can stop new options at once; running ones are not touched. Only the owner lifts it.
    function setPaused(bool p) external {
        if (msg.sender != owner() && (msg.sender != guardian || !p)) revert NotGuardian();
        paused = p;
        emit Paused(p);
    }

    // ── accounts ─────────────────────────────────────────────────────────────

    /// A new account for the caller. Fund it on Hyperliquid (send USDC to its address), then open.
    function newAccount() external returns (address account) {
        bytes32 salt = keccak256(abi.encode(msg.sender, accountCount[msg.sender]++));
        account = Clones.cloneDeterministic(accountImpl, salt);
        OptionAccount(account).init(address(this));
        accountOwner[account] = msg.sender;
        emit AccountCreated(msg.sender, account);
    }

    /// Send USDC from an idle account (`dex`: a perp dex, or HyperCore.SPOT_DEX for spot) to `to`.
    /// From spot it may take the main perps' money too, so one call empties an account.
    /// No option opens on the account until the money has visibly left, and one withdrawal at a
    /// time: a second waits until the first is seen, or until WITHDRAW_LAND_MAX has passed (then it
    /// was dropped: Hyperliquid runs or drops an action within seconds, the same assumption the
    /// late-order window rests on).
    function withdraw(address account, uint32 dex, uint256 amount, address to) external {
        if (accountOwner[account] != msg.sender) revert NotOwner();
        if (liveOption[account] != 0) revert AccountBusy();
        if (amount == 0) revert NothingToDo();
        if (!BookOps.knownDex(dex, _traded[account])) revert BadMarket();
        Withdrawal storage w = lastWithdrawal[account];
        (bool landed, ) = _withdrawalState(account);
        if (!landed) revert AccountBusy();
        w.totalBefore = _totalAll(account);
        w.amount = amount;
        w.at = uint64(block.timestamp);
        BookOps.withdraw(account, dex, amount, to, _traded[account]);
        emit WithdrawSent(account, to, dex, amount);
    }

    /// Anyone may close a position left on an idle account (an order that landed after its option
    /// was settled), on any market the account ever traded. Reduce-only: it can only bring the
    /// account back to flat. Starts tight and widens only after a try that filled nothing.
    function sweep(address account, uint256 index) external {
        if (liveOption[account] != 0) revert AccountBusy();
        BookOps.sweep(account, _traded[account][index], sweeps[account]);
    }

    /// The owner may drop from the account's list a market Hyperliquid no longer answers for (a
    /// delisting), once no money is left on its dex, so it does not block new options forever.
    function forget(address account, uint256 index) external {
        if (accountOwner[account] != msg.sender) revert NotOwner();
        if (liveOption[account] != 0) revert AccountBusy();
        BookOps.forget(account, _traded[account], index);
    }

    function tradedMarkets(address account) external view returns (Market[] memory) {
        return _traded[account];
    }

    // ── open ─────────────────────────────────────────────────────────────────

    struct OpenArgs {
        address account;
        uint32 marketId;
        bool isCall;
        uint256 moneyness; // strike / price, WAD
        uint64 expiry;
        uint256 budget; // USD·1e6
        address pricing;
        address hedge;
        bool needCover; // revert rather than open without the pool's cover
        uint256 minUnits; // revert rather than open a smaller option than the user was quoted
    }

    /// `open` with its take profit, in one transaction.
    function openWithTakeProfit(OpenArgs calldata a, uint128 profit) external returns (uint256 id) {
        id = open(a);
        setTakeProfit(id, profit);
    }

    /// The owner sets, moves or removes (0) the profit at which anyone may close the option. A close
    /// there is an early one (no cover), and what it pays is what its orders fill at.
    function setTakeProfit(uint256 id, uint128 profit) public {
        Option storage o = _options[id];
        if (msg.sender != o.owner) revert NotOwner();
        if (o.status > Status.Active) revert NotActive();
        takeProfit[id] = profit;
        emit TakeProfitSet(id, profit);
    }

    function open(OpenArgs calldata a) public returns (uint256 id) {
        if (paused) revert IsPaused();
        if (accountOwner[a.account] != msg.sender) revert NotOwner();
        (bool landed, ) = _withdrawalState(a.account);
        if (liveOption[a.account] != 0 || !landed || _actedIn[a.account] == block.number) revert AccountBusy();
        if (a.marketId >= _markets.length || !_markets[a.marketId].live) revert BadMarket();
        Market memory m = _markets[a.marketId];
        if (a.needCover && !m.coverable) revert NoCover();
        BookOps.checkMarket(m); // Hyperliquid may have changed the market since it was listed
        if (a.expiry < block.timestamp + MIN_TERM || a.expiry > block.timestamp + MAX_TERM) revert BadTerm();
        if (a.moneyness < MIN_MONEYNESS || a.moneyness > MAX_MONEYNESS || a.budget < MIN_BUDGET) revert BadQuote();
        _checkFlat(a.account, m);

        uint256 px = BookOps.priceOk(m, MAX_DEVIATION);
        (uint256 strike, uint256 units, uint256 vol) = IPricing(a.pricing).quote(a.marketId, a.isCall, a.moneyness, a.expiry, a.budget, px);
        if (units < a.minUnits) revert BadQuote();
        BookOps.checkQuote(QuoteCheck(a.isCall, a.moneyness, a.expiry, a.budget, m.maxSizeX, px, strike, units, vol, m.dex != 0));
        _take(a.pricing, Kind.Pricing, a.budget);
        _take(a.hedge, Kind.Hedge, a.budget);

        uint256 need = required(m, a.account, units, px, a.budget);
        int256 total = _total(a.account, m.dex);
        if (total < int256(need)) revert Underfunded(total, need);

        id = _options.length;
        Option storage o = _options.push();
        o.owner = msg.sender;
        o.account = a.account;
        o.marketId = a.marketId;
        o.isCall = a.isCall;
        o.status = Status.Funding;
        o.openedAt = uint64(block.timestamp);
        o.expiry = a.expiry;
        o.m = m;
        o.pricing = a.pricing;
        o.hedge = a.hedge;
        o.strike = strike;
        o.units = units;
        o.vol = vol;
        o.budget = a.budget;
        o.need = need;
        delete lastWithdrawal[a.account]; // landed: seen, or past the time any action takes
        liveOption[a.account] = id + 1;
        sweeps[a.account].tries = 0;
        emit Opened(id, msg.sender, a.account, a.marketId, a.isCall, strike, units, vol, a.expiry, a.budget, need);
        _placeCollateral(id, o);
        BookOps.payFee(a.account, units, px, total, need); // the book's fee, from spot, after the collateral move
        _actedIn[a.account] = block.number;
    }

    function _checkFlat(address account, Market memory m) private {
        BookOps.checkFlat(account, m, _traded[account], MAX_MARKETS_PER_ACCOUNT);
    }

    function _withdrawalState(address account) private view returns (bool, bool) {
        return BookOps.withdrawalState(account, lastWithdrawal[account], _traded[account], BUSY_AFTER_WITHDRAW, WITHDRAW_LAND_MAX);
    }

    /// Anyone may clear a withdrawal once it is seen to have left (the site does, right after), so a
    /// later deposit cannot make it look unseen.
    function confirmWithdrawal(address account) external {
        (, bool seen) = _withdrawalState(account);
        if (!seen) revert NotYet();
        delete lastWithdrawal[account];
    }

    /// What an account must hold for an option (see BookOps.required).
    function required(Market memory m, address account, uint256 units, uint256 px, uint256 budget) public view returns (uint256) {
        return BookOps.required(m, account, units, px, budget);
    }

    function _take(address module, Kind kind, uint256 budget) private {
        Module storage md = modules[module];
        if (md.kind != kind || !md.live) revert BadModule();
        if (md.running + budget > md.cap) revert ModuleFull();
        md.running += uint128(budget);
    }

    function _release(Option storage o) private {
        modules[o.pricing].running -= uint128(o.budget);
        modules[o.hedge].running -= uint128(o.budget);
        liveOption[o.account] = 0;
    }

    function _placeCollateral(uint256 id, Option storage o) private {
        if (!BookOps.placeCollateral(o.account, o.m.dex, o.need)) return;
        o.pending = Pending.Transfer;
        o.pendingAt = uint64(block.timestamp);
        emit CollateralMoved(id);
    }

    /// The collateral sits exactly where the hedge needs it and nowhere else on perps.
    function _placed(Option storage o) private view returns (bool) {
        int256 need = int256(o.need);
        int256 onDex = HyperCore.summary(o.m.dex, o.account).accountValue;
        if (onDex < need || onDex > need + 1e6) return false;
        return o.m.dex == 0 || HyperCore.summary(0, o.account).accountValue <= 1e6;
    }

    /// While the money moves into place. Once it is exactly there (and nothing is still moving) the
    /// option starts, with its starting value read only then. A move Hyperliquid dropped, or money
    /// sent in meanwhile, is placed again; money that is gone voids the option.
    function _fund(uint256 id, Option storage o) private returns (bool started) {
        if (_actedIn[o.account] == block.number) revert InFlight();
        bool placed = _placed(o);
        if (!placed && block.timestamp < o.pendingAt + FUNDING_TIMEOUT) revert InFlight();
        int256 total = _total(o.account, o.m.dex);
        if (total < int256(o.need)) {
            _void(id, o);
            return false;
        }
        if (!placed) {
            _placeCollateral(id, o);
            _actedIn[o.account] = block.number;
            return false;
        }
        o.deposit = total;
        o.status = Status.Active;
        o.pending = Pending.None;
        o.okAt = uint64(block.timestamp);
        emit Activated(id, total);
        return true;
    }

    function _void(uint256 id, Option storage o) private {
        o.status = Status.Void;
        o.pending = Pending.None;
        _release(o);
        emit Voided(id);
    }

    // ── run ──────────────────────────────────────────────────────────────────

    /// Anyone may call. Starts a funded option; past expiry or the floor starts the close at once;
    /// otherwise trades when the hedge module's target is far enough from what is held.
    function rebalance(uint256 id) external enoughGas {
        Option storage o = _options[id];
        bool started;
        if (o.status == Status.Funding) {
            if (!_fund(id, o)) return;
            started = true;
        } else if (o.status != Status.Active) {
            revert NotActive();
        }
        (int256 held, uint64 markRaw, uint64 oracleRaw) = _read(o);
        if (oracleRaw == 0 || markRaw == 0) revert NoPrice();
        _track(id, o, held);
        int256 eq = _equityAtOracle(o, held, markRaw, oracleRaw);
        int256 floor_ = _floor(o);
        if (block.timestamp >= o.expiry || eq <= floor_) {
            // On a HIP-3 market the dex's deployer sets the oracle and steers the mark: its floor
            // closes only once the account is below it at both prices, for a minute.
            if (block.timestamp < o.expiry && !_breachHeld(id, o, floor_)) return;
            _beginClose(id, o, held, eq, false);
            return;
        }
        o.okAt = uint64(block.timestamp);
        if (o.pending == Pending.Order) {
            if (started) return;
            revert InFlight();
        }
        bool done = _hedge(id, o, held, eq, floor_, markRaw, oracleRaw);
        if (!done && !started) revert NothingToDo();
    }

    /// Whether anyone may act on a floor breach now. Main perps: at once. HIP-3: only when the mark
    /// agrees and the breach has lasted BREACH_HOLD; false records its first sighting. A breach from
    /// before the option was last seen above its floor (okAt) is over and starts again.
    function _breachHeld(uint256 id, Option storage o, int256 floor_) private returns (bool) {
        if (o.m.dex == 0) return true;
        uint256 t = breachAt[id];
        // The account's value is at the mark: the equity a liquidation would see. Above the floor
        // there, there is no breach, and one seen before is over.
        if (_total(o.account, o.m.dex) - o.deposit > floor_) {
            if (t == 0) revert NotYet();
            delete breachAt[id];
            return false;
        }
        // A sighting from before the option was last seen above its floor, or older than two holds
        // (nobody looked in between, so it says nothing about the minute), starts over.
        if (t <= o.okAt || block.timestamp > t + 2 * BREACH_HOLD) {
            breachAt[id] = block.timestamp;
            return false;
        }
        if (block.timestamp < t + BREACH_HOLD) revert NotYet();
        return true;
    }

    /// Anyone may record that the option is above its floor (the pool's keepers do, every minute):
    /// the pool covers a gap only if such a sighting is recent when the close begins.
    function observe(uint256 id) external {
        Option storage o = _options[id];
        if (o.status != Status.Active) revert NotActive();
        (int256 held, uint64 markRaw, uint64 oracleRaw) = _read(o);
        if (oracleRaw == 0 || markRaw == 0) revert NoPrice();
        _track(id, o, held);
        if (block.timestamp < o.expiry && _equityAtOracle(o, held, markRaw, oracleRaw) > _floor(o)) o.okAt = uint64(block.timestamp);
        else revert NotYet();
    }

    /// One hedge step. False when there was nothing to do (and nothing changed).
    function _hedge(uint256 id, Option storage o, int256 held, int256 eq, int256 floor_, uint64 markRaw, uint64 oracleRaw) private returns (bool) {
        Market memory m = o.m;
        uint256 gap = _gap(markRaw, oracleRaw);
        // Not while the mark is far off, the price too coarse to trade within limits, or an
        // earlier order might still land.
        if (gap > MAX_DEVIATION || oracleRaw < 1e3 || ((o.lateGrow != 0 || o.lateCut != 0) && block.timestamp < o.lateUntil)) return false;
        if (!BookOps.sameSizes(m)) return false; // sizes or leverage changed on Hyperliquid: hold, only a close trades
        // A HIP-3 position changed by something other than our orders (a liquidation, or a halt that
        // settled it and may have put another contract in the slot): never traded again, only closed.
        if (o.noCover && m.dex != 0) return false;
        uint256 px = HyperCore.pxToWad(oracleRaw, m.szDecimals);

        OptionView memory v = _view(o);
        bool shrunk;
        (bool sok, uint256 smaller) = _call32(o.hedge, abi.encodeCall(IHedge.shrinkTo, (v, px, eq, block.timestamp)), MODULE_GAS);
        if (sok && smaller < o.units && smaller > 0 && o.shrinks < type(uint8).max) {
            o.units = smaller;
            o.shrinks++;
            v.units = smaller;
            shrunk = true;
            emit Shrunk(id, smaller);
        }

        (bool ok, uint256 raw) = _call32(o.hedge, abi.encodeCall(IHedge.target, (v, px, block.timestamp)), MODULE_GAS);
        if (!ok) return shrunk; // a module that cannot answer holds the hedge where it is
        int256 tgt = int256(raw);
        int256 lim = int256(o.units);
        if (o.isCall) tgt = tgt < 0 ? int256(0) : (tgt > lim ? lim : tgt);
        else tgt = tgt > 0 ? int256(0) : (tgt < -lim ? -lim : tgt);
        int256 one = int256(10 ** m.szDecimals);
        int256 tgtLots = (tgt * one) / 1e18;
        int256 diff = tgtLots - held;
        if (diff == 0) return shrunk;
        bool reduce = held != 0 && _abs(tgtLots) < _abs(held) && (tgtLots == 0 || (tgtLots > 0) == (held > 0));
        uint256 lots = _abs(diff);
        bool isBuy = diff > 0;

        uint256 slip = HEDGE_SLIPPAGE_START + HEDGE_SLIPPAGE_STEP * o.hedgeMisses;
        if (slip > SLIPPAGE) slip = SLIPPAGE;
        // Any hedge order costs at most a quarter of the room left to the floor: what it gives up
        // to the book is the option's own loss, never one the pool's cover would answer for.
        uint256 roomSlip = (ROOM_SHARE * uint256(eq - floor_)) / (lots * oracleRaw);
        // A coarse price (BookOps.COARSE_PX) rounds the limit by up to a whole tick: counted too.
        if (oracleRaw < 1e4) roomSlip = roomSlip > 1e18 / oracleRaw ? roomSlip - 1e18 / oracleRaw : 0;
        if (slip > roomSlip) slip = roomSlip;
        // The limit must reach past the mark when the mark sits on the far side of the oracle.
        if ((isBuy ? markRaw > oracleRaw : markRaw < oracleRaw) && slip <= gap) return shrunk;
        (uint256 limitWad, uint64 limitPx) = _limit(m, isBuy, slip);
        if (!_worthTrading(o, lots, one, limitWad)) return shrunk;
        _order(id, o, isBuy, lots, reduce, limitPx, held);
        return true;
    }

    function _worthTrading(Option storage o, uint256 lots, int256 one, uint256 limitWad) private view returns (bool) {
        (bool ok, uint256 band) = _call32(o.hedge, abi.encodeCall(IHedge.band, ()), MODULE_GAS);
        if (!ok || band > MAX_BAND) band = MAX_BAND;
        if (band < MIN_BAND) band = MIN_BAND;
        uint256 diffWad = (lots * 1e18) / uint256(one);
        if (diffWad * 1e18 <= band * o.units) return false;
        // Hyperliquid checks the $10 minimum at the rounded limit price.
        return (diffWad * limitWad) / 1e30 >= MIN_ORDER_USD;
    }

    /// The owner may close at any time (an early close gives up the pool's cover); anyone may once
    /// it is past expiry, the floor or the owner's take profit, without waiting for an order in flight. Call again until it
    /// is closed: each call sends the next reduce-only order or, once flat and quiet, settles.
    /// Past expiry it closes even if the market stopped quoting (then without cover; forceSettle).
    function close(uint256 id) external enoughGas {
        Option storage o = _options[id];
        if (o.status == Status.Funding) {
            if (msg.sender != o.owner && block.timestamp < o.expiry && block.timestamp < o.openedAt + FUNDING_MAX) revert NotYet();
            _void(id, o);
            return;
        }
        if (o.status != Status.Active && o.status != Status.Closing) revert NotActive();
        (bool readable, int256 held, uint64 markRaw, uint64 oracleRaw) = _tryRead(o);
        if (!readable || oracleRaw == 0 || markRaw == 0) {
            // The owner may give up the cover and leave at once; anyone else waits for expiry.
            if (o.status != Status.Active || (block.timestamp < o.expiry && msg.sender != o.owner)) revert NoPrice();
            o.status = Status.Closing;
            o.closeAt = uint64(block.timestamp);
            o.noCover = true;
            emit Closing(id, 0, false);
            return;
        }
        _track(id, o, held);
        bool early;
        int256 eq;
        if (o.status == Status.Active) {
            eq = _equityAtOracle(o, held, markRaw, oracleRaw);
            int256 floor_ = _floor(o);
            if (block.timestamp < o.expiry && eq > floor_) {
                if (msg.sender != o.owner) {
                    // At its take profit, at the oracle and at the mark both: one price jumping alone closes
                    // nothing. Once both are there it closes at once, on every market: the owner asked for it.
                    int256 tp = int256(uint256(takeProfit[id]));
                    if (tp == 0 || eq < tp || _total(o.account, o.m.dex) - o.deposit < tp) revert NotYet();
                }
                early = true;
            } else if (block.timestamp < o.expiry && msg.sender != o.owner && !_breachHeld(id, o, floor_)) {
                return;
            }
        } else if (o.pending == Pending.Order) {
            revert InFlight(); // Closing: one close order at a time
        }
        _beginClose(id, o, held, eq, early);
    }

    /// A close that cannot finish (a halted market, an oracle that stopped) leaves the owner a way
    /// out a week after the close began (anyone, after two): settled at what the account is worth
    /// (if Hyperliquid can still say), with no cover.
    function forceSettle(uint256 id) external enoughGas {
        Option storage o = _options[id];
        if (o.status != Status.Closing || block.timestamp < o.closeAt + FORCE_AFTER) revert NotYet();
        if (msg.sender != o.owner && block.timestamp < o.closeAt + 2 * FORCE_AFTER) revert NotOwner();
        int256 r = o.closeEquity;
        try this.totalOf(o.account, o.m.dex) returns (int256 t) {
            r = t - o.deposit;
        } catch {}
        o.noCover = true;
        o.result = r;
        o.overshoot = 0;
        o.status = Status.Closed;
        o.pending = Pending.None;
        _release(o);
        emit Closed(id, r, 0, true);
        if (o.m.dex != 0) {
            try this.totalOf(o.account, o.m.dex) returns (int256) {
                _sendHome(o);
            } catch {}
        }
    }

    function _beginClose(uint256 id, Option storage o, int256 held, int256 eq, bool early) private {
        bool fresh = o.status == Status.Active;
        if (fresh) {
            o.status = Status.Closing;
            o.closeEquity = eq;
            o.closeAt = uint64(block.timestamp);
            // No cover for an early close, or when no keeper had seen it above the floor lately:
            // the pool does not let anyone pick, after the fact, the moment its cover is measured.
            if (early || block.timestamp > o.okAt + OBSERVE_WINDOW) o.noCover = true;
            emit Closing(id, eq, early);
        }
        if (held == 0) {
            // Flat. Settle once nothing sent could still land.
            if (block.timestamp >= o.lastOrderAt + SETTLE_DELAY && o.pending != Pending.Order && (o.lateGrow == 0 || block.timestamp >= o.lateUntil)) _settle(id, o);
            else if (!fresh) revert NotYet(); // nothing to do yet: say so instead of a call that does nothing
            return;
        }
        if (o.closeMissed && o.closeTries < 5) o.closeTries++;
        o.closeMissed = false;
        (, uint64 px) = _limit(o.m, held < 0, CLOSE_SLIPPAGE_START + CLOSE_SLIPPAGE_STEP * o.closeTries);
        _order(id, o, held < 0, _abs(held), true, px, held);
    }

    function _settle(uint256 id, Option storage o) private {
        int256 r = _total(o.account, o.m.dex) - o.deposit;
        // The pool answers for the loss where the close began, not for what the close then cost.
        int256 base = r > o.closeEquity ? r : o.closeEquity;
        uint256 over = base < -int256(o.budget) ? uint256(-base) - o.budget : 0;
        if (over > o.budget) over = o.budget;
        if (o.noCover || !o.m.coverable) over = 0;
        o.result = r;
        o.overshoot = over;
        o.status = Status.Closed;
        o.pending = Pending.None;
        _release(o);
        emit Closed(id, r, over, false);
        if (o.m.dex != 0) _sendHome(o);
        _actedIn[o.account] = block.number;
    }

    /// Money left on a HIP-3 dex goes back to the main perps, where the next option finds it.
    function _sendHome(Option storage o) private {
        int256 onDex = HyperCore.summary(o.m.dex, o.account).accountValue;
        if (onDex > 0) OptionAccount(o.account).act(HyperCore.sendAsset(o.account, o.m.dex, 0, (uint256(onDex) * 100).toUint64()));
    }

    function _order(uint256 id, Option storage o, bool isBuy, uint256 lots, bool reduce, uint64 px, int256 held) private {
        if (o.pending == Pending.Order) _toLate(o); // replaced while in flight: it may still land
        o.orders++;
        _send(o.account, o.m, isBuy, lots, reduce, px, CLOID_TAG | (uint128(id) << 32) | uint128(o.orders));
        o.pending = Pending.Order;
        o.pendingAt = uint64(block.timestamp);
        o.lastOrderAt = uint64(block.timestamp);
        o.seenHeld = held.toInt64();
        o.pendLots = (isBuy ? int256(lots) : -int256(lots)).toInt64();
        o.lastReduce = reduce;
        emit Order(id, isBuy, lots, reduce, px);
    }

    function _limit(Market memory m, bool isBuy, uint256 slip) private view returns (uint256, uint64) {
        return BookOps.limit(m, isBuy, slip);
    }

    function _send(address account, Market memory m, bool isBuy, uint256 lots, bool reduce, uint64 px, uint128 cloid) private {
        BookOps.send(account, m, isBuy, lots, reduce, px, cloid);
    }

    /**
     * What the account shows now, against what our orders explain. A change in the direction of the
     * order in flight (or of one that timed out unseen), no larger than it, is that order landing.
     * Anything else that shrinks the position while the option runs is Hyperliquid liquidating or
     * deleveraging it: the pool does not cover that option. An order counts as missed once its
     * timeout passes unseen; it may still land for LATE_WINDOW, and no hedge order goes out until
     * then.
     */
    function _track(uint256 id, Option storage o, int256 held) private {
        if (block.timestamp >= o.lateUntil) {
            o.lateGrow = 0;
            o.lateCut = 0;
        }
        int256 delta = held - o.seenHeld;
        if (o.pending == Pending.Order) {
            if (delta != 0) {
                if (_explains(o.pendLots, delta)) {
                    o.pending = Pending.None;
                    o.hedgeMisses = 0;
                    o.closeMissed = false;
                } else {
                    _absorb(id, o, held, delta);
                }
            } else if (block.timestamp >= o.pendingAt + ORDER_TIMEOUT) {
                if (o.status == Status.Closing && o.lastReduce) o.closeMissed = true;
                else if (o.hedgeMisses < 4) o.hedgeMisses++;
                _toLate(o);
            } else {
                return;
            }
        } else if (delta != 0) {
            _absorb(id, o, held, delta);
        }
        o.seenHeld = held.toInt64();
    }

    /// The order in flight becomes a late one: it may still land until LATE_WINDOW after its timeout.
    function _toLate(Option storage o) private {
        if (o.lastReduce) o.lateCut += o.pendLots;
        else o.lateGrow += o.pendLots;
        uint64 until = o.pendingAt + ORDER_TIMEOUT + LATE_WINDOW;
        if (until > o.lateUntil) o.lateUntil = until;
        o.pending = Pending.None;
    }

    /// A change our order in flight does not explain: a late order landing, or else Hyperliquid.
    function _absorb(uint256 id, Option storage o, int256 held, int256 delta) private {
        if (_explains(o.lateGrow, delta)) o.lateGrow -= int64(delta);
        else if (_explains(o.lateCut, delta)) o.lateCut -= int64(delta);
        else _unexplained(id, o, held);
    }

    function _explains(int256 lots, int256 delta) private pure returns (bool) {
        return lots != 0 && (delta > 0) == (lots > 0) && _abs(delta) <= _abs(lots);
    }

    /// Shrunk by something other than our orders (a liquidation, deleveraging), or grown past the
    /// option's size: the pool does not cover this option.
    function _unexplained(uint256 id, Option storage o, int256 held) private {
        if (o.status != Status.Active) return;
        if (_abs(held) < _abs(o.seenHeld) || _abs(held) * 1e18 > o.units * 10 ** o.m.szDecimals) {
            o.noCover = true;
            emit Liquidated(id, o.seenHeld, held);
        }
    }

    // ── module calls: capped gas, at most one word read back ────────────────

    function _call32(address target, bytes memory data, uint256 gas_) private view returns (bool ok, uint256 word) {
        assembly ("memory-safe") {
            ok := staticcall(gas_, target, add(data, 32), mload(data), 0, 0)
            if lt(returndatasize(), 32) { ok := 0 }
            if ok {
                let p := mload(0x40)
                returndatacopy(p, 0, 32)
                word := mload(p)
            }
        }
    }

    /// Where the option closes. A hedge module that fails here cannot block a close: the floor then
    /// sits at the budget itself.
    function _floor(Option storage o) private view returns (int256) {
        (bool ok, uint256 fb) = _call32(o.hedge, abi.encodeCall(IHedge.floorBuffer, ()), 50_000);
        if (!ok) fb = 0;
        if (fb > MAX_FLOOR_BUFFER) fb = MAX_FLOOR_BUFFER;
        return -int256((o.budget * (1e18 - fb)) / 1e18);
    }

    // ── views ────────────────────────────────────────────────────────────────

    function equity(uint256 id) public view returns (int256) {
        Option storage o = _options[id];
        if (o.status == Status.Closed) return o.result;
        if (o.status != Status.Active && o.status != Status.Closing) return 0;
        return _total(o.account, o.m.dex) - o.deposit;
    }

    function option(uint256 id) external view returns (Option memory) {
        return _options[id];
    }

    function market(uint256 id) external view returns (Market memory) {
        return _markets[id];
    }

    function optionCount() external view returns (uint256) {
        return _options.length;
    }

    /// Spot, main perps and `dex` together (a call that may fail, for forceSettle).
    function totalOf(address account, uint32 dex) external view returns (int256) {
        return _total(account, dex);
    }

    /// Size, mark and oracle (a call that may fail, for close).
    function readOf(address account, uint32 readId) external view returns (int256 held, uint64 markRaw, uint64 oracleRaw) {
        held = HyperCore.position(account, readId).szi;
        markRaw = HyperCore.markPx(readId);
        oracleRaw = HyperCore.oraclePx(readId);
    }

    function _read(Option storage o) private view returns (int256 held, uint64 markRaw, uint64 oracleRaw) {
        held = HyperCore.position(o.account, o.m.readId).szi;
        markRaw = HyperCore.markPx(o.m.readId);
        oracleRaw = HyperCore.oraclePx(o.m.readId);
    }

    function _tryRead(Option storage o) private view returns (bool ok, int256 held, uint64 markRaw, uint64 oracleRaw) {
        try this.readOf(o.account, o.m.readId) returns (int256 h, uint64 mk, uint64 orc) {
            return (true, h, mk, orc);
        } catch {
            return (false, 0, 0, 0);
        }
    }

    function _equityAtOracle(Option storage o, int256 held, uint64 markRaw, uint64 oracleRaw) private view returns (int256) {
        return _total(o.account, o.m.dex) - o.deposit + held * (int256(uint256(oracleRaw)) - int256(uint256(markRaw)));
    }

    /// Spot, main perps and the option's dex: moving money between them never changes it.
    function _total(address account, uint32 dex) private view returns (int256 t) {
        t = int256(HyperCore.summary(0, account).accountValue) + int256(uint256(HyperCore.spotUsdc(account)) / 100);
        if (dex != 0) t += int256(HyperCore.summary(dex, account).accountValue);
    }

    function _totalAll(address account) private view returns (int256) {
        return BookOps.totalAll(account, _traded[account]);
    }

    function _gap(uint64 a, uint64 b) private pure returns (uint256) {
        uint256 d = a > b ? a - b : b - a;
        return (d * 1e18) / b;
    }

    function _view(Option storage o) private view returns (OptionView memory) {
        return OptionView(o.isCall, o.strike, o.units, o.vol, o.openedAt, o.expiry, o.budget, o.shrinks);
    }

    function _abs(int256 x) private pure returns (uint256) {
        return uint256(x < 0 ? -x : x);
    }
}
