// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {ElyBook} from "./ElyBook.sol";
import {ElySwap} from "./ElySwap.sol";

/// @title  Option accounts on Elysium
/// @notice Each wallet's account balance, in USDC, on chain: funded with USDC or with HYPE (swapped
///         in the HYPE/USDC pool on the way in), spent on calls in the book, paid back into the
///         balance when they close, and withdrawn as USDC or HYPE. The account owns its wallet's
///         options in the book and only that wallet may act on them. No owner and no admin: nothing
///         here can move a balance but its wallet (or settle a closed option back into it).
contract ElyAccount is ReentrancyGuard {
    using SafeERC20 for IERC20;

    ElyBook public immutable book;
    ElySwap public immutable swap;
    IERC20 public immutable usdc;
    /// Where the swap's HYPE comes from (the v4 PoolManager pays it out).
    address public immutable poolManager;

    /// Open options a wallet may hold at once (each is settled into the balance on its next action).
    uint256 public constant MAX_OPEN = 30;

    mapping(address => uint256) public balanceOf;
    mapping(uint256 => address) public ownerOf;
    mapping(address => uint256[]) internal _all;
    /// Options not yet settled into the balance.
    mapping(address => uint256[]) internal _open;

    error Zero();
    error Short(uint256 have, uint256 want);
    error NotOwner();
    error TooMany();
    error NotSwap();
    error SendFailed();

    event Funded(address indexed who, uint256 usdc, uint256 hypeIn);
    event Withdrawn(address indexed who, address to, uint256 usdc, uint256 hypeOut);
    event Opened(address indexed who, uint256 indexed id, uint256 spent);
    event Settled(address indexed who, uint256 indexed id, uint256 cash, uint256 tokens);

    constructor(ElyBook book_, ElySwap swap_) {
        book = book_;
        swap = swap_;
        usdc = book_.usdc();
        poolManager = address(swap_.poolManager());
        if (address(swap_.usdc()) != address(usdc)) revert Zero();
    }

    /// HYPE comes in only from a swap out (paid by the PoolManager).
    receive() external payable {
        if (msg.sender != poolManager && msg.sender != address(swap)) revert NotSwap();
    }

    // ── money in and out ─────────────────────────────────────────────────────

    function fund(uint256 amount) external nonReentrant {
        if (amount == 0) revert Zero();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        balanceOf[msg.sender] += amount;
        emit Funded(msg.sender, amount, 0);
    }

    /// Fund with HYPE: all of it is swapped to USDC, at least `minOut`.
    function fundHype(uint256 minOut, uint256 deadline) external payable nonReentrant returns (uint256 got) {
        if (msg.value == 0) revert Zero();
        got = swap.hypeToUsdc{value: msg.value}(minOut, deadline);
        balanceOf[msg.sender] += got;
        emit Funded(msg.sender, got, msg.value);
    }

    function withdraw(uint256 amount, address to) external nonReentrant {
        _settleAll(msg.sender);
        _take(msg.sender, amount);
        usdc.safeTransfer(to, amount);
        emit Withdrawn(msg.sender, to, amount, 0);
    }

    /// Withdraw as HYPE: `amount` USDC swapped, at least `minOut` HYPE to `to`.
    function withdrawHype(uint256 amount, uint256 minOut, uint256 deadline, address to) external nonReentrant returns (uint256 out) {
        _settleAll(msg.sender);
        _take(msg.sender, amount);
        usdc.forceApprove(address(swap), amount);
        out = swap.usdcToHype(amount, minOut, deadline);
        (bool ok,) = to.call{value: out}("");
        if (!ok) revert SendFailed();
        emit Withdrawn(msg.sender, to, amount, out);
    }

    // ── options ──────────────────────────────────────────────────────────────

    /// Open a call from the balance. The book takes at most `a.maxPay`, which the balance must hold.
    function open(ElyBook.OpenArgs calldata a) external nonReentrant returns (uint256 id) {
        _settleAll(msg.sender);
        if (_open[msg.sender].length >= MAX_OPEN) revert TooMany();
        uint256 bal = balanceOf[msg.sender];
        if (a.maxPay > bal) revert Short(bal, a.maxPay);
        uint256 before = usdc.balanceOf(address(this));
        usdc.forceApprove(address(book), a.maxPay);
        id = book.open(a);
        usdc.forceApprove(address(book), 0);
        uint256 spent = before - usdc.balanceOf(address(this));
        balanceOf[msg.sender] = bal - spent;
        ownerOf[id] = msg.sender;
        _all[msg.sender].push(id);
        _open[msg.sender].push(id);
        emit Opened(msg.sender, id, spent);
    }

    /// Close early (only the option's wallet). What it holds goes back into the balance at once.
    function close(uint256 id) external nonReentrant {
        if (ownerOf[id] != msg.sender) revert NotOwner();
        book.close(id);
        _settleAll(msg.sender);
    }

    /// A close that has long been due and cannot trade: what it holds, as it is.
    function closeInKind(uint256 id) external nonReentrant {
        if (ownerOf[id] != msg.sender) revert NotOwner();
        book.closeInKind(id);
        _settleAll(msg.sender);
    }

    /// Anyone may settle a wallet's closed options into its balance (the keeper does, after a close).
    function settle(address who) external nonReentrant {
        _settleAll(who);
    }

    // ── views ────────────────────────────────────────────────────────────────

    function optionsOf(address who) external view returns (uint256[] memory) {
        return _all[who];
    }

    function openOf(address who) external view returns (uint256[] memory) {
        return _open[who];
    }

    /// The balance plus what closed options not yet settled hold in USDC.
    function totalOf(address who) external view returns (uint256 total) {
        total = balanceOf[who];
        uint256[] storage ids = _open[who];
        for (uint256 i; i < ids.length; i++) {
            ElyBook.Option memory o = book.option(ids[i]);
            if (o.status == ElyBook.Status.Closed && !o.paid) total += o.cash;
        }
    }

    // ── internal ─────────────────────────────────────────────────────────────

    function _take(address who, uint256 amount) private {
        if (amount == 0) revert Zero();
        uint256 bal = balanceOf[who];
        if (amount > bal) revert Short(bal, amount);
        balanceOf[who] = bal - amount;
    }

    /// Every closed option of `who`: its USDC into the balance, any tokens to the wallet.
    function _settleAll(address who) private {
        uint256[] storage ids = _open[who];
        uint256 i;
        while (i < ids.length) {
            uint256 id = ids[i];
            ElyBook.Option memory o = book.option(id);
            if (o.status != ElyBook.Status.Closed) {
                i++;
                continue;
            }
            if (!o.paid) {
                IERC20 token = IERC20(book.feed().tokenOf(o.marketId));
                uint256 c0 = usdc.balanceOf(address(this));
                uint256 t0 = token.balanceOf(address(this));
                book.withdraw(id, address(this));
                uint256 cash = usdc.balanceOf(address(this)) - c0;
                uint256 tokens = token.balanceOf(address(this)) - t0;
                balanceOf[who] += cash;
                if (tokens > 0) token.safeTransfer(who, tokens);
                emit Settled(who, id, cash, tokens);
            }
            ids[i] = ids[ids.length - 1];
            ids.pop();
        }
    }
}
