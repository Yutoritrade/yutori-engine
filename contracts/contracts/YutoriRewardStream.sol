// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IRewardVault {
    function addRewards() external payable;
}

/// @title yutori creator-fee reserve
/// @notice The token's creator fees (HYPE) are paid in here and streamed to
///         the staking vault evenly over `duration`. What has streamed belongs
///         to stakers and cannot come back. What has not streamed yet is the
///         reserve: the owner can pull it back, and anyone can see how much is
///         left, the rate and when the stream ends.
/// @dev Each new deposit re-spreads everything still unstreamed over a fresh
///      `duration`, so the rate never jumps by more than the new deposit.
///      `drip` is open to anyone; the engine calls it on a timer.
contract YutoriRewardStream is Ownable2Step, ReentrancyGuard {
    IRewardVault public immutable vault;

    uint256 public constant MIN_DURATION = 1 days;
    uint256 public constant MAX_DURATION = 90 days;

    uint256 public duration = 7 days;
    /// @notice HYPE per second, scaled by 1e18.
    uint256 public rate;
    uint64 public lastDrip;
    uint64 public endsAt;

    uint256 public totalFunded;
    uint256 public totalStreamed;
    uint256 public totalPulled;

    event Funded(address indexed from, uint256 amount, uint256 rate, uint64 endsAt);
    event Dripped(uint256 amount);
    event Pulled(address indexed to, uint256 amount);
    event DurationSet(uint256 duration);

    error Zero();
    error BadDuration();
    error SendFailed();

    constructor(IRewardVault vault_, address owner_) Ownable(owner_) {
        vault = vault_;
        lastDrip = uint64(block.timestamp);
        endsAt = uint64(block.timestamp);
    }

    // ── views ────────────────────────────────────────────────────────────

    /// @notice HYPE that has streamed since the last drip and is due to stakers.
    function due() public view returns (uint256) {
        uint256 until = block.timestamp < endsAt ? block.timestamp : endsAt;
        if (until <= lastDrip) return 0;
        uint256 amount = (rate * (until - lastDrip)) / 1e18;
        uint256 bal = address(this).balance;
        return amount > bal ? bal : amount;
    }

    /// @notice HYPE still in reserve once what is due has gone to stakers.
    function reserve() public view returns (uint256) {
        return address(this).balance - due();
    }

    /// @notice Current stream rate in HYPE per day (0 once the stream ended).
    function perDay() external view returns (uint256) {
        return block.timestamp < endsAt ? (rate * 1 days) / 1e18 : 0;
    }

    // ── stream ───────────────────────────────────────────────────────────

    /// @notice Pay creator fees in. Sending HYPE straight here does the same.
    function fund() external payable {
        _fund(msg.sender, msg.value);
    }

    receive() external payable {
        _fund(msg.sender, msg.value);
    }

    /// @notice Send what has streamed so far to the vault. Anyone may call it.
    function drip() public nonReentrant returns (uint256 amount) {
        amount = due();
        lastDrip = uint64(block.timestamp < endsAt ? block.timestamp : endsAt);
        if (amount == 0) return 0;
        totalStreamed += amount;
        vault.addRewards{value: amount}();
        emit Dripped(amount);
    }

    // ── owner ────────────────────────────────────────────────────────────

    /// @notice Take back HYPE that has not streamed yet. What is already due
    ///         goes to stakers first; the rest of the stream continues on what
    ///         is left, over the time that remains.
    ///         Asking for more than is left takes all of it.
    function pull(uint256 amount, address payable to) external onlyOwner returns (uint256) {
        drip();
        if (amount > address(this).balance) amount = address(this).balance;
        if (amount == 0) revert Zero();
        _respread(address(this).balance - amount, endsAt > block.timestamp ? endsAt - block.timestamp : 0);
        totalPulled += amount;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
        emit Pulled(to, amount);
        return amount;
    }

    function setDuration(uint256 d) external onlyOwner {
        if (d < MIN_DURATION || d > MAX_DURATION) revert BadDuration();
        duration = d;
        emit DurationSet(d);
    }

    // ── internals ────────────────────────────────────────────────────────

    function _fund(address from, uint256 amount) private {
        if (amount == 0) revert Zero();
        drip();
        totalFunded += amount;
        _respread(address(this).balance, duration);
        emit Funded(from, amount, rate, endsAt);
    }

    function _respread(uint256 amount, uint256 over) private {
        lastDrip = uint64(block.timestamp);
        if (over == 0 || amount == 0) {
            rate = 0;
            endsAt = uint64(block.timestamp);
            return;
        }
        rate = (amount * 1e18) / over;
        endsAt = uint64(block.timestamp + over);
    }
}
