// SPDX-License-Identifier: MIT
// Legacy: the version live on Elysium mainnet since 2026-11 (git 052ca16), kept to test the new contracts against it.
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {YutoriVaultV1 as YutoriVault} from "./YutoriVaultV1.sol";

interface IBurnable {
    function burn(uint256 amount) external;
}

/// @title yutori fuel tank
/// @notice The engine runs on $YUTORI. A trader keeps fuel here; while the
///         engine manages their position it burns fuel for the work (every
///         tick of delta-hedging), and a Hard Floor premium moves from the
///         trader's fuel to the staking pool. Unused fuel can be taken back
///         at any time.
/// @dev The engine can only burn a trader's own fuel or send it to the vault:
///      no function moves fuel to the engine, the owner or anyone else.
contract YutoriFuelV1 is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    YutoriVault public immutable vault;
    address public engine;

    mapping(address => uint256) public fuelOf;
    uint256 public totalBurned;
    uint256 public totalPremiums;

    event Deposited(address indexed user, address indexed from, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event Burned(address indexed user, uint256 amount, bytes32 indexed ref);
    event PremiumPaid(address indexed user, uint256 amount, bytes32 indexed ref);
    event EngineSet(address engine);

    error NotEngine();
    error Zero();
    error NotEnoughFuel();

    constructor(IERC20 token_, YutoriVault vault_, address owner_) Ownable(owner_) {
        token = token_;
        vault = vault_;
    }

    modifier onlyEngine() {
        if (msg.sender != engine) revert NotEngine();
        _;
    }

    function deposit(uint256 amount) external {
        depositFor(msg.sender, amount);
    }

    function depositFor(address user, uint256 amount) public nonReentrant {
        if (amount == 0) revert Zero();
        token.safeTransferFrom(msg.sender, address(this), amount);
        fuelOf[user] += amount;
        emit Deposited(user, msg.sender, amount);
    }

    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert Zero();
        if (fuelOf[msg.sender] < amount) revert NotEnoughFuel();
        fuelOf[msg.sender] -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Burn fuel for the engine's work on a position.
    function burnFuel(address user, uint256 amount, bytes32 ref) external onlyEngine nonReentrant {
        if (fuelOf[user] < amount) revert NotEnoughFuel();
        fuelOf[user] -= amount;
        totalBurned += amount;
        IBurnable(address(token)).burn(amount);
        emit Burned(user, amount, ref);
    }

    /// @notice Move a Hard Floor premium from the trader's fuel to the stakers.
    function payPremium(address user, uint256 amount, bytes32 ref) external onlyEngine nonReentrant {
        if (fuelOf[user] < amount) revert NotEnoughFuel();
        fuelOf[user] -= amount;
        totalPremiums += amount;
        token.forceApprove(address(vault), amount);
        vault.addPremium(amount);
        emit PremiumPaid(user, amount, ref);
    }

    function setEngine(address engine_) external onlyOwner {
        engine = engine_;
        emit EngineSet(engine_);
    }
}
