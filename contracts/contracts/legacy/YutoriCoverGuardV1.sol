// SPDX-License-Identifier: MIT
// Legacy: the version live on Elysium mainnet since 2026-11 (git 052ca16), kept to test the new contracts against it.
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface IYutoriVaultCover {
    function cover(address to, uint256 assets, bytes32 ref) external returns (uint256 paid);
    function totalAssets() external view returns (uint256);
}

/// @title  yutori cover guard
/// @notice Stands between the engine and the staking vault as the vault's engine, and limits how
///         much the pool can pay out in covers per day. The vault caps each cover on its own; this
///         caps their sum, so a stolen engine key can take at most one day's limit before the
///         owner (the Safe) turns it off.
/// @dev    Fixed one-day windows: at the start of each the limit is set from the pool's assets
///         then. Over a window boundary at most two windows' limits can go out in a short time.
contract YutoriCoverGuardV1 is Ownable2Step {
    IYutoriVaultCover public immutable vault;
    /// @notice The only address that may ask for a cover (the engine's wallet).
    address public engine;
    /// @notice Most of the pool, in basis points, paid out per window.
    uint256 public dailyBps;
    uint256 public constant MAX_DAILY_BPS = 2_500;
    uint256 public constant WINDOW = 1 days;

    uint256 public windowStart;
    uint256 public windowLimit;
    uint256 public windowPaid;

    event EngineSet(address engine);
    event DailyBpsSet(uint256 bps);
    /// @notice A cover asked for more than the day had left: `paid` is what went out.
    event Limited(address indexed to, uint256 requested, uint256 paid, bytes32 indexed ref);

    error NotEngine();
    error TooMuch();

    constructor(IYutoriVaultCover vault_, address owner_, address engine_, uint256 dailyBps_) Ownable(owner_) {
        if (dailyBps_ > MAX_DAILY_BPS) revert TooMuch();
        vault = vault_;
        engine = engine_;
        dailyBps = dailyBps_;
        emit EngineSet(engine_);
        emit DailyBpsSet(dailyBps_);
    }

    /// @notice What is left to pay out in the current window.
    function remaining() public view returns (uint256) {
        if (block.timestamp >= windowStart + WINDOW) return (vault.totalAssets() * dailyBps) / 10_000;
        return windowLimit > windowPaid ? windowLimit - windowPaid : 0;
    }

    /// @notice Same call as the vault's: pay `to` up to `assets`, within today's limit.
    function cover(address to, uint256 assets, bytes32 ref) external returns (uint256 paid) {
        if (msg.sender != engine) revert NotEngine();
        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            windowLimit = (vault.totalAssets() * dailyBps) / 10_000;
            windowPaid = 0;
        }
        uint256 left = windowLimit > windowPaid ? windowLimit - windowPaid : 0;
        uint256 ask = assets > left ? left : assets;
        if (ask > 0) {
            paid = vault.cover(to, ask, ref);
            windowPaid += paid;
        }
        if (ask < assets) emit Limited(to, assets, paid, ref);
    }

    function setEngine(address engine_) external onlyOwner {
        engine = engine_;
        emit EngineSet(engine_);
    }

    /// @notice Takes effect at once, for the window under way too: 0 stops covers immediately.
    function setDailyBps(uint256 bps) external onlyOwner {
        if (bps > MAX_DAILY_BPS) revert TooMuch();
        dailyBps = bps;
        if (block.timestamp < windowStart + WINDOW) windowLimit = (vault.totalAssets() * bps) / 10_000;
        emit DailyBpsSet(bps);
    }
}
