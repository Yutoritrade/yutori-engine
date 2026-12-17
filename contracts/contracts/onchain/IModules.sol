// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// What a module sees of an option. Sizes and prices are WADs, money is USD·1e6.
struct OptionView {
    bool isCall;
    uint256 strike;
    uint256 units; // option size in coin units
    uint256 vol; // annualized, what it was priced at
    uint64 openedAt;
    uint64 expiry;
    uint256 budget;
    uint8 shrinks;
}

/// Prices a new option. A pricing module only proposes: the book checks the quote is a real option
/// at the quoted vol, within bounds, and sized to the budget.
interface IPricing {
    function quote(uint32 marketId, bool isCall, uint256 moneyness, uint64 expiry, uint256 budget, uint256 px)
        external
        view
        returns (uint256 strike, uint256 units, uint256 vol);
}

/// Runs an option: what to hold, when to trade, when to shrink. A hedge module only proposes: the
/// book clamps every target to the option's own size and keeps the floor whatever it says.
interface IHedge {
    /// Signed size to hold at `px` (WAD; positive long).
    function target(OptionView calldata o, uint256 px, uint256 now_) external view returns (int256);

    /// Trade only when the gap to target is more than this share of the option's size (WAD).
    function band() external view returns (uint256);

    /// Close this share of the budget before the floor, to leave room for slippage (WAD).
    function floorBuffer() external view returns (uint256);

    /// A smaller size to shrink to near the floor, or the current size to leave it.
    function shrinkTo(OptionView calldata o, uint256 px, int256 equity, uint256 now_) external view returns (uint256);
}
