// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary, toBeforeSwapDelta} from "v4-core/src/types/BeforeSwapDelta.sol";
import {QuoteLib} from "../src/QuoteLib.sol";

contract QuoteLibHarness {
    function bid(uint256 mid, uint256 bps) external pure returns (uint256) {
        return QuoteLib.bid(mid, bps);
    }

    function ask(uint256 mid, uint256 bps) external pure returns (uint256) {
        return QuoteLib.ask(mid, bps);
    }

    function unspecified(bool sellBase, bool exactIn, uint256 amount, uint256 px, uint256 scale)
        external
        pure
        returns (uint256)
    {
        return QuoteLib.unspecified(sellBase, exactIn, amount, px, scale);
    }

    function delta(bool exactInput, uint256 s, uint256 u) external pure returns (BeforeSwapDelta) {
        return QuoteLib.fullFillDelta(exactInput, s, u);
    }
}

/// Differential tests against shadowbook's in-hook formula before the extraction (copied here
/// as the reference), over shadowbook's whole input domain (uint128 mid, uint16 spreads, all
/// four swap modes, both price scales), plus the deliberate changes: zero prices and amounts
/// above int128.max now revert instead of filling for free or truncating.
contract QuoteLibTest is Test {
    uint256 constant BPS = 10_000;
    uint256 constant MAX = uint256(uint128(type(int128).max));
    QuoteLibHarness h;

    function setUp() public {
        h = new QuoteLibHarness();
    }

    function _refPx(bool zeroForOne, uint256 mid, uint16 bidBps, uint16 askBps) internal pure returns (uint256) {
        return zeroForOne ? mid * (BPS - bidBps) / BPS : FullMath.mulDivRoundingUp(mid, BPS + askBps, BPS);
    }

    function _ref(bool zeroForOne, bool exactInput, uint256 amount, uint256 px, uint256 scale)
        internal
        pure
        returns (uint256)
    {
        if (zeroForOne) {
            return exactInput ? FullMath.mulDiv(amount, px, scale) : FullMath.mulDivRoundingUp(amount, scale, px);
        }
        return exactInput ? FullMath.mulDiv(amount, scale, px) : FullMath.mulDivRoundingUp(amount, px, scale);
    }

    /// Prices: identical to the original for every uint128 mid and uint16 spread below CLOSED
    /// whenever the original price is positive; where the original bid rounds to zero, the
    /// library reverts ZeroPrice.
    function testFuzz_priceMatchesOriginal(bool zeroForOne, uint128 mid, uint16 bidBps, uint16 askBps) public {
        bidBps = uint16(bound(bidBps, 0, BPS - 1));
        askBps = uint16(bound(askBps, 0, type(uint16).max - 1));
        mid = uint128(bound(mid, 1, type(uint128).max));
        uint256 ref = _refPx(zeroForOne, mid, bidBps, askBps);
        if (ref == 0) {
            vm.expectRevert(QuoteLib.ZeroPrice.selector);
            h.bid(mid, bidBps);
            return;
        }
        assertEq(zeroForOne ? h.bid(mid, bidBps) : h.ask(mid, askBps), ref);
    }

    /// Fills: identical to the original in all four modes, both scales, any uint128 amount, for
    /// every positive price; overflowing products revert in both.
    function testFuzz_fillMatchesOriginal(
        bool zeroForOne,
        bool exactInput,
        uint128 amount,
        uint128 mid,
        uint16 bidBps,
        uint16 askBps,
        bool navScale
    ) public {
        bidBps = uint16(bound(bidBps, 0, BPS - 1));
        askBps = uint16(bound(askBps, 0, type(uint16).max - 1));
        mid = uint128(bound(mid, 1, type(uint128).max));
        uint256 scale = navScale ? 1e18 : 1e36;
        uint256 px = _refPx(zeroForOne, mid, bidBps, askBps);
        vm.assume(px > 0);
        try this.refExternal(zeroForOne, exactInput, amount, px, scale) returns (uint256 ref) {
            assertEq(h.unspecified(zeroForOne, exactInput, amount, px, scale), ref);
        } catch {
            vm.expectRevert();
            h.unspecified(zeroForOne, exactInput, amount, px, scale);
        }
    }

    function refExternal(bool zeroForOne, bool exactInput, uint256 amount, uint256 px, uint256 scale)
        external
        pure
        returns (uint256)
    {
        return _ref(zeroForOne, exactInput, amount, px, scale);
    }

    /// Packed deltas: identical to the original casts for every in-range pair.
    function testFuzz_deltaMatchesOriginal(bool exactInput, uint128 s, uint128 u) public view {
        s = uint128(bound(s, 0, MAX));
        u = uint128(bound(u, 0, MAX));
        BeforeSwapDelta ref = exactInput
            ? toBeforeSwapDelta(int128(int256(uint256(s))), -int128(int256(uint256(u))))
            : toBeforeSwapDelta(-int128(int256(uint256(s))), int128(int256(uint256(u))));
        assertEq(BeforeSwapDelta.unwrap(h.delta(exactInput, s, u)), BeforeSwapDelta.unwrap(ref));
    }

    function test_deltaBoundary() public {
        for (uint256 i; i < 2; i++) {
            bool exactInput = i == 0;
            h.delta(exactInput, MAX, MAX); // exactly int128.max: fine
            vm.expectRevert(QuoteLib.AmountTooLarge.selector);
            h.delta(exactInput, MAX + 1, 1);
            vm.expectRevert(QuoteLib.AmountTooLarge.selector);
            h.delta(exactInput, 1, MAX + 1);
        }
    }

    function test_zeroPriceAndScaleRevert() public {
        vm.expectRevert(QuoteLib.ZeroPrice.selector);
        h.bid(1, 1); // 1 * 9999 / 10000 rounds to 0
        vm.expectRevert(QuoteLib.ZeroPrice.selector);
        h.ask(0, 10);
        for (uint256 i; i < 4; i++) {
            bool sellBase = i < 2;
            bool exactIn = i % 2 == 0;
            vm.expectRevert(QuoteLib.ZeroPrice.selector);
            h.unspecified(sellBase, exactIn, 1e18, 0, 1e18);
            vm.expectRevert(QuoteLib.ZeroPrice.selector);
            h.unspecified(sellBase, exactIn, 1e18, 1e6, 0);
        }
    }

    function test_bidRejectsFullSpread() public {
        vm.expectRevert(QuoteLib.BadSpread.selector);
        h.bid(1e6, BPS);
    }

    function test_bidNoIntermediateOverflow() public view {
        assertEq(h.bid(type(uint256).max, 0), type(uint256).max);
    }

    /// Worked NAV example: 1.00 USDC (6 dp) per RWA (18 dp) at scale 1e18 is px = 1e6.
    function test_navExampleAndRemainders() public view {
        uint256 bidPx = h.bid(1e6, 10);
        uint256 askPx = h.ask(1e6, 10);
        assertEq(bidPx, 999_000);
        assertEq(askPx, 1_001_000);
        // exact input
        assertEq(h.unspecified(true, true, 1e18, bidPx, 1e18), 999_000); // sell 1 RWA -> 0.999 USDC
        assertEq(h.unspecified(false, true, 1e6, askPx, 1e18), uint256(1e24) / 1_001_000); // buy with 1 USDC
        // exact output, with remainders rounding up against the taker
        assertEq(h.unspecified(true, false, 1, bidPx, 1e18), 1_001_001_001_002); // ceil(1e18 / 999000)
        assertEq(h.unspecified(false, false, 1, askPx, 1e18), 1); // ceil(1 * 1001000 / 1e18)
        assertEq(h.ask(3, 1), 4); // ceil(3.0003)
    }
}
