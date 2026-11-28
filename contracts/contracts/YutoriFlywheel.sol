// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {YutoriVault} from "./YutoriVault.sol";

interface IBurnableToken {
    function burn(uint256 amount) external;
}

/// @title yutori flywheel
/// @notice Where protocol fees come back to the token. The treasury takes the
///         builder fees the engine's orders pay on Hyperliquid, buys $YUTORI
///         with them, and sends the tokens through here: one part is burned,
///         the rest deepens the Hard Floor pool. A deeper pool covers bigger
///         gaps, which lets the engine offer more, which brings more orders and
///         more fees. Anyone may call `distribute`; every round is an event
///         with the USDC it cost, so the loop can be checked on chain.
contract YutoriFlywheel is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    YutoriVault public immutable vault;

    /// @notice Share of each round that is burned; the rest goes to the pool.
    uint256 public burnBps = 5000;

    uint256 public rounds;
    uint256 public totalBought;
    uint256 public totalBurned;
    uint256 public totalToPool;
    uint256 public totalUsdcSpent; // 6 decimals, as reported by the caller

    event Round(
        uint256 indexed round,
        address indexed from,
        uint256 bought,
        uint256 burned,
        uint256 toPool,
        uint256 usdcSpent,
        bytes32 ref
    );
    event BurnBpsSet(uint256 bps);

    error Zero();
    error TooMuch();

    constructor(IERC20 token_, YutoriVault vault_, address owner_) Ownable(owner_) {
        token = token_;
        vault = vault_;
    }

    /// @param amount Tokens bought back, pulled from the caller.
    /// @param usdcSpent What the buyback cost, in USDC (6 decimals), for the record.
    /// @param ref Free reference: the swap tx hash or the fee period.
    function distribute(uint256 amount, uint256 usdcSpent, bytes32 ref) external nonReentrant {
        if (amount == 0) revert Zero();
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 burned = (amount * burnBps) / 10_000;
        uint256 toPool = amount - burned;
        if (burned > 0) IBurnableToken(address(token)).burn(burned);
        if (toPool > 0) {
            token.forceApprove(address(vault), toPool);
            vault.addPremium(toPool);
        }
        rounds += 1;
        totalBought += amount;
        totalBurned += burned;
        totalToPool += toPool;
        totalUsdcSpent += usdcSpent;
        emit Round(rounds, msg.sender, amount, burned, toPool, usdcSpent, ref);
    }

    function setBurnBps(uint256 bps) external onlyOwner {
        if (bps > 10_000) revert TooMuch();
        burnBps = bps;
        emit BurnBpsSet(bps);
    }
}
