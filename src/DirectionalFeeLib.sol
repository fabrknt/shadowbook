// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.26;

/// @notice The fee-by-direction rule on its own, in whatever units the caller uses, so a market
/// that is not a v4 pool can apply it. `DirectionalFee` (the v4 hook) calls it with bp and
/// hundredths of a bp; glassbook calls it with probabilities in wad.
///
/// A trade that moves the market's price toward the reference pays `slope * distance / slopeUnit`,
/// rounded up, at least `towardFloor` and at most `maxFee`. Any other trade, and every trade while
/// the reference is unusable (missing or stale), pays `baseFee`.
///
/// Inputs must satisfy baseFee <= towardFloor <= maxFee (a trade toward the reference never pays
/// less than one away), slopeUnit != 0, and maxFee * slopeUnit < 2**256; otherwise it reverts.
/// Under the last bound, a product `distance * slope` too large for 256 bits is certainly past
/// maxFee, so it returns maxFee instead of overflowing.
library DirectionalFeeLib {
    error BadFeeBounds();

    function fee(
        bool refUsable,
        bool toward,
        uint256 distance,
        uint256 baseFee,
        uint256 towardFloor,
        uint256 slope,
        uint256 slopeUnit,
        uint256 maxFee
    ) internal pure returns (uint256 f) {
        if (baseFee > towardFloor || towardFloor > maxFee || slopeUnit == 0 || maxFee > type(uint256).max / slopeUnit) {
            revert BadFeeBounds();
        }
        if (!refUsable || !toward) return baseFee;
        if (slope != 0 && distance > type(uint256).max / slope) return maxFee;
        uint256 p = distance * slope;
        f = p / slopeUnit;
        if (p % slopeUnit != 0) f += 1; // round up: the fee errs toward the house
        if (f < towardFloor) f = towardFloor;
        if (f > maxFee) f = maxFee;
    }
}
