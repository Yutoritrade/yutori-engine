// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IEscrowPolicies {
    function policyOf(bytes32 ref) external view returns (address user, uint256 maxCover);
}

interface IEscrowVault {
    function cover(address to, uint256 assets, bytes32 ref) external returns (uint256 paid);
    function totalAssets() external view returns (uint256);
    function token() external view returns (IERC20);
}

/// @title  yutori cover guard with escrow
/// @notice The vault's engine. A cover the engine asks for is taken out of the vault AT ONCE, into
///         this contract, and paid to its trader only DELAY later, by anyone. Meanwhile the owner's
///         emergency stop voids it and the tokens go back to the vault.
///
///         Why the escrow: the vault prices shares on what it holds. With a cover only queued and
///         still in the vault, a staker who saw it in the public queue could leave at the old price
///         and leave the cover to those who stayed. Taken out when queued, the cover is already
///         priced in for everyone, from that block on.
///
///         As the guard before it: each cover needs the policy its premium bought (in the fuel
///         tank), goes only to that trader, and all covers for one position together stay within
///         that policy; a daily limit caps what can be queued per window; a stolen engine key can
///         only queue, in the open, where the stop can catch it.
/// @dev    Fixed one-day windows: at the start of each the limit is set from the pool's assets then.
///         The vault's own per-event cap applies when a cover is taken: only what the vault gives is
///         queued, and the rest of the ask is the position's again.
contract YutoriEscrowGuard is Ownable2Step {
    using SafeERC20 for IERC20;

    IEscrowVault public immutable vault;
    IEscrowPolicies public immutable policies;
    IERC20 public immutable token;
    /// @notice How long a queued cover waits before anyone can pay it out.
    uint256 public constant DELAY = 12 hours;
    /// @notice A queued cover nobody paid out within this long after it was ready goes back to the vault.
    uint256 public constant EXPIRES = 7 days;
    uint256 public constant MAX_DAILY_BPS = 2_500;
    uint256 public constant WINDOW = 1 days;
    address internal constant STOPPED = 0x000000000000000000000000000000000000dEaD;

    /// @notice What has been queued or paid so far for each position (never past its policy).
    mapping(bytes32 => uint256) public coveredOf;
    /// @notice The only address that may queue a cover (the engine's wallet).
    address public engine;
    /// @notice Most of the pool, in basis points, queued per window.
    uint256 public dailyBps;

    uint256 public windowStart;
    uint256 public windowLimit;
    uint256 public windowPaid;

    struct Queued {
        address to;
        uint64 readyAt;
        uint32 epoch;
        uint128 amount;
        bytes32 ref;
    }

    /// @notice Queued covers by id. An emergency stop moves the epoch on: every earlier one is void.
    mapping(uint256 => Queued) public queued;
    uint256 public queuedCount;
    uint32 public epoch;
    /// @notice Tokens held here for covers not yet paid or returned.
    uint256 public held;

    event EngineSet(address engine);
    event DailyBpsSet(uint256 bps);
    event Limited(address indexed to, uint256 requested, uint256 queuedAmount, bytes32 indexed ref);
    event CoverQueued(uint256 indexed id, address indexed to, uint256 amount, bytes32 indexed ref, uint256 readyAt);
    event CoverPaid(uint256 indexed id, address indexed to, uint256 paid, bytes32 indexed ref);
    event CoverDropped(uint256 indexed id, bytes32 indexed ref, uint256 amount);
    event Stopped(uint32 epoch);

    error NotEngine();
    error TooMuch();
    error NoPolicy();
    error NotReady();
    error Gone();

    constructor(IEscrowVault vault_, IEscrowPolicies policies_, address owner_, address engine_, uint256 dailyBps_) Ownable(owner_) {
        if (dailyBps_ > MAX_DAILY_BPS) revert TooMuch();
        vault = vault_;
        policies = policies_;
        token = vault_.token();
        engine = engine_;
        dailyBps = dailyBps_;
        emit EngineSet(engine_);
        emit DailyBpsSet(dailyBps_);
    }

    /// @notice What is left to queue in the current window.
    function remaining() public view returns (uint256) {
        if (block.timestamp >= windowStart + WINDOW) return (vault.totalAssets() * dailyBps) / 10_000;
        return windowLimit > windowPaid ? windowLimit - windowPaid : 0;
    }

    /// @notice Kept for a vault that subtracts covers still queued from stakers' assets: here they
    ///         have already left the vault, so there is nothing to subtract.
    function pendingCovers() external pure returns (uint256) {
        return 0;
    }

    /// @notice Same call as the vault's: queue a cover of up to `assets` to `to`, within the
    ///         position's policy and today's limit. The tokens leave the vault now, into escrow;
    ///         `execute` pays them out once DELAY has passed. Returns 0, as nothing is paid now.
    function cover(address to, uint256 assets, bytes32 ref) external returns (uint256) {
        if (msg.sender != engine) revert NotEngine();
        (address user, uint256 maxCover) = policies.policyOf(ref);
        if (user == address(0) || user != to) revert NoPolicy();
        uint256 room = maxCover > coveredOf[ref] ? maxCover - coveredOf[ref] : 0;
        if (block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            windowLimit = (vault.totalAssets() * dailyBps) / 10_000;
            windowPaid = 0;
        }
        uint256 left = windowLimit > windowPaid ? windowLimit - windowPaid : 0;
        if (room < left) left = room;
        uint256 ask = assets > left ? left : assets;
        uint256 took;
        if (ask > 0) {
            // Out of the vault now: from this block on the cover is in every staker's share price.
            uint256 before = token.balanceOf(address(this));
            vault.cover(address(this), ask, ref);
            took = token.balanceOf(address(this)) - before; // what the vault's own cap let through
        }
        if (took > 0) {
            windowPaid += took;
            coveredOf[ref] += took;
            held += took;
            uint256 id = queuedCount++;
            uint256 readyAt = block.timestamp + DELAY;
            queued[id] = Queued(to, uint64(readyAt), epoch, uint128(took), ref);
            emit CoverQueued(id, to, took, ref, readyAt);
        }
        if (took < assets) emit Limited(to, assets, took, ref);
        return 0;
    }

    /// @notice Pay out a queued cover once it is ready. Anyone may: it goes only to its trader.
    ///         One voided by an emergency stop, or left past EXPIRES, goes back to the vault and its
    ///         room is given back to its position.
    function execute(uint256 id) external returns (uint256 paid) {
        Queued memory q = queued[id];
        if (q.amount == 0) revert Gone();
        bool void = q.epoch != epoch;
        if (!void && block.timestamp < q.readyAt) revert NotReady();
        delete queued[id];
        held -= q.amount;
        if (void || block.timestamp > uint256(q.readyAt) + EXPIRES) {
            coveredOf[q.ref] -= q.amount;
            token.safeTransfer(address(vault), q.amount);
            emit CoverDropped(id, q.ref, q.amount);
            return 0;
        }
        paid = q.amount;
        token.safeTransfer(q.to, paid);
        emit CoverPaid(id, q.to, paid, q.ref);
    }

    /// @notice The emergency stop: every queued cover is void (anyone then returns each to the vault
    ///         with `execute`), the engine is locked out and the limit is zero, at once. Undoing it
    ///         takes the owner (the timelock).
    function stop() external onlyOwner {
        epoch += 1;
        engine = STOPPED;
        dailyBps = 0;
        windowLimit = 0;
        emit EngineSet(STOPPED);
        emit DailyBpsSet(0);
        emit Stopped(epoch);
    }

    function setEngine(address engine_) external onlyOwner {
        engine = engine_;
        emit EngineSet(engine_);
    }

    /// @notice Takes effect at once, for the window under way too, and never raises that window's
    ///         limit (only the next window's): 0 stops new covers immediately.
    function setDailyBps(uint256 bps) external onlyOwner {
        if (bps > MAX_DAILY_BPS) revert TooMuch();
        dailyBps = bps;
        if (block.timestamp < windowStart + WINDOW) {
            uint256 limit = (vault.totalAssets() * bps) / 10_000;
            if (limit < windowLimit) windowLimit = limit;
        }
        emit DailyBpsSet(bps);
    }
}
