// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IShapeHedge} from "../onchain/HedgeShapesV1.sol";
import {ShapeView} from "../onchain/ShapeMath.sol";

/// A shapes hedge module gone wrong, for tests: asks for ten times the shape, long or short.
contract RogueShapeHedge is IShapeHedge {
    int256 public sign = 1;

    function setSign(int256 s) external {
        sign = s;
    }

    function target(ShapeView calldata o, uint256, uint256) external view returns (int256) {
        return sign * int256(o.units) * 10;
    }

    function band() external pure returns (uint256) {
        return 0.05e18;
    }

    function floorBuffer() external pure returns (uint256) {
        return 0.03e18;
    }

    function shrinkTo(ShapeView calldata o, uint256, int256, uint256) external pure returns (uint256) {
        return o.units;
    }
}
