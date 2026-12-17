// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title  HyperCore access from HyperEVM
/// @notice Reads go through Hyperliquid's precompiles; actions go out through the CoreWriter system
///         contract and run on HyperCore a moment later, as the calling contract's own account.
/// @dev    Checked on Hyperliquid testnet (30 Nov 2026):
///         - a rejected action does not revert here: the EVM call succeeds and HyperCore drops it;
///         - two actions sent back to back both run;
///         - reads show HyperCore as it was when the EVM block was built, never history;
///         - an order names a market by its asset id (HIP-3: 100000 + dex·10000 + i), a read by its
///           read id (HIP-3: dex·10000 + i). Both are stored per market.
///         Units: read prices are human·10^(6−szDecimals), read sizes human·10^szDecimals, order
///         prices and sizes human·1e8, perp USD 1e6, spot USDC 1e8.
library HyperCore {
    address internal constant CORE_WRITER = 0x3333333333333333333333333333333333333333;
    address internal constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801;
    address internal constant MARK_PX = 0x0000000000000000000000000000000000000806;
    address internal constant ORACLE_PX = 0x0000000000000000000000000000000000000807;
    address internal constant MARGIN_SUMMARY = 0x000000000000000000000000000000000000080F;
    address internal constant PERP_ASSET_INFO = 0x000000000000000000000000000000000000080a;
    address internal constant POSITION = 0x0000000000000000000000000000000000000813;
    address internal constant CORE_USER_EXISTS = 0x0000000000000000000000000000000000000810;

    uint32 internal constant SPOT_DEX = type(uint32).max;
    uint64 internal constant USDC = 0;
    uint8 internal constant TIF_IOC = 3;

    /// A precompile given bad input burns all the gas it is handed: never hand it more than this.
    uint256 private constant READ_GAS = 60_000;

    error ReadFailed(address precompile);

    struct Position {
        int64 szi;
        uint64 entryNtl;
        int64 isolatedRawUsd;
        uint32 leverage;
        bool isIsolated;
    }

    struct Summary {
        int64 accountValue;
        uint64 marginUsed;
        uint64 ntlPos;
        int64 rawUsd;
    }

    struct AssetInfo {
        string coin;
        uint32 marginTableId;
        uint8 szDecimals;
        uint8 maxLeverage;
        bool onlyIsolated;
    }

    struct SpotBalance {
        uint64 total;
        uint64 hold;
        uint64 entryNtl;
    }

    function _read(address precompile, bytes memory input) private view returns (bytes memory out) {
        bool ok;
        (ok, out) = precompile.staticcall{gas: READ_GAS}(input);
        if (!ok || out.length == 0) revert ReadFailed(precompile);
    }

    function position(address user, uint32 readId) internal view returns (Position memory) {
        return abi.decode(_read(POSITION, abi.encode(user, readId)), (Position));
    }

    /// Checked on mainnet and testnet: works for HIP-3 markets by their read id.
    function assetInfo(uint32 readId) internal view returns (AssetInfo memory) {
        return abi.decode(_read(PERP_ASSET_INFO, abi.encode(readId)), (AssetInfo));
    }

    function markPx(uint32 readId) internal view returns (uint64) {
        return abi.decode(_read(MARK_PX, abi.encode(readId)), (uint64));
    }

    function oraclePx(uint32 readId) internal view returns (uint64) {
        return abi.decode(_read(ORACLE_PX, abi.encode(readId)), (uint64));
    }

    function summary(uint32 dex, address user) internal view returns (Summary memory) {
        return abi.decode(_read(MARGIN_SUMMARY, abi.encode(dex, user)), (Summary));
    }

    /// Whether `user` exists on HyperCore (checked on testnet). A transfer to one that does not
    /// costs the sender an extra $1, so sending everything to it would be refused.
    function userExists(address user) internal view returns (bool) {
        return abi.decode(_read(CORE_USER_EXISTS, abi.encode(user)), (bool));
    }

    function spotUsdc(address user) internal view returns (uint64) {
        return abi.decode(_read(SPOT_BALANCE, abi.encode(user, USDC)), (SpotBalance)).total;
    }

    // ── actions (encoded here, sent by the account that should act) ─────────

    function limitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint128 cloid) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(1), uint24(1), abi.encode(asset, isBuy, limitPx, sz, reduceOnly, TIF_IOC, cloid));
    }

    function usdClassTransfer(uint64 ntl, bool toPerp) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(1), uint24(7), abi.encode(ntl, toPerp));
    }

    /// Keep spot and perps apart ("disabled" abstraction), the mode every balance here is read in.
    function standardMode(address user) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(1), uint24(16), abi.encode(user, uint8(1)));
    }

    function sendAsset(address to, uint32 srcDex, uint32 dstDex, uint64 amountWei) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(1), uint24(13), abi.encode(to, address(0), srcDex, dstDex, USDC, amountWei));
    }

    // ── units ────────────────────────────────────────────────────────────────

    /// A read price as a WAD (1e18 = $1).
    function pxToWad(uint64 raw, uint8 szDecimals) internal pure returns (uint256) {
        return (uint256(raw) * 1e18) / 10 ** (6 - szDecimals);
    }

    /**
     * A WAD price as an order price (human·1e8) that Hyperliquid accepts: at most five significant
     * figures and at most 6 − szDecimals decimals; whole numbers are always allowed. `up` rounds up,
     * otherwise down (the book rounds buys up and sells down: toward filling, by under one tick).
     */
    function orderPx(uint256 wad, uint8 szDecimals, bool up) internal pure returns (uint64) {
        uint256 maxDec = 6 - szDecimals;
        uint256 dec;
        if (wad >= 1e18) {
            uint256 intDigits = 1;
            for (uint256 v = wad / 1e18; v >= 10; v /= 10) intDigits++;
            dec = intDigits >= 5 ? 0 : 5 - intDigits;
        } else {
            uint256 zeros;
            for (uint256 v = wad; v < 1e17 && zeros < 18; v *= 10) zeros++;
            dec = zeros + 5;
        }
        if (dec > maxDec) dec = maxDec;
        uint256 step = 10 ** (18 - dec);
        uint256 q = wad / step;
        if (up && q * step < wad) q++;
        return uint64((q * step) / 1e10);
    }
}
