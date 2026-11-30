// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @title  yutori timelock
/// @notice OpenZeppelin's TimelockController, as deployed for yutori: the Safe proposes (and may
///         cancel), anyone executes once the delay has passed, and there is no admin, so the delay
///         itself can only change through the timelock. The delay is longer than the vault's
///         7-day exit, so stakers always see an owner action coming and can leave before it lands.
contract YutoriTimelock is TimelockController {
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors, address admin)
        TimelockController(minDelay, proposers, executors, admin)
    {}
}
