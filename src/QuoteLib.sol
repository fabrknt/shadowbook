// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";

/// @notice Quote-fill math for a v4 hook that fills every swap at a pushed price instead of a
/// curve. Unit-agnostic: a price `px` is quote-token raw units per base-token raw unit, scaled by
/// `scale` (shadowbook uses 1e36; a NAV-priced hook might use 1e18). "Base" is the priced token;
/// the caller maps it to currency0 or currency1.
///
/// Every rounding favours the maker (the hook): bids round down, asks round up, outputs round
/// down, inputs round up. A zero price or scale reverts instead of filling for free.
library QuoteLib {
    uint256 internal constant BPS = 10_000;

    error BadSpread();
    error ZeroPrice();
    error AmountTooLarge();

    /// Bid = mid * (1 - bidBps / 1e4), rounded down. Reverts for bidBps >= 1e4 and when the bid
    /// rounds to zero.
    function bid(uint256 mid, uint256 bidBps) internal pure returns (uint256 px) {
        if (bidBps >= BPS) revert BadSpread();
        px = FullMath.mulDiv(mid, BPS - bidBps, BPS);
        if (px == 0) revert ZeroPrice();
    }

    /// Ask = mid * (1 + askBps / 1e4), rounded up. Reverts for a zero mid; FullMath reverts when
    /// the result does not fit 256 bits.
    function ask(uint256 mid, uint256 askBps) internal pure returns (uint256) {
        if (mid == 0) revert ZeroPrice();
        return FullMath.mulDivRoundingUp(mid, BPS + askBps, BPS);
    }

    /// The unspecified side of a swap at price `px` (> 0) with scale `scale` (> 0).
    /// takerSellsBase: the taker gives base and receives quote (fill at the bid); otherwise the
    /// taker gives quote and receives base (fill at the ask). exactInput: `amount` is what the
    /// taker gives; otherwise it is what the taker receives.
    function unspecified(bool takerSellsBase, bool exactInput, uint256 amount, uint256 px, uint256 scale)
        internal
        pure
        returns (uint256)
    {
        if (px == 0 || scale == 0) revert ZeroPrice();
        if (takerSellsBase) {
            // quote out (exact input) or base in (exact output)
            if (exactInput) return FullMath.mulDiv(amount, px, scale);
            return FullMath.mulDivRoundingUp(amount, scale, px);
        }
        // base out (exact input) or quote in (exact output)
        if (exactInput) return FullMath.mulDiv(amount, scale, px);
        return FullMath.mulDivRoundingUp(amount, px, scale);
    }

    /// The hook's BeforeSwapDelta when it fills the whole swap: it takes the specified amount
    /// and gives the unspecified one (exact input), or gives the specified and takes the
    /// unspecified (exact output). Signs are from the hook's perspective.
    /// Reverts if either amount exceeds int128.max, instead of silently truncating.
    function fullFillDelta(bool exactInput, uint256 specified, uint256 unspecified_)
        internal
        pure
        returns (BeforeSwapDelta)
    {
        uint256 maxAmount = uint256(uint128(type(int128).max));
        if (specified > maxAmount || unspecified_ > maxAmount) revert AmountTooLarge();
        int128 s = int128(int256(specified));
        int128 u = int128(int256(unspecified_));
        return exactInput ? toBeforeSwapDelta(s, -u) : toBeforeSwapDelta(-s, u);
    }
}
