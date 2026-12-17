// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {YutoriVault} from "./YutoriVault.sol";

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
///      A premium also writes the policy it buys: who it covers and how much the pool may pay
///      out for it. The cover guard pays nothing without one. A stolen engine key could buy a
///      policy for itself from its own fuel; the guard holds every cover for 12 hours, in the
///      open, so the Safe's emergency stop voids it before it is paid.
contract YutoriFuel is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    YutoriVault public immutable vault;
    address public engine;

    /// @notice A cover may reach this many premiums: 2% buys one budget at the token price of the
    ///         day, and the 2x room lets the token halve before the cover would fall short.
    uint256 public constant MAX_COVER_PER_PREMIUM = 100;

    struct Policy {
        address user;
        uint96 premium;
    }

    /// @notice A term's fuel set aside when an option starts: burned as the engine works, the rest
    ///         freed at the close. The trader cannot withdraw it meanwhile, nor can it stay locked
    ///         forever: past `until` anyone may free it.
    struct Reserve {
        address user;
        uint64 until;
        uint128 amount; // still set aside
    }

    mapping(address => uint256) public fuelOf;
    /// @notice Fuel set aside for running options: part of `fuelOf`, but not free to withdraw or spend.
    mapping(address => uint256) public lockedOf;
    mapping(bytes32 => Reserve) public reserves;
    /// @notice The policy each premium bought, by the engine's position ref.
    mapping(bytes32 => Policy) public policies;
    uint256 public totalBurned;
    uint256 public totalPremiums;

    event Deposited(address indexed user, address indexed from, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event Burned(address indexed user, uint256 amount, bytes32 indexed ref);
    event PremiumPaid(address indexed user, uint256 amount, bytes32 indexed ref);
    event EngineSet(address engine);
    event Reserved(address indexed user, uint256 amount, uint64 until, bytes32 indexed ref);
    event Released(address indexed user, uint256 amount, bytes32 indexed ref);

    error NotEngine();
    error Zero();
    error NotEnoughFuel();
    error PolicyExists();
    error ReserveExists();
    error NoReserve();
    error NotYet();
    error BadUntil();
    error NotAllowed();
    error Expired();
    error Used();
    error BadSignature();

    /// @notice What a trader has signed the engine may take from their fuel: premiums to the pool,
    ///         fuel set aside for a term, and fuel burned for the engine's work. Nothing else: a
    ///         stolen engine key can spend no more than traders have signed for and not yet used.
    struct Allowance {
        uint256 premium;
        uint256 reserve;
        uint256 burn;
    }

    /// @notice A trader's signed grant (EIP-712, see AUTHORIZATION_TYPEHASH). The domain has no chain
    ///         id, so a wallet on any network can sign it; the fuel tank's own address binds it.
    struct Authorization {
        address user;
        uint256 premium;
        uint256 reserve;
        uint256 burn;
        uint64 deadline;
        bytes32 salt;
    }

    bytes32 public constant AUTHORIZATION_TYPEHASH =
        keccak256("Authorization(address user,uint256 premium,uint256 reserve,uint256 burn,uint64 deadline,bytes32 salt)");
    bytes32 public immutable DOMAIN_SEPARATOR;

    mapping(address => Allowance) public allowanceOf;
    /// @notice Grants already used, by their digest: each one counts once.
    mapping(bytes32 => bool) public usedAuthorization;

    event Authorized(address indexed user, uint256 premium, uint256 reserve, uint256 burn, bytes32 digest);
    event Revoked(address indexed user);

    /// @notice The longest a reserve may be held: the longest option the core sells (366 days) plus a week.
    uint256 public constant MAX_RESERVE = 373 days;
    /// @notice What the emergency stop puts in the engine seat (YutoriOwner.NOBODY).
    address internal constant STOPPED = 0x000000000000000000000000000000000000dEaD;

    constructor(IERC20 token_, YutoriVault vault_, address owner_) Ownable(owner_) {
        token = token_;
        vault = vault_;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(keccak256("EIP712Domain(string name,string version,address verifyingContract)"), keccak256("yutori fuel"), keccak256("1"), address(this))
        );
    }

    /// @notice Add a trader's signed grant to what the engine may spend from their fuel. Anyone may
    ///         send it (the engine does, with the trader's signature from the site); it only ever adds
    ///         what the trader signed, once.
    function authorize(Authorization calldata a, bytes calldata signature) external {
        if (block.timestamp > a.deadline) revert Expired();
        bytes32 digest = authorizationDigest(a);
        if (usedAuthorization[digest]) revert Used();
        if (!SignatureChecker.isValidSignatureNow(a.user, digest, signature)) revert BadSignature();
        usedAuthorization[digest] = true;
        Allowance storage al = allowanceOf[a.user];
        al.premium += a.premium;
        al.reserve += a.reserve;
        al.burn += a.burn;
        emit Authorized(a.user, a.premium, a.reserve, a.burn, digest);
    }

    /// @notice The digest a trader signs for `a`.
    function authorizationDigest(Authorization calldata a) public view returns (bytes32) {
        bytes32 h = keccak256(abi.encode(AUTHORIZATION_TYPEHASH, a.user, a.premium, a.reserve, a.burn, a.deadline, a.salt));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, h));
    }

    /// @notice A trader takes back whatever they signed for and the engine has not used.
    function revoke() external {
        delete allowanceOf[msg.sender];
        emit Revoked(msg.sender);
    }

    function _spend(uint256 left, uint256 amount) private pure returns (uint256) {
        if (amount > left) revert NotAllowed();
        return left - amount;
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
        if (_free(msg.sender) < amount) revert NotEnoughFuel();
        fuelOf[msg.sender] -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Burn fuel for the engine's work on a position.
    function burnFuel(address user, uint256 amount, bytes32 ref) external onlyEngine nonReentrant {
        if (_free(user) < amount) revert NotEnoughFuel();
        allowanceOf[user].burn = _spend(allowanceOf[user].burn, amount);
        fuelOf[user] -= amount;
        totalBurned += amount;
        IBurnable(address(token)).burn(amount);
        emit Burned(user, amount, ref);
    }

    /// @notice Move a Hard Floor premium from the trader's fuel to the stakers.
    ///         One premium per position: a second would only let the pool pay twice.
    function payPremium(address user, uint256 amount, bytes32 ref) external onlyEngine nonReentrant {
        if (amount == 0) revert Zero();
        if (policies[ref].user != address(0)) revert PolicyExists();
        if (_free(user) < amount) revert NotEnoughFuel();
        allowanceOf[user].premium = _spend(allowanceOf[user].premium, amount);
        policies[ref] = Policy(user, SafeCast.toUint96(amount));
        fuelOf[user] -= amount;
        totalPremiums += amount;
        token.forceApprove(address(vault), amount);
        vault.addPremium(amount);
        emit PremiumPaid(user, amount, ref);
    }

    function _free(address user) private view returns (uint256) {
        return fuelOf[user] - lockedOf[user];
    }

    /// @notice Set a term's fuel aside as an option starts. One reserve per position.
    function reserve(address user, uint256 amount, uint64 until, bytes32 ref) external onlyEngine nonReentrant {
        if (amount == 0) revert Zero();
        // Never already due (it would not lock anything), never longer than any option can run.
        if (until <= block.timestamp || until > block.timestamp + MAX_RESERVE) revert BadUntil();
        if (reserves[ref].user != address(0)) revert ReserveExists();
        if (_free(user) < amount) revert NotEnoughFuel();
        allowanceOf[user].reserve = _spend(allowanceOf[user].reserve, amount);
        reserves[ref] = Reserve(user, until, SafeCast.toUint128(amount));
        lockedOf[user] += amount;
        emit Reserved(user, amount, until, ref);
    }

    /// @notice Burn fuel the engine has worked for, out of a position's reserve (never past it).
    function burnReserved(bytes32 ref, uint256 amount) external onlyEngine nonReentrant returns (uint256 burned) {
        Reserve storage r = reserves[ref];
        if (r.user == address(0)) revert NoReserve();
        burned = amount > r.amount ? r.amount : amount;
        if (burned == 0) return 0;
        r.amount -= uint128(burned);
        lockedOf[r.user] -= burned;
        fuelOf[r.user] -= burned;
        totalBurned += burned;
        IBurnable(address(token)).burn(burned);
        emit Burned(r.user, burned, ref);
    }

    /// @notice Free what is left of a reserve: the engine at the close; anyone once it is past `until`,
    ///         or at once while the engine is stopped or unset (an emergency stop never locks fuel in).
    function release(bytes32 ref) external nonReentrant {
        Reserve storage r = reserves[ref];
        if (r.user == address(0)) revert NoReserve();
        bool stopped = engine == address(0) || engine == STOPPED;
        if (msg.sender != engine && !stopped && block.timestamp < r.until) revert NotYet();
        uint256 left = r.amount;
        if (left == 0) return;
        r.amount = 0;
        lockedOf[r.user] -= left;
        emit Released(r.user, left, ref);
    }

    /// @notice Who a position's cover goes to and the most the pool may pay for it (0 if none bought).
    function policyOf(bytes32 ref) external view returns (address user, uint256 maxCover) {
        Policy memory p = policies[ref];
        return (p.user, uint256(p.premium) * MAX_COVER_PER_PREMIUM);
    }

    function setEngine(address engine_) external onlyOwner {
        engine = engine_;
        emit EngineSet(engine_);
    }
}
