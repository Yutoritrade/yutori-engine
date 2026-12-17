// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface IYutoriPolicies {
    function policyOf(bytes32 ref) external view returns (address user, uint256 maxCover);
}

interface IYutoriVaultCover {
    function cover(address to, uint256 assets, bytes32 ref) external returns (uint256 paid);
    function totalAssets() external view returns (uint256);
}

/// @title  yutori cover guard
/// @notice Stands between the engine and the staking vault as the vault's engine. A cover the
///         engine asks for is queued and paid only DELAY later, by anyone; meanwhile the owner's
///         emergency stop voids everything queued. A stolen engine key could otherwise buy itself
///         a policy (a premium from its own fuel) and cash it at once: now whatever it queues waits
///         in the open, long enough to be stopped. Each cover also needs the policy its premium
///         bought (in the fuel tank): it goes only to that trader, and all covers for one position
///         together stay within that policy. A daily limit caps what can be queued per window.
/// @dev    Fixed one-day windows: at the start of each the limit is set from the pool's assets
///         then. Over a window boundary at most two windows' limits can be queued in a short time.
///         Room and the window's limit are taken when a cover is queued; what a cover does not pay
///         (voided, lapsed, or held back by the vault's own cap) is given back to its position's room.
contract YutoriCoverGuard is Ownable2Step {
    IYutoriVaultCover public immutable vault;
    IYutoriPolicies public immutable policies;
    /// @notice How long a queued cover waits before anyone can pay it out.
    uint256 public constant DELAY = 12 hours;
    /// @notice A queued cover nobody paid out within this long after it was ready lapses.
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
    /// @notice Queued and not yet paid or dropped, in this epoch: the vault keeps it out of stakers' shares.
    uint256 public pendingCovers;

    event EngineSet(address engine);
    event DailyBpsSet(uint256 bps);
    /// @notice A cover asked for more than the day or its policy had left: `queuedAmount` is what was queued.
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

    constructor(IYutoriVaultCover vault_, IYutoriPolicies policies_, address owner_, address engine_, uint256 dailyBps_) Ownable(owner_) {
        if (dailyBps_ > MAX_DAILY_BPS) revert TooMuch();
        vault = vault_;
        policies = policies_;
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

    /// @notice Same call as the vault's: queue a cover of up to `assets` to `to`, within the
    ///         position's policy and today's limit. Returns 0, as nothing is paid now: `execute`
    ///         pays it once DELAY has passed. The queued amount counts against the position at once.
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
        if (ask > 0) {
            windowPaid += ask;
            coveredOf[ref] += ask;
            pendingCovers += ask;
            uint256 id = queuedCount++;
            uint256 readyAt = block.timestamp + DELAY;
            queued[id] = Queued(to, uint64(readyAt), epoch, uint128(ask), ref);
            emit CoverQueued(id, to, ask, ref, readyAt);
        }
        if (ask < assets) emit Limited(to, assets, ask, ref);
        return 0;
    }

    /// @notice Pay out a queued cover once it is ready. Anyone may: it goes only to its trader.
    ///         One voided by an emergency stop, or left past EXPIRES, is dropped and its room given back.
    function execute(uint256 id) external returns (uint256 paid) {
        Queued memory q = queued[id];
        if (q.amount == 0) revert Gone();
        bool void = q.epoch != epoch;
        if (!void && block.timestamp < q.readyAt) revert NotReady();
        delete queued[id];
        // A void one was already taken out of the pending total by the stop.
        if (!void) pendingCovers -= q.amount;
        if (void || block.timestamp > uint256(q.readyAt) + EXPIRES) {
            coveredOf[q.ref] -= q.amount;
            emit CoverDropped(id, q.ref, q.amount);
            return 0;
        }
        paid = vault.cover(q.to, q.amount, q.ref);
        // What the vault's own cap held back is the position's again.
        if (paid < q.amount) coveredOf[q.ref] -= q.amount - paid;
        emit CoverPaid(id, q.to, paid, q.ref);
    }

    /// @notice The emergency stop: every queued cover is void, the engine is locked out and the
    ///         limit is zero, at once. Undoing it takes the owner (the timelock).
    function stop() external onlyOwner {
        epoch += 1;
        pendingCovers = 0; // everything queued is void: it goes back to stakers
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

    /// @notice Takes effect at once, for the window under way too: 0 stops new covers immediately.
    function setDailyBps(uint256 bps) external onlyOwner {
        if (bps > MAX_DAILY_BPS) revert TooMuch();
        dailyBps = bps;
        if (block.timestamp < windowStart + WINDOW) windowLimit = (vault.totalAssets() * bps) / 10_000;
        emit DailyBpsSet(bps);
    }
}
