// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IOwnable2Step {
    function acceptOwnership() external;
}

interface IVaultOwnerActions {
    function setEngine(address engine_) external;
    function setCoverCap(uint256 bps) external;
    function coverCapBps() external view returns (uint256);
}

interface IFuelOwnerActions {
    function setEngine(address engine_) external;
}

interface IGuardOwnerActions {
    function stop() external;
    function setDailyBps(uint256 bps) external;
    function dailyBps() external view returns (uint256);
}

interface IFlywheelOwnerActions {
    function setBurnBps(uint256 bps) external;
}

interface IStreamOwnerActions {
    function pull(uint256 amount, address payable to) external returns (uint256);
    function setDuration(uint256 d) external;
}

/// @title  yutori owner
/// @notice Owns the vault, the fuel tank, the flywheel, the reward stream and the cover guard in
///         place of the Safe. What can put stakers' or traders' money at risk goes through the
///         timelock and waits out its delay, so they see it coming and can leave first: who pays
///         covers out of the pool (the vault's engine, the guard's engine), raising any limit, and
///         anything else on these contracts (`execute`).
///
///         What only lowers that risk, or touches no one else's money, the guardian (the Safe) does
///         at once, with no delay:
///           - the emergency stop;
///           - lowering the vault's per-cover cap or the guard's daily limit, never raising them;
///           - locking the fuel tank's engine key out (a new key goes through the timelock);
///           - the flywheel's burn share and the reward stream (the team's own fees, not yet given out).
contract YutoriOwner {
    /// @notice An address nobody holds, put in the engine seats by the emergency stop.
    address public constant NOBODY = 0x000000000000000000000000000000000000dEaD;

    address public immutable timelock;
    address public immutable guardian;
    IVaultOwnerActions public immutable vault;
    IFuelOwnerActions public immutable fuel;
    IGuardOwnerActions public immutable guard;
    IFlywheelOwnerActions public immutable flywheel;
    IStreamOwnerActions public immutable stream;

    event Executed(address indexed target, uint256 value, bytes data);
    event EmergencyStop(address indexed by);
    /// @notice A step of the stop failed (false): the Safe must finish it through the timelock.
    event StopIncomplete(bool guardStopped, bool capZero, bool vaultLocked, bool fuelLocked);
    /// @notice An action the guardian took at once (no delay), by its function and argument.
    event Instant(bytes4 indexed action, uint256 value, address who);

    error NotTimelock();
    error NotGuardian();
    error CallFailed(bytes reason);
    /// @notice Only lower at once; raising waits for the timelock.
    error OnlyLower();

    constructor(
        address timelock_,
        address guardian_,
        IVaultOwnerActions vault_,
        IFuelOwnerActions fuel_,
        IGuardOwnerActions guard_,
        IFlywheelOwnerActions flywheel_,
        IStreamOwnerActions stream_
    ) {
        timelock = timelock_;
        guardian = guardian_;
        vault = vault_;
        fuel = fuel_;
        guard = guard_;
        flywheel = flywheel_;
        stream = stream_;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian();
        _;
    }

    /// @notice Any owner call on any contract this owns, once the timelock's delay has passed.
    function execute(address target, uint256 value, bytes calldata data) external payable returns (bytes memory result) {
        if (msg.sender != timelock) revert NotTimelock();
        bool ok;
        (ok, result) = target.call{value: value}(data);
        if (!ok) revert CallFailed(result);
        emit Executed(target, value, data);
    }

    /// @notice Take up ownership offered to this contract. Anyone may call it: it only completes a
    ///         transfer the current owner already started.
    function accept(IOwnable2Step target) external {
        target.acceptOwnership();
    }

    // ── at once, for the guardian: only less risk, or no one else's money ──────

    /// @notice The engine key is stolen, or something is wrong: lock the engine wallet out of the
    ///         vault, the fuel tank and the guard, void every queued cover and turn covers off, now.
    ///         Putting the guard and the vault back takes the timelock; the fuel key the guardian can
    ///         set again at once (setFuelEngine).
    function emergencyStop() external onlyGuardian {
        // The guard first: what a stolen key queued is void before anything else happens. Each step
        // is tried on its own: one that fails (a guard replaced since, say) never keeps the others
        // from locking the key out.
        bool g = _try(address(guard), abi.encodeCall(IGuardOwnerActions.stop, ()));
        bool c = _try(address(vault), abi.encodeCall(IVaultOwnerActions.setCoverCap, (0)));
        bool v = _try(address(vault), abi.encodeCall(IVaultOwnerActions.setEngine, (NOBODY)));
        bool f = _try(address(fuel), abi.encodeCall(IFuelOwnerActions.setEngine, (NOBODY)));
        emit EmergencyStop(msg.sender);
        if (!(g && c && v && f)) emit StopIncomplete(g, c, v, f);
    }

    /// @notice Lower the most the vault pays for one cover. Raising it takes the timelock.
    function lowerCoverCap(uint256 bps) external onlyGuardian {
        if (bps > vault.coverCapBps()) revert OnlyLower();
        vault.setCoverCap(bps);
        emit Instant(this.lowerCoverCap.selector, bps, address(0));
    }

    /// @notice Lower how much of the pool the guard may queue per day. Raising it takes the timelock.
    function lowerDailyLimit(uint256 bps) external onlyGuardian {
        if (bps > guard.dailyBps()) revert OnlyLower();
        guard.setDailyBps(bps);
        emit Instant(this.lowerDailyLimit.selector, bps, address(0));
    }

    /// @notice Lock the fuel tank's engine key out at once. A new key goes through the timelock
    ///         (`execute`): within what traders signed, a key can still reserve and burn their fuel,
    ///         so who holds it is not the guardian's alone to change.
    error OnlyStop();

    function setFuelEngine(address engine_) external onlyGuardian {
        if (engine_ != NOBODY) revert OnlyStop();
        fuel.setEngine(engine_);
        emit Instant(this.setFuelEngine.selector, 0, engine_);
    }

    /// @notice The flywheel's burn share of each buyback (the rest goes to the pool).
    function setBurnBps(uint256 bps) external onlyGuardian {
        flywheel.setBurnBps(bps);
        emit Instant(this.setBurnBps.selector, bps, address(0));
    }

    /// @notice Take back creator fees the stream has not given out yet (streamed HYPE stays with stakers).
    function streamPull(uint256 amount, address payable to) external onlyGuardian returns (uint256 pulled) {
        pulled = stream.pull(amount, to);
        emit Instant(this.streamPull.selector, pulled, to);
    }

    /// @notice How long new creator fees take to stream out.
    function setStreamDuration(uint256 d) external onlyGuardian {
        stream.setDuration(d);
        emit Instant(this.setStreamDuration.selector, d, address(0));
    }

    function _try(address target, bytes memory data) private returns (bool ok) {
        (ok,) = target.call(data);
    }
}
