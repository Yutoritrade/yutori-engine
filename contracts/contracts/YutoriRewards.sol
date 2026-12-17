// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title yutori trading rewards pool
/// @notice A pool of HYPE for traders. Anyone may top it up; nobody can take HYPE out of it, the
///         owner included: it leaves only as a trader's claim. Traders earn points on the
///         terminal; points reach stations; each station adds its HYPE. The engine (the signer)
///         signs, on request, the total HYPE of every station a wallet has reached, and the wallet
///         claims here, at once, to itself, what that total adds to what it already took: one claim
///         per station, or several stations in one.
/// @dev Limits that hold whoever signs:
///      - a voucher pays only the wallet it names (msg.sender), before its deadline, and only the
///        part of its total not paid yet: a voucher used once, or an older smaller one, pays nothing;
///      - in any hour at most `hourBps` of the pool (as it stood when the hour began) is paid out,
///        never above the hard ceiling of 50%, so a stolen signer key cannot empty the pool at once:
///        the owner pauses and sets a new signer.
contract YutoriRewards is Ownable2Step, ReentrancyGuard, EIP712 {
    uint256 public constant MAX_HOUR_BPS = 5_000;
    uint256 public constant HOUR = 1 hours;
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address account,uint256 total,uint256 deadline)");

    address public signer;
    uint256 public hourBps = 2_500;
    bool public paused;

    /// @notice What each wallet has taken so far, all its claims together (0: nothing yet).
    mapping(address => uint256) public claimed;
    uint256 public claimedTotal;
    /// @notice Wallets that claimed at least once.
    uint256 public claims;

    /// @notice The current hour's window: when it began, the pool then, and what it paid so far.
    uint256 public windowStart;
    uint256 public windowBase;
    uint256 public windowPaid;

    event Funded(address indexed from, uint256 amount);
    event Claimed(address indexed account, uint256 amount);
    event SignerSet(address signer);
    event HourBpsSet(uint256 bps);
    event PausedSet(bool paused);

    error Zero();
    error IsPaused();
    error Expired();
    error BadSignature();
    error NothingDue();
    error PoolShort();
    error HourCap();
    error BadBps();
    error SendFailed();

    constructor(address owner_, address signer_) Ownable(owner_) EIP712("YutoriRewards", "2") {
        if (signer_ == address(0)) revert Zero();
        signer = signer_;
        emit SignerSet(signer_);
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    function fund() external payable {
        emit Funded(msg.sender, msg.value);
    }

    // ── views ────────────────────────────────────────────────────────────

    /// @notice What can still be paid this hour (a new hour starts from the pool as it is then).
    function hourLeft() public view returns (uint256) {
        uint256 bal = address(this).balance;
        if (block.timestamp >= windowStart + HOUR) return (bal * hourBps) / 10_000;
        uint256 cap = (windowBase * hourBps) / 10_000;
        uint256 left = cap > windowPaid ? cap - windowPaid : 0;
        return left < bal ? left : bal;
    }

    /// @notice When the current hour's window ends (0: none open).
    function windowEnds() external view returns (uint256) {
        return block.timestamp >= windowStart + HOUR ? 0 : windowStart + HOUR;
    }

    function digest(address account, uint256 total, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, account, total, deadline)));
    }

    // ── claim ────────────────────────────────────────────────────────────

    /// @notice Take what the stations the signer vouched for add to what this wallet already took.
    /// @param total Every station's HYPE this wallet reached, all together (not just the new one).
    function claim(uint256 total, uint256 deadline, bytes calldata signature) external nonReentrant {
        if (paused) revert IsPaused();
        if (total == 0) revert Zero();
        if (block.timestamp > deadline) revert Expired();
        uint256 before = claimed[msg.sender];
        if (total <= before) revert NothingDue();
        if (ECDSA.recover(digest(msg.sender, total, deadline), signature) != signer) revert BadSignature();
        uint256 amount = total - before;
        if (amount > address(this).balance) revert PoolShort();
        if (block.timestamp >= windowStart + HOUR) {
            windowStart = block.timestamp;
            windowBase = address(this).balance;
            windowPaid = 0;
        }
        if (windowPaid + amount > (windowBase * hourBps) / 10_000) revert HourCap();
        windowPaid += amount;
        claimed[msg.sender] = total;
        claimedTotal += amount;
        if (before == 0) claims += 1;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        if (!ok) revert SendFailed();
        emit Claimed(msg.sender, amount);
    }

    // ── owner ────────────────────────────────────────────────────────────
    // There is no withdraw: HYPE in the pool goes only to traders.

    function setSigner(address s) external onlyOwner {
        if (s == address(0)) revert Zero();
        signer = s;
        emit SignerSet(s);
    }

    function setHourBps(uint256 bps) external onlyOwner {
        if (bps == 0 || bps > MAX_HOUR_BPS) revert BadBps();
        hourBps = bps;
        emit HourBpsSet(bps);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }
}
