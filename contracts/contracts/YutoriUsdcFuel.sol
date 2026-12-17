// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import {YutoriFuel} from "./YutoriFuel.sol";
import {IPoolManager, PoolKey, SwapParams, V4} from "./elysium/V4.sol";

/// @title  yutori fuel in USDC
/// @notice On Elysium: a trader keeps USDC here instead of $YTR. When they open an option, the
///         fuel it needs is bought with their USDC (USDC → HYPE → $YTR, through the Uniswap V4
///         pools) and put in their fuel tank in the same transaction; from there it burns as the
///         engine works, as any fuel does. Unused USDC can be taken back at any time.
/// @dev    No owner and no engine seat. A conversion runs only on the trader's own signed fuel grant
///         (the one the site has them sign for each open, YutoriFuel.Authorization) whose salt
///         commits to this contract, the USDC to spend and the fewest $YTR to accept
///         (`conversionSalt`). So anyone may send it, each grant converts once, the price is the
///         trader's, and the $YTR can only land in the trader's own fuel.
contract YutoriUsdcFuel is ReentrancyGuard {
    using SafeERC20 for IERC20;

    IPoolManager public immutable poolManager;
    IERC20 public immutable usdc;
    IERC20 public immutable ytr;
    YutoriFuel public immutable fuel;

    // The two pools, both against native HYPE (currency0 = address 0): HYPE/USDC and HYPE/$YTR.
    uint24 public immutable usdcPoolFee;
    int24 public immutable usdcPoolTickSpacing;
    address public immutable usdcPoolHooks;
    uint24 public immutable ytrPoolFee;
    int24 public immutable ytrPoolTickSpacing;
    address public immutable ytrPoolHooks;

    mapping(address => uint256) public usdcOf;
    /// @notice Grants already converted, by their fuel-tank digest.
    mapping(bytes32 => bool) public converted;

    error Zero();
    error NotEnough();
    error Expired();
    error Used();
    error BadSignature();
    error BadSalt();
    error Short(uint256 got, uint256 min);
    error NotPoolManager();

    event Deposited(address indexed user, address indexed from, uint256 usdc);
    event Withdrawn(address indexed user, uint256 usdc);
    event Converted(address indexed user, uint256 usdcIn, uint256 ytrOut, bytes32 indexed digest);

    constructor(IPoolManager poolManager_, YutoriFuel fuel_, IERC20 usdc_, PoolKey memory usdcPool, PoolKey memory ytrPool) {
        IERC20 ytr_ = fuel_.token();
        if (
            usdcPool.currency0 != address(0) || usdcPool.currency1 != address(usdc_) || ytrPool.currency0 != address(0)
                || ytrPool.currency1 != address(ytr_)
        ) revert Zero();
        poolManager = poolManager_;
        fuel = fuel_;
        usdc = usdc_;
        ytr = ytr_;
        usdcPoolFee = usdcPool.fee;
        usdcPoolTickSpacing = usdcPool.tickSpacing;
        usdcPoolHooks = usdcPool.hooks;
        ytrPoolFee = ytrPool.fee;
        ytrPoolTickSpacing = ytrPool.tickSpacing;
        ytrPoolHooks = ytrPool.hooks;
    }

    function usdcPoolKey() public view returns (PoolKey memory) {
        return PoolKey(address(0), address(usdc), usdcPoolFee, usdcPoolTickSpacing, usdcPoolHooks);
    }

    function ytrPoolKey() public view returns (PoolKey memory) {
        return PoolKey(address(0), address(ytr), ytrPoolFee, ytrPoolTickSpacing, ytrPoolHooks);
    }

    // ── the trader's USDC ────────────────────────────────────────────────────

    function deposit(uint256 amount) external {
        depositFor(msg.sender, amount);
    }

    function depositFor(address user, uint256 amount) public nonReentrant {
        if (amount == 0) revert Zero();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        usdcOf[user] += amount;
        emit Deposited(user, msg.sender, amount);
    }

    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert Zero();
        if (amount > usdcOf[msg.sender]) revert NotEnough();
        usdcOf[msg.sender] -= amount;
        usdc.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    // ── conversion ───────────────────────────────────────────────────────────

    /// @notice The salt a fuel grant carries to also convert `usdcIn` of the trader's USDC into at
    ///         least `minYtr` fuel here. `inner` is whatever the salt would have been otherwise
    ///         (random, or the engine's Hard Floor ask).
    function conversionSalt(uint256 usdcIn, uint256 minYtr, bytes32 inner) public view returns (bytes32) {
        return keccak256(abi.encode("yutori usdc fuel", address(this), usdcIn, minYtr, inner));
    }

    /// @notice Buy fuel with the trader's USDC, as their grant `a` says, and put it in their fuel tank.
    ///         Anyone may send it; the grant itself still goes to the fuel tank's `authorize` as usual.
    function convert(YutoriFuel.Authorization calldata a, bytes calldata signature, uint256 usdcIn, uint256 minYtr, bytes32 inner)
        external
        nonReentrant
        returns (uint256 got)
    {
        if (usdcIn == 0) revert Zero();
        if (block.timestamp > a.deadline) revert Expired();
        if (a.salt != conversionSalt(usdcIn, minYtr, inner)) revert BadSalt();
        bytes32 digest = fuel.authorizationDigest(a);
        if (converted[digest]) revert Used();
        if (!SignatureChecker.isValidSignatureNow(a.user, digest, signature)) revert BadSignature();
        if (usdcIn > usdcOf[a.user]) revert NotEnough();
        converted[digest] = true;
        usdcOf[a.user] -= usdcIn;

        got = abi.decode(poolManager.unlock(abi.encode(usdcIn)), (uint256));
        if (got < minYtr || got == 0) revert Short(got, minYtr);
        ytr.forceApprove(address(fuel), got);
        fuel.depositFor(a.user, got);
        emit Converted(a.user, usdcIn, got, digest);
    }

    /// USDC → HYPE → $YTR inside the PoolManager's lock, exact in: the HYPE nets out to zero.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        uint256 usdcIn = abi.decode(data, (uint256));
        // USDC is currency1 of its pool: selling it is one-for-zero.
        uint256 hype = _swap(usdcPoolKey(), false, usdcIn);
        // HYPE is currency0 of the $YTR pool: zero-for-one.
        uint256 out = _swap(ytrPoolKey(), true, hype);
        poolManager.sync(address(usdc));
        usdc.safeTransfer(address(poolManager), usdcIn);
        poolManager.settle();
        poolManager.take(address(ytr), address(this), out);
        return abi.encode(out);
    }

    function _swap(PoolKey memory key, bool zeroForOne, uint256 amountIn) private returns (uint256) {
        int256 delta = poolManager.swap(
            key, SwapParams(zeroForOne, -int256(amountIn), zeroForOne ? V4.MIN_SQRT_PRICE_PLUS_ONE : V4.MAX_SQRT_PRICE_MINUS_ONE), ""
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        int128 paidIn = zeroForOne ? d0 : d1;
        int128 got = zeroForOne ? d1 : d0;
        // An exact-in swap that ran into its price limit took less: the route would owe a coin it never got.
        if (paidIn != -int128(int256(amountIn)) || got <= 0) revert Short(0, 1);
        return uint256(uint128(got));
    }
}
