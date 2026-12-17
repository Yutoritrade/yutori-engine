// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

/// @title  One trader's account on Hyperliquid, for one option at a time
/// @notice A minimal clone with its own HyperCore account, so no two options ever share a position.
///         Only the book can make it act; the book in turn only trades the option's own coin, within
///         its size, and sends money out only on the account owner's word.
contract OptionAccount {
    address public book;

    error NotBook();
    error Initialized();

    /// The implementation itself can never be set up: only its clones are.
    constructor() {
        book = address(0xdead);
    }

    function init(address book_) external {
        if (book != address(0)) revert Initialized();
        book = book_;
    }

    function act(bytes calldata data) external {
        if (msg.sender != book) revert NotBook();
        ICoreWriter(0x3333333333333333333333333333333333333333).sendRawAction(data);
    }
}
