// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Market} from "./BookOps.sol";

interface IBookOwnerActions {
    function setModule(address module, uint8 kind, bool live, uint128 cap) external;
    function modules(address module) external view returns (uint8 kind, bool live, uint128 cap, uint128 running);
    function setMarket(uint256 marketId, Market calldata m) external;
    function market(uint256 id) external view returns (Market memory);
    function acceptOwnership() external;
}

/// @title  The on-chain core's owner
/// @notice Owns the book in place of the Safe. What can put traders' or the pool's money at risk
///         goes through the timelock and waits out its delay: a new pricing or hedge module (it
///         steers new options' accounts), raising a module's cap, a market the pool covers, and
///         anything else on the book (`execute`).
///
///         What only lowers risk, or risks only the money of traders who choose it, the guardian (the
///         Safe) does at once:
///           - turning a module off for new options (running ones keep it), or lowering its cap;
///           - listing a new market the pool does not cover: the book checks it against Hyperliquid
///             itself, and only those who open on it are exposed;
///           - taking a market off for new options, or back on if the pool does not cover it.
///         The book's own guardian pause (new options stop at once) stays with the Safe directly.
contract BookOwner {
    address public immutable timelock;
    address public immutable guardian;
    IBookOwnerActions public immutable book;

    event Executed(address indexed target, uint256 value, bytes data);
    event Instant(bytes4 indexed action, address indexed module, uint256 marketId, uint256 value);

    error NotTimelock();
    error NotGuardian();
    error CallFailed(bytes reason);
    /// @notice Only lower at once; raising waits for the timelock.
    error OnlyLower();
    error NoModule();
    /// @notice A market the pool covers only comes on through the timelock.
    error Coverable();
    /// @notice `listMarket` only adds new markets.
    error Listed();

    constructor(address timelock_, address guardian_, IBookOwnerActions book_) {
        timelock = timelock_;
        guardian = guardian_;
        book = book_;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian();
        _;
    }

    /// @notice Any owner call on the book, once the timelock's delay has passed.
    function execute(address target, uint256 value, bytes calldata data) external payable returns (bytes memory result) {
        if (msg.sender != timelock) revert NotTimelock();
        bool ok;
        (ok, result) = target.call{value: value}(data);
        if (!ok) revert CallFailed(result);
        emit Executed(target, value, data);
    }

    /// @notice Take up ownership of the book once it is offered. Anyone may call it.
    function accept() external {
        book.acceptOwnership();
    }

    // ── at once, for the guardian ───────────────────────────────────────────

    /// @notice No new options on this module; the ones running keep it.
    function disableModule(address module) external onlyGuardian {
        (uint8 kind,, uint128 cap,) = book.modules(module);
        if (kind == 0) revert NoModule();
        book.setModule(module, kind, false, cap);
        emit Instant(this.disableModule.selector, module, 0, 0);
    }

    /// @notice Lower the most budget a module may run at once. Raising it takes the timelock.
    function lowerModuleCap(address module, uint128 cap) external onlyGuardian {
        (uint8 kind, bool live, uint128 old,) = book.modules(module);
        if (kind == 0) revert NoModule();
        if (cap > old) revert OnlyLower();
        book.setModule(module, kind, live, cap);
        emit Instant(this.lowerModuleCap.selector, module, 0, cap);
    }

    /// @notice List a new market the pool does not cover (the book checks it against Hyperliquid).
    function listMarket(uint256 marketId, Market calldata m) external onlyGuardian {
        if (m.coverable) revert Coverable();
        try book.market(marketId) returns (Market memory) {
            revert Listed();
        } catch {}
        book.setMarket(marketId, m);
        emit Instant(this.listMarket.selector, address(0), marketId, 1);
    }

    /// @notice Take a market off for new options, or back on if the pool does not cover it.
    function setMarketLive(uint256 marketId, bool live) external onlyGuardian {
        Market memory m = book.market(marketId);
        if (live && m.coverable) revert Coverable();
        m.live = live;
        book.setMarket(marketId, m);
        emit Instant(this.setMarketLive.selector, address(0), marketId, live ? 1 : 0);
    }
}
