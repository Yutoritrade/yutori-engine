// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IRewards {
    function claim(uint256 total, uint256 deadline, bytes calldata signature) external;
}

/// @dev Test only: claims, and on receiving the HYPE tries to claim again (reentry).
///      `mode` 0: re-enter claim; 1: refuse the HYPE.
contract RewardsAttacker {
    IRewards public immutable pool;
    uint256 public amount;
    uint256 public deadline;
    bytes public signature;
    uint8 public mode;
    bool public reentryFailed;

    constructor(IRewards pool_) {
        pool = pool_;
    }

    function attack(uint256 amount_, uint256 deadline_, bytes calldata signature_, uint8 mode_) external {
        amount = amount_;
        deadline = deadline_;
        signature = signature_;
        mode = mode_;
        pool.claim(amount_, deadline_, signature_);
    }

    receive() external payable {
        if (mode == 1) revert("no");
        try pool.claim(amount, deadline, signature) {
            // a second payout would land here
        } catch {
            reentryFailed = true;
        }
    }
}
