// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IOwnable2Step {
    function acceptOwnership() external;
}

interface IVaultOwnerActions {
    function setEngine(address engine_) external;
    function setCoverCap(uint256 bps) external;
}

interface IFuelOwnerActions {
    function setEngine(address engine_) external;
}

/// @title  yutori owner
/// @notice Owns the vault, the fuel tank, the flywheel and the cover guard in place of the Safe.
///         Every owner action goes through the timelock and waits out its delay, so stakers see it
///         coming. The one exception is the emergency stop, which the guardian (the Safe) can pull
///         at once: it only takes powers away (the engine wallet is locked out of the vault and the
///         fuel tank, and covers are off), and putting any of them back goes through the timelock.
contract YutoriOwner {
    /// @notice An address nobody holds, put in the engine seats by the emergency stop.
    address public constant NOBODY = 0x000000000000000000000000000000000000dEaD;

    address public immutable timelock;
    address public immutable guardian;
    IVaultOwnerActions public immutable vault;
    IFuelOwnerActions public immutable fuel;

    event Executed(address indexed target, uint256 value, bytes data);
    event EmergencyStop(address indexed by);

    error NotTimelock();
    error NotGuardian();
    error CallFailed(bytes reason);

    constructor(address timelock_, address guardian_, IVaultOwnerActions vault_, IFuelOwnerActions fuel_) {
        timelock = timelock_;
        guardian = guardian_;
        vault = vault_;
        fuel = fuel_;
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

    /// @notice The engine key is stolen, or something is wrong: lock the engine wallet out of the
    ///         vault and the fuel tank and turn covers off, now. Undoing it takes the timelock.
    function emergencyStop() external {
        if (msg.sender != guardian) revert NotGuardian();
        vault.setCoverCap(0);
        vault.setEngine(NOBODY);
        fuel.setEngine(NOBODY);
        emit EmergencyStop(msg.sender);
    }
}
