// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title yutori staking vault and Hard Floor pool
/// @notice Stakers put $YUTORI in one pool. The pool earns every Hard Floor
///         premium and a share of the protocol's buybacks (both raise the value
///         of a share), and it pays the gap when a trader's loss overshoots the
///         floor they bought cover for. Leaving takes a cooldown, during which
///         the stake still earns and still covers, so nobody can step out just
///         before a gap; a ready exit lapses if not taken within two days. Stake size also sets a trader's tier in the engine.
/// @dev Shares use a virtual offset (as OpenZeppelin's ERC4626 does) so the
///      first depositor cannot inflate the share price against later ones.
///      Nothing here lets the owner take staked tokens: the owner can only set
///      the engine address and tighten or loosen the per-event cover cap.
///      Stakers also earn HYPE: the token's creator fees are sent here (plain
///      transfer or `addRewards`) and split pro rata by shares, claimable any
///      time. Rewards are tracked with an accumulator, so a deposit costs the
///      same gas however many stakers there are.
contract YutoriVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    address public engine;

    uint256 public constant COOLDOWN = 7 days;
    /// @notice A ready exit must be taken within this long, or it lapses: nobody can hold one in
    ///         reserve and step out the moment a cover is coming.
    uint256 public constant EXIT_WINDOW = 2 days;
    uint256 public constant MAX_COVER_CAP_BPS = 2500;
    uint256 private constant VIRTUAL_SHARES = 1e3;
    uint256 private constant VIRTUAL_ASSETS = 1;

    /// @notice The most one cover may take, as a share of the pool.
    uint256 public coverCapBps = 1000;

    uint256 public totalShares;
    mapping(address => uint256) public sharesOf;

    struct Exit {
        uint256 shares;
        uint64 readyAt;
    }
    mapping(address => Exit) public exits;

    uint256 public totalPremiums;
    uint256 public totalCovered;

    // HYPE rewards (creator fees), pro rata by shares.
    uint256 private constant ACC = 1e30;
    /// @dev Below this many shares in the pool, rewards wait for stakers, so a
    ///      dust stake cannot blow up the per-share accumulator.
    uint256 public constant MIN_REWARD_SHARES = 1e21;
    uint256 public accRewardPerShare;
    uint256 public queuedRewards;
    uint256 public totalRewards;
    uint256 public totalClaimed;
    mapping(address => uint256) public rewardDebt;
    mapping(address => uint256) public unclaimed;

    event Staked(address indexed user, uint256 assets, uint256 shares);
    event ExitRequested(address indexed user, uint256 shares, uint64 readyAt);
    event Withdrawn(address indexed user, uint256 assets, uint256 shares);
    event Premium(address indexed from, uint256 assets);
    event Covered(address indexed to, uint256 requested, uint256 paid, bytes32 indexed ref);
    event EngineSet(address engine);
    event CoverCapSet(uint256 bps);
    event RewardsAdded(address indexed from, uint256 amount);
    event RewardsClaimed(address indexed user, uint256 amount);

    error NotEngine();
    error Zero();
    error NotReady();
    error Lapsed();
    error TooMuch();
    error SendFailed();

    constructor(IERC20 token_, address owner_) Ownable(owner_) {
        token = token_;
    }

    modifier onlyEngine() {
        if (msg.sender != engine) revert NotEngine();
        _;
    }

    // ── views ────────────────────────────────────────────────────────────

    function totalAssets() public view returns (uint256) {
        return token.balanceOf(address(this));
    }

    /// @notice What stakers own: the pool less the covers its guard has queued and not yet paid.
    ///         Those belong to the traders already, so a staker who leaves meanwhile, or one who
    ///         comes in, neither escapes nor buys into a share of them.
    function stakersAssets() public view returns (uint256) {
        uint256 a = totalAssets();
        uint256 owed = _queuedCovers();
        return a > owed ? a - owed : 0;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return (assets * (totalShares + VIRTUAL_SHARES)) / (stakersAssets() + VIRTUAL_ASSETS);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * (stakersAssets() + VIRTUAL_ASSETS)) / (totalShares + VIRTUAL_SHARES);
    }

    /// The engine seat is the cover guard (or, before one, a wallet that queues nothing). Bounded gas
    /// and a failed or short answer read as nothing queued: a broken seat never blocks an exit.
    function _queuedCovers() private view returns (uint256 owed) {
        address e = engine;
        if (e.code.length == 0) return 0;
        (bool ok, bytes memory r) = e.staticcall{gas: 30_000}(abi.encodeWithSignature("pendingCovers()"));
        if (ok && r.length >= 32) owed = abi.decode(r, (uint256));
    }

    /// @notice What a user's stake is worth now, in tokens (sets their tier).
    function stakedOf(address user) external view returns (uint256) {
        return convertToAssets(sharesOf[user]);
    }

    /// @notice HYPE a staker can claim now.
    function pendingRewards(address user) external view returns (uint256) {
        return unclaimed[user] + (sharesOf[user] * accRewardPerShare) / ACC - rewardDebt[user];
    }

    // ── stakers ──────────────────────────────────────────────────────────

    function stake(uint256 assets) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert Zero();
        shares = convertToShares(assets);
        if (shares == 0) revert Zero();
        token.safeTransferFrom(msg.sender, address(this), assets);
        _settle(msg.sender);
        totalShares += shares;
        sharesOf[msg.sender] += shares;
        rewardDebt[msg.sender] = (sharesOf[msg.sender] * accRewardPerShare) / ACC;
        _flushQueued(); // after the debt, so rewards that waited for stakers reach this one too
        emit Staked(msg.sender, assets, shares);
    }

    /// @notice Start the cooldown for `shares`. A new request replaces the old one.
    function requestExit(uint256 shares) external {
        if (shares == 0) revert Zero();
        if (shares > sharesOf[msg.sender]) revert TooMuch();
        uint64 readyAt = uint64(block.timestamp + COOLDOWN);
        exits[msg.sender] = Exit(shares, readyAt);
        emit ExitRequested(msg.sender, shares, readyAt);
    }

    function withdraw() external nonReentrant returns (uint256 assets) {
        Exit memory e = exits[msg.sender];
        if (e.shares == 0 || block.timestamp < e.readyAt) revert NotReady();
        if (block.timestamp > e.readyAt + EXIT_WINDOW) revert Lapsed();
        uint256 shares = e.shares > sharesOf[msg.sender] ? sharesOf[msg.sender] : e.shares;
        assets = convertToAssets(shares);
        delete exits[msg.sender];
        _settle(msg.sender);
        sharesOf[msg.sender] -= shares;
        totalShares -= shares;
        rewardDebt[msg.sender] = (sharesOf[msg.sender] * accRewardPerShare) / ACC;
        token.safeTransfer(msg.sender, assets);
        emit Withdrawn(msg.sender, assets, shares);
    }

    // ── income ───────────────────────────────────────────────────────────

    /// @notice Anyone can pay into the pool: Hard Floor premiums, buyback share.
    function addPremium(uint256 assets) external nonReentrant {
        if (assets == 0) revert Zero();
        token.safeTransferFrom(msg.sender, address(this), assets);
        totalPremiums += assets;
        emit Premium(msg.sender, assets);
    }

    /// @notice Pay HYPE to stakers (the token's creator fees). Sending HYPE
    ///         straight to this contract does the same.
    function addRewards() external payable {
        _addRewards(msg.sender, msg.value);
    }

    receive() external payable {
        _addRewards(msg.sender, msg.value);
    }

    /// @notice Send the caller every HYPE reward they have earned.
    function claim() external nonReentrant returns (uint256 amount) {
        _settle(msg.sender);
        rewardDebt[msg.sender] = (sharesOf[msg.sender] * accRewardPerShare) / ACC;
        amount = unclaimed[msg.sender];
        if (amount == 0) revert Zero();
        unclaimed[msg.sender] = 0;
        totalClaimed += amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert SendFailed();
        emit RewardsClaimed(msg.sender, amount);
    }

    function _addRewards(address from, uint256 amount) private {
        if (amount == 0) revert Zero();
        totalRewards += amount;
        queuedRewards += amount;
        _flushQueued();
        emit RewardsAdded(from, amount);
    }

    function _flushQueued() private {
        if (queuedRewards == 0 || totalShares < MIN_REWARD_SHARES) return;
        accRewardPerShare += (queuedRewards * ACC) / totalShares;
        queuedRewards = 0;
    }

    /// @dev Move what `user` earned so far into `unclaimed`. Callers reset
    ///      `rewardDebt` once the user's shares are final.
    function _settle(address user) private {
        uint256 earned = (sharesOf[user] * accRewardPerShare) / ACC;
        uint256 debt = rewardDebt[user];
        if (earned > debt) unclaimed[user] += earned - debt;
    }

    // ── cover ────────────────────────────────────────────────────────────

    /// @notice Pay a trader the part of a loss that went past their floor.
    ///         Capped per event so one gap can never drain the pool.
    /// @param ref The engine's position id (hashed), for the record.
    function cover(address to, uint256 assets, bytes32 ref) external onlyEngine nonReentrant returns (uint256 paid) {
        uint256 cap = (totalAssets() * coverCapBps) / 10_000;
        paid = assets > cap ? cap : assets;
        if (paid > 0) {
            totalCovered += paid;
            token.safeTransfer(to, paid);
        }
        emit Covered(to, assets, paid, ref);
    }

    // ── owner ────────────────────────────────────────────────────────────

    function setEngine(address engine_) external onlyOwner {
        engine = engine_;
        emit EngineSet(engine_);
    }

    function setCoverCap(uint256 bps) external onlyOwner {
        if (bps > MAX_COVER_CAP_BPS) revert TooMuch();
        coverCapBps = bps;
        emit CoverCapSet(bps);
    }
}
