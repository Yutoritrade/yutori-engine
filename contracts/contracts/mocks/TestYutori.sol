// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @notice Testnet stand-in for $YUTORI: same interface the protocol needs
///         (ERC20 + burn), with a capped public faucet. The real token is
///         launched separately and only its address changes.
contract TestYutori is ERC20, ERC20Burnable {
    uint256 public constant FAUCET_MAX = 100_000 ether;

    constructor() ERC20("Test yutori", "tYUTORI") {}

    function faucet(uint256 amount) external {
        require(amount <= FAUCET_MAX, "faucet: too much");
        _mint(msg.sender, amount);
    }
}
