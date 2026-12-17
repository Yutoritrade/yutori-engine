// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {YutoriBook} from "../onchain/YutoriBook.sol";

/// Tests only: a trader that is a contract, so several book calls land in one transaction (one
/// block), before Hyperliquid has run any action queued in it. The audit's attacks, kept as tests.
contract SameBlockTrader {
    YutoriBook public immutable book;

    constructor(YutoriBook book_) {
        book = book_;
    }

    function newAccount() external returns (address) {
        return book.newAccount();
    }

    /// Open a builder-dex option (its collateral move queued), void it, open another and start it.
    function voidThenOpen(YutoriBook.OpenArgs calldata first, YutoriBook.OpenArgs calldata second) external {
        uint256 a = book.open(first);
        book.close(a);
        uint256 b = book.open(second);
        book.rebalance(b);
    }

    /// Open and start in the same block.
    function openAndStart(YutoriBook.OpenArgs calldata args) external returns (uint256 id) {
        id = book.open(args);
        book.rebalance(id);
    }

    function open(YutoriBook.OpenArgs calldata args) external returns (uint256) {
        return book.open(args);
    }
}
