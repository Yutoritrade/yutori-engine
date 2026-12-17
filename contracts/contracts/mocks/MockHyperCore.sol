// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IPricing, IHedge, OptionView} from "../onchain/IModules.sol";
import {OptionMath} from "../onchain/OptionMath.sol";
import {HyperCore} from "../onchain/HyperCore.sol";

address constant MOCK_CORE = 0x000000000000000000000000000000000000c0DE;

/// A small HyperCore for tests, placed at MOCK_CORE. Actions queue up and run only on `process()`,
/// as Hyperliquid runs them a moment after the EVM call: tests can look at the gap in between.
/// IOC orders fill at the mark when the limit allows; like Hyperliquid, an order under $10, a
/// reduce-only order that would not reduce, or a limit that does not reach is dropped silently.
contract MockHyperCore {
    struct Mkt {
        uint32 readId;
        uint32 dex;
        uint8 szDec;
        bool set;
    }

    mapping(uint32 => Mkt) public byAsset;
    mapping(uint32 => uint64) public mark;
    mapping(uint32 => uint64) public oracle;
    /// A market whose oracle read fails (the precompile reverts).
    mapping(uint32 => bool) public oracleDown;
    mapping(uint32 => uint32) public dexOf;
    mapping(uint32 => uint8) public szDecOf;
    mapping(uint32 => uint8) public maxLevOf;
    mapping(uint32 => bool) public isolatedOnly;
    mapping(uint32 => bool) public dead; // reads of this market fail (a delisting)
    mapping(address => mapping(uint32 => int64)) public szi;
    mapping(address => mapping(uint32 => int256)) public cash; // USD·1e6 per dex
    mapping(address => uint256) public spot; // USD·1e6
    mapping(address => bool) public unknown; // not yet on HyperCore: the first transfer in costs the sender $1
    mapping(address => uint8) public abstraction; // set by action 16 (1 = spot and perps apart)
    mapping(address => uint32[]) internal reads;
    mapping(address => mapping(uint32 => bool)) internal seen;
    address[] internal qFrom;
    bytes[] internal qData;
    uint256 public processed;
    uint256 public dropped;
    uint256 public constant FEE_PPM = 450; // 0.045% (a constant: the code is copied in place, so no constructor runs)

    function setMarket(uint32 asset, uint32 readId, uint32 dex, uint8 szDec, uint8 maxLev, bool onlyIsolated) external {
        byAsset[asset] = Mkt(readId, dex, szDec, true);
        dexOf[readId] = dex;
        szDecOf[readId] = szDec;
        maxLevOf[readId] = maxLev;
        isolatedOnly[readId] = onlyIsolated;
    }

    function setPx(uint32 readId, uint64 markRaw, uint64 oracleRaw) external {
        mark[readId] = markRaw;
        oracle[readId] = oracleRaw;
    }

    function fund(address user, uint32 dex, int256 usd) external {
        cash[user][dex] += usd;
    }

    /// Set a position outright (what a liquidation, ADL or a late fill leaves behind).
    function setSzi(address user, uint32 readId, int64 lots) external {
        szi[user][readId] = lots;
        if (!seen[user][readId]) {
            seen[user][readId] = true;
            reads[user].push(readId);
        }
    }

    function setUnknown(address user, bool u) external {
        unknown[user] = u;
    }

    function setOracleDown(uint32 readId, bool d) external {
        oracleDown[readId] = d;
    }

    function setDead(uint32 readId, bool d) external {
        dead[readId] = d;
    }

    function fundSpot(address user, uint256 usd) external {
        spot[user] += usd;
    }

    function record(address from, bytes calldata data) external {
        qFrom.push(from);
        qData.push(data);
    }

    function queued() external view returns (uint256) {
        return qData.length - processed;
    }

    /// Run everything queued, in order.
    function process() external {
        uint256 n = qData.length;
        for (uint256 i = processed; i < n; i++) _apply(qFrom[i], qData[i]);
        processed = n;
    }

    /// Drop everything queued without running it (an action Hyperliquid refused).
    function discard() external {
        dropped += qData.length - processed;
        processed = qData.length;
    }

    function accountValue(address u, uint32 dex) public view returns (int256 v) {
        v = cash[u][dex];
        uint32[] storage r = reads[u];
        for (uint256 i; i < r.length; i++) if (dexOf[r[i]] == dex) v += int256(szi[u][r[i]]) * int256(uint256(mark[r[i]]));
    }

    function _apply(address u, bytes memory data) private {
        uint24 action = (uint24(uint8(data[1])) << 16) | (uint24(uint8(data[2])) << 8) | uint24(uint8(data[3]));
        bytes memory p = new bytes(data.length - 4);
        for (uint256 i; i < p.length; i++) p[i] = data[i + 4];
        if (action == 1) return _order(u, p);
        if (action == 7) {
            (uint64 ntl, bool toPerp) = abi.decode(p, (uint64, bool));
            if (toPerp) {
                if (spot[u] < ntl) return _drop();
                spot[u] -= ntl;
                cash[u][0] += int256(uint256(ntl));
            } else {
                if (accountValue(u, 0) < int256(uint256(ntl))) return _drop();
                cash[u][0] -= int256(uint256(ntl));
                spot[u] += ntl;
            }
            return;
        }
        if (action == 13) {
            (address to,, uint32 src, uint32 dst,, uint64 amountWei) = abi.decode(p, (address, address, uint32, uint32, uint64, uint64));
            uint256 usd = amountWei / 100;
            uint256 fee = unknown[to] ? 1e6 : 0; // charged on top, the stricter reading of the docs
            if (src == HyperCore.SPOT_DEX) {
                if (spot[u] < usd + fee) return _drop();
                spot[u] -= usd + fee;
            } else {
                if (accountValue(u, src) < int256(usd + fee)) return _drop();
                cash[u][src] -= int256(usd + fee);
            }
            unknown[to] = false;
            if (dst == HyperCore.SPOT_DEX) spot[to] += usd;
            else cash[to][dst] += int256(usd);
            return;
        }
        if (action == 16) {
            (address who, uint8 mode) = abi.decode(p, (address, uint8));
            if (who != u || mode == 0 || mode > 3) return _drop();
            abstraction[u] = mode;
            return;
        }
        _drop();
    }

    function _order(address u, bytes memory p) private {
        (uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduce,,) = abi.decode(p, (uint32, bool, uint64, uint64, bool, uint8, uint128));
        Mkt memory m = byAsset[asset];
        if (!m.set) return _drop();
        uint64 mk = mark[m.readId];
        uint256 markOrder = (uint256(mk) * 1e8) / 10 ** (6 - m.szDec);
        if (isBuy ? limitPx < markOrder : limitPx > markOrder) return _drop();
        uint256 lots = sz / 10 ** (8 - m.szDec);
        int64 cur = szi[u][m.readId];
        if (reduce) {
            if ((isBuy && cur >= 0) || (!isBuy && cur <= 0)) return _drop();
            uint256 have = uint256(int256(cur < 0 ? -cur : cur));
            if (lots > have) lots = have;
        }
        uint256 notional = lots * mk; // USD·1e6
        // As on Hyperliquid: under $10 at the limit price is refused, except a reduce-only order
        // that closes the whole position (checked on testnet).
        bool closesAll = reduce && lots == uint256(int256(cur < 0 ? -cur : cur));
        uint256 atLimit = (lots * uint256(limitPx)) / (10 ** m.szDec * 100);
        if (atLimit < 10e6 && !closesAll) return _drop();
        // Initial margin at 20x for the size after the fill, out of the dex's account value.
        int256 after_ = int256(cur) + (isBuy ? int256(lots) : -int256(lots));
        uint256 im = (uint256(after_ < 0 ? -after_ : after_) * mk) / 20;
        if (!reduce && accountValue(u, m.dex) - int256((notional * FEE_PPM) / 1e6) < int256(im)) return _drop();
        int256 signed = isBuy ? int256(lots) : -int256(lots);
        szi[u][m.readId] = int64(int256(cur) + signed);
        cash[u][m.dex] -= signed * int256(uint256(mk)) + int256((notional * FEE_PPM) / 1e6);
        if (!seen[u][m.readId]) {
            seen[u][m.readId] = true;
            reads[u].push(m.readId);
        }
    }

    function _drop() private {
        dropped++;
    }

    /// What the precompile at `pc` returns for `input`.
    function answer(address pc, bytes calldata input) external view returns (bytes memory) {
        if (pc == HyperCore.POSITION) {
            (address u, uint32 r) = abi.decode(input, (address, uint32));
            require(!dead[r], "dead market");
            return abi.encode(HyperCore.Position(szi[u][r], 0, 0, 20, false));
        }
        if (pc == HyperCore.PERP_ASSET_INFO) {
            uint32 r = abi.decode(input, (uint32));
            return abi.encode(HyperCore.AssetInfo("", 0, szDecOf[r], maxLevOf[r], isolatedOnly[r]));
        }
        if (pc == HyperCore.MARK_PX) return abi.encode(mark[abi.decode(input, (uint32))]);
        if (pc == HyperCore.ORACLE_PX) {
            uint32 r = abi.decode(input, (uint32));
            require(!oracleDown[r], "oracle down");
            return abi.encode(oracle[r]);
        }
        if (pc == HyperCore.MARGIN_SUMMARY) {
            (uint32 dex, address u) = abi.decode(input, (uint32, address));
            return abi.encode(HyperCore.Summary(int64(accountValue(u, dex)), 0, 0, 0));
        }
        if (pc == HyperCore.SPOT_BALANCE) {
            (address u,) = abi.decode(input, (address, uint64));
            return abi.encode(HyperCore.SpotBalance(uint64(spot[u] * 100), 0, 0));
        }
        if (pc == HyperCore.CORE_USER_EXISTS) return abi.encode(!unknown[abi.decode(input, (address))]);
        revert("unknown precompile");
    }
}

/// Placed at each precompile address: forwards the read to the mock core.
contract PrecompileStub {
    fallback(bytes calldata input) external returns (bytes memory) {
        return MockHyperCore(MOCK_CORE).answer(address(this), input);
    }
}

/// Placed at the CoreWriter address.
contract CoreWriterStub {
    event RawAction(address indexed user, bytes data);

    function sendRawAction(bytes calldata data) external {
        MockHyperCore(MOCK_CORE).record(msg.sender, data);
        emit RawAction(msg.sender, data);
    }
}

/// Prices at a fixed vol (tests). `mult` sizes the option off its budget, to test bad quotes.
contract FixedVolPricing is IPricing {
    uint256 public vol;
    uint256 public mult = 1e18;
    uint256 public strikeMult = 1e18;
    uint256 public cap; // the most size, in budgets (0: none)

    function setCap(uint256 c) external {
        cap = c;
    }

    constructor(uint256 vol_) {
        vol = vol_;
    }

    function setStrikeMult(uint256 k) external {
        strikeMult = k;
    }

    function set(uint256 vol_, uint256 mult_) external {
        vol = vol_;
        mult = mult_;
    }

    function quote(uint32, bool isCall, uint256 moneyness, uint64 expiry, uint256 budget, uint256 px) external view returns (uint256 strike, uint256 units, uint256 v) {
        strike = (((px * moneyness) / 1e18) * strikeMult) / 1e18;
        uint256 premium = OptionMath.price(isCall, px, strike, OptionMath.toYears(expiry - block.timestamp), vol);
        units = (((budget * 1e12 * 1e18) / premium) * mult) / 1e18;
        if (cap != 0 && units * px > cap * budget * 1e30) units = (cap * budget * 1e30) / px;
        v = vol;
    }
}

/// A hedge module gone wrong, for tests: asks for far more than the option, or fails outright.
contract RogueHedge is IHedge {
    int256 public want;
    bool public broken;

    function set(int256 want_, bool broken_) external {
        want = want_;
        broken = broken_;
    }

    function target(OptionView calldata, uint256, uint256) external view returns (int256) {
        require(!broken, "broken");
        return want;
    }

    function band() external pure returns (uint256) {
        return 0;
    }

    function floorBuffer() external view returns (uint256) {
        if (broken) {
            // burn the gas it is given
            uint256 x;
            while (true) x++;
        }
        return 1e18; // asks to close at once; the book caps it at 10%
    }

    function shrinkTo(OptionView calldata o, uint256, int256, uint256) external pure returns (uint256) {
        return o.units * 10; // asks to grow; the book never grows an option
    }
}

/// Exposes the option math and price rounding to tests.
contract MathHarness {
    function delta(bool isCall, uint256 s, uint256 k, uint256 t, uint256 vol) external pure returns (int256) {
        return OptionMath.delta(isCall, s, k, t, vol);
    }

    function price(bool isCall, uint256 s, uint256 k, uint256 t, uint256 vol) external pure returns (uint256) {
        return OptionMath.price(isCall, s, k, t, vol);
    }

    function orderPx(uint256 wad, uint8 szDecimals, bool up) external pure returns (uint64) {
        return HyperCore.orderPx(wad, szDecimals, up);
    }
}

/// Shrinks to half without asking for any trade (tests that a shrink is kept on its own).
contract ShrinkHedge is IHedge {
    function target(OptionView calldata, uint256, uint256) external pure returns (int256) {
        return 0;
    }

    function band() external pure returns (uint256) {
        return 0.05e18;
    }

    function floorBuffer() external pure returns (uint256) {
        return 0.03e18;
    }

    function shrinkTo(OptionView calldata o, uint256, int256, uint256) external pure returns (uint256) {
        return o.units / 2;
    }
}

/// Answers with too few bytes (a module that does not speak the interface).
contract MuteHedge {
    fallback() external {
        assembly {
            return(0, 4)
        }
    }
}

/// Answers with a huge return blob (tests that the book reads back one word only).
contract BombHedge {
    fallback() external {
        assembly {
            return(0, 200000)
        }
    }
}
