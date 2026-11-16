// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {DirectionalFeeLib} from "../src/DirectionalFeeLib.sol";

contract FeeHarness {
    function fee(bool u, bool t, uint256 d, uint256 b, uint256 fl, uint256 s, uint256 su, uint256 m)
        external
        pure
        returns (uint256)
    {
        return DirectionalFeeLib.fee(u, t, d, b, fl, s, su, m);
    }
}

contract DirectionalFeeLibTest is Test {
    FeeHarness h = new FeeHarness();

    function test_awayOrUnusableIsBase() public view {
        assertEq(h.fee(true, false, 1e18, 7, 30, 1, 1, 300), 7);
        assertEq(h.fee(false, true, 1e18, 7, 30, 1, 1, 300), 7);
    }

    function test_towardFloorSlopeCap() public view {
        assertEq(h.fee(true, true, 10, 0, 30, 1, 1, 300), 30); // floor
        assertEq(h.fee(true, true, 100, 0, 30, 1, 1, 300), 100); // slope
        assertEq(h.fee(true, true, 1000, 0, 30, 1, 1, 300), 300); // cap
    }

    /// Probabilities in wad, slope in wad (1e18 = 1x the distance).
    function test_wadUnits() public view {
        assertEq(h.fee(true, true, 0.01e18, 0, 0.003e18, 1e18, 1e18, 0.03e18), 0.01e18);
        assertEq(h.fee(true, true, 0.01e18, 0, 0.003e18, 2e18, 1e18, 0.03e18), 0.02e18);
    }

    function test_roundsUp() public view {
        // 0.0100000000000000001 * 0.5 = 0.00500000000000000005 -> 0.005000000000000001
        assertEq(h.fee(true, true, 0.01e18 + 1, 0, 0, 0.5e18, 1e18, 1e18), 0.005e18 + 1);
        assertEq(h.fee(true, true, 3, 0, 0, 1, 2, 10), 2); // 1.5 -> 2
    }

    function test_productOverflowCapsInsteadOfReverting() public view {
        assertEq(h.fee(true, true, type(uint256).max, 2, 2, 1e18, 1e18, 10), 10);
        assertEq(h.fee(true, true, type(uint256).max, 0, 0, 2, 1, 10), 10);
    }

    function test_rejectsBadBounds() public {
        vm.expectRevert(DirectionalFeeLib.BadFeeBounds.selector);
        h.fee(true, true, 1, 0, 0, 1, 0, 10); // slopeUnit 0
        vm.expectRevert(DirectionalFeeLib.BadFeeBounds.selector);
        h.fee(true, true, 1, 0, 11, 1, 1, 10); // floor > max
        vm.expectRevert(DirectionalFeeLib.BadFeeBounds.selector);
        h.fee(false, false, 1, 5, 4, 1, 1, 10); // base > floor, even when the base fee applies
        vm.expectRevert(DirectionalFeeLib.BadFeeBounds.selector);
        h.fee(true, true, 1, 0, 0, 1, type(uint256).max, 2); // maxFee * slopeUnit overflows
    }

    /// Any distance and slope, with valid bounds: never reverts, and stays in [floor, max] toward.
    function testFuzz_bounds(
        bool usable,
        bool toward,
        uint256 d,
        uint256 base,
        uint256 floor_,
        uint256 slope,
        uint256 unit,
        uint256 max_
    ) public view {
        unit = bound(unit, 1, 1e36);
        max_ = bound(max_, 0, type(uint256).max / unit);
        floor_ = bound(floor_, 0, max_);
        base = bound(base, 0, floor_);
        uint256 f = h.fee(usable, toward, d, base, floor_, slope, unit, max_);
        if (usable && toward) {
            assertGe(f, floor_);
            assertLe(f, max_);
        } else {
            assertEq(f, base);
        }
    }

    /// Where nothing overflows and no clamp binds, the fee is the exact ceiling of d * slope / unit.
    function testFuzz_exactCeil(uint128 d, uint64 slope, uint64 unit) public view {
        unit = uint64(bound(unit, 1, type(uint64).max));
        uint256 want = (uint256(d) * slope + unit - 1) / unit;
        assertEq(h.fee(true, true, d, 0, 0, slope, unit, type(uint256).max / unit), want);
    }
}
