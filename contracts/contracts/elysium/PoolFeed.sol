// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IPoolManager, Hop, V4} from "./V4.sol";

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// @title  yutori pool feed: token prices in USD from Uniswap v4 pools on Elysium
/// @notice A v4 pool keeps no price history, so this keeps one. Each market has a route of up to
///         three pools from its token to USDC, fixed when it is added. Anyone may `poke` a market
///         once a minute: the spot price along the route goes into a ring of the last 30 samples.
///         `price` is the median of the last 15, and only while they are fresh and span a quarter
///         of an hour: moving it takes holding the pools off their price for about eight minutes,
///         against every arbitrageur. `spotOk` says whether the spot sits near that median: the
///         book trades only then, so a swap pushed in the same block cannot set its price.
/// @dev    Prices are WAD USD per whole token. The owner only adds routes; a route never changes
///         (a new route is a new market id).
contract PoolFeed is Ownable2Step {
    IPoolManager public immutable poolManager;
    address public immutable usdc;

    uint256 public constant INTERVAL = 60; // seconds between samples of one market
    uint256 public constant KEEP = 30;
    uint256 public constant MEDIAN_OF = 15;
    uint256 public constant MAX_AGE = 3 minutes; // the newest sample is at most this old
    uint256 public constant MIN_SPAN = 14 minutes; // the 15 samples cover at least this
    uint256 public constant SPOT_BAND = 0.02e18;
    uint256 public constant MAX_HOPS = 3;

    struct Ring {
        uint128[KEEP] px;
        uint64[KEEP] at;
        uint8 next;
        uint8 count;
    }

    mapping(uint32 => Hop[]) internal _route;
    mapping(uint32 => address) public tokenOf;
    mapping(uint32 => uint8) public decimalsOf;
    mapping(uint32 => Ring) internal _ring;
    uint32[] internal _ids;

    event RouteAdded(uint32 indexed id, address indexed token, uint256 hops);
    event Poked(uint32 indexed id, uint256 px);

    error Listed();
    error BadRoute();
    error NoPrice();
    error Stale();
    error NotListed();

    constructor(IPoolManager poolManager_, address usdc_, address owner_) Ownable(owner_) {
        poolManager = poolManager_;
        usdc = usdc_;
    }

    // ── routes ───────────────────────────────────────────────────────────────

    /// Add market `id`: `token` to USDC through `hops`, each paying out what the next takes in.
    function addRoute(uint32 id, address token, Hop[] calldata hops) external onlyOwner {
        if (tokenOf[id] != address(0)) revert Listed();
        uint256 n = hops.length;
        if (token == address(0) || token == usdc || n == 0 || n > MAX_HOPS) revert BadRoute();
        address coin = token;
        for (uint256 i; i < n; i++) {
            (address tin, address tout) = V4.ends(hops[i]);
            if (tin != coin || hops[i].key.currency0 >= hops[i].key.currency1) revert BadRoute();
            if (V4.sqrtPrice(poolManager, hops[i].key) == 0) revert BadRoute();
            _route[id].push(hops[i]);
            coin = tout;
        }
        if (coin != usdc) revert BadRoute();
        tokenOf[id] = token;
        decimalsOf[id] = IDecimals(token).decimals();
        _ids.push(id);
        emit RouteAdded(id, token, n);
    }

    function route(uint32 id) external view returns (Hop[] memory) {
        return _route[id];
    }

    function ids() external view returns (uint32[] memory) {
        return _ids;
    }

    // ── prices ───────────────────────────────────────────────────────────────

    /// The price now along the route (WAD USD per token); zero when a pool has none.
    function spot(uint32 id) public view returns (uint256) {
        Hop[] storage hops = _route[id];
        uint256 n = hops.length;
        if (n == 0) revert NotListed();
        uint256 p = V4.Q128; // raw out per raw in, Q128
        for (uint256 i; i < n; i++) {
            uint256 h = V4.hopPrice(poolManager, hops[i]);
            if (h == 0) return 0;
            p = V4.mulDiv(p, h, V4.Q128);
        }
        // raw USDC (1e6) per raw token (10^dec) → WAD USD per whole token: × 10^dec × 1e12.
        return V4.mulDiv(p, 10 ** (uint256(decimalsOf[id]) + 12), V4.Q128);
    }

    /// Sample each market's spot price, at most once a minute each. Returns how many went in; a
    /// market too soon, unknown or without a price is skipped.
    function poke(uint32[] calldata which) external returns (uint256 n) {
        for (uint256 i; i < which.length; i++) {
            uint32 id = which[i];
            if (_route[id].length == 0) continue;
            Ring storage r = _ring[id];
            if (r.count != 0 && block.timestamp < r.at[(r.next + KEEP - 1) % KEEP] + INTERVAL) continue;
            uint256 px = spot(id);
            if (px == 0 || px > type(uint128).max) continue;
            r.px[r.next] = uint128(px);
            r.at[r.next] = uint64(block.timestamp);
            r.next = uint8((r.next + 1) % KEEP);
            if (r.count < KEEP) r.count++;
            n++;
            emit Poked(id, px);
        }
    }

    /// When a market was last sampled (0: never).
    function lastPoke(uint32 id) external view returns (uint256) {
        Ring storage r = _ring[id];
        return r.count == 0 ? 0 : r.at[(r.next + KEEP - 1) % KEEP];
    }

    /// The median of the last 15 samples and when the newest was taken, however old.
    function median(uint32 id) public view returns (uint256 px, uint256 newest, uint256 oldest) {
        Ring storage r = _ring[id];
        if (r.count < MEDIAN_OF) revert NoPrice();
        uint256[MEDIAN_OF] memory xs;
        for (uint256 i; i < MEDIAN_OF; i++) {
            uint256 k = (r.next + KEEP - 1 - i) % KEEP;
            xs[i] = r.px[k];
            if (i == 0) newest = r.at[k];
            if (i == MEDIAN_OF - 1) oldest = r.at[k];
        }
        // Insertion sort: fifteen numbers.
        for (uint256 i = 1; i < MEDIAN_OF; i++) {
            uint256 x = xs[i];
            uint256 j = i;
            while (j > 0 && xs[j - 1] > x) {
                xs[j] = xs[j - 1];
                j--;
            }
            xs[j] = x;
        }
        px = xs[MEDIAN_OF / 2];
    }

    /// The price the book uses (WAD USD per token): the median, while fresh and spread over time.
    function price(uint32 id) external view returns (uint256 px) {
        uint256 newest;
        uint256 oldest;
        (px, newest, oldest) = median(id);
        if (block.timestamp > newest + MAX_AGE || newest - oldest < MIN_SPAN) revert Stale();
    }

    /// Whether the spot price sits within SPOT_BAND of `px`.
    function spotNear(uint32 id, uint256 px) public view returns (bool) {
        uint256 s = spot(id);
        if (s == 0 || px == 0) return false;
        uint256 d = s > px ? s - px : px - s;
        return d * 1e18 <= SPOT_BAND * px;
    }
}
