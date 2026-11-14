// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {DirectionalFee} from "../src/DirectionalFee.sol";

contract DirectionalFeeTest is Deployers {
    using StateLibrary for IPoolManager;

    DirectionalFee hook;
    address keeper = makeAddr("keeper");

    uint24 constant BASE = 3_000; // 30 bp
    uint24 constant FLOOR = 3_000; // 30 bp
    uint24 constant SLOPE = 100; // 1x the distance
    uint24 constant MAXF = 30_000; // 300 bp
    uint32 constant MAX_AGE = 60;

    uint160 constant FLAGS = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
    bytes32 constant SWAP_EVENT = keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");

    uint32 seq;

    function setUp() public {
        vm.warp(1_000_000);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        hook = _deployHook(address(uint160(FLAGS) ^ (0x4444 << 144)));
        (key,) = initPoolAndAddLiquidity(
            currency0, currency1, IHooks(address(hook)), LPFeeLibrary.DYNAMIC_FEE_FLAG, SQRT_PRICE_1_1
        );
    }

    /// The PoolManager (v4-core v4.0.0) wraps a hook's revert: WrappedError(hook, callback, reason, HookCallFailed).
    function _expectInitRevert(DirectionalFee h, bytes memory reason) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(h),
                IHooks.beforeInitialize.selector,
                reason,
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
    }

    function _deployHook(address at) internal returns (DirectionalFee h) {
        deployCodeTo(
            "DirectionalFee.sol:DirectionalFee",
            abi.encode(manager, address(this), keeper, BASE, FLOOR, SLOPE, MAXF, MAX_AGE),
            at
        );
        h = DirectionalFee(at);
    }

    /// The hook with its internals exposed, at an address carrying the same flags.
    function _harness() internal returns (Harness h) {
        address at = address(uint160(FLAGS) ^ (0x7777 << 144));
        deployCodeTo("DirectionalFee.t.sol:Harness", abi.encode(manager, keeper), at);
        h = Harness(at);
    }

    function _ref(uint160 sqrtPriceX96) internal {
        vm.prank(keeper);
        hook.setRef(sqrtPriceX96, uint64(block.timestamp), ++seq);
    }

    /// sqrt price for a price `bps` away from 1:1 (price = 1 + bps / 1e4).
    function _sqrtAt(int256 bps) internal pure returns (uint160) {
        uint256 p = uint256(int256(1e18) + bps * 1e14); // price in 1e18
        return uint160(_sqrt(p * 2 ** 192 / 1e18));
    }

    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) return 0;
        y = x;
        uint256 z = (x + 1) / 2;
        while (z < y) (y, z) = (z, (x / z + z) / 2);
    }

    /// Swaps a small amount in and returns the swap fee the PoolManager logged for it (LP fee
    /// plus any protocol fee).
    function _swapFee(bool zeroForOne) internal returns (uint24) {
        return _swapFee(zeroForOne, -1e12, ZERO_BYTES);
    }

    function _swapFee(bool zeroForOne, int256 amount, bytes memory hookData) internal returns (uint24) {
        vm.recordLogs();
        swap(key, zeroForOne, amount, hookData);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == SWAP_EVENT) {
                (,,,,, uint24 fee) = abi.decode(logs[i].data, (int128, int128, uint160, uint128, int24, uint24));
                return fee;
            }
        }
        revert("no Swap event");
    }

    // ------------------------------------------------------------ fees

    function test_noRef_baseBothWays() public {
        (uint24 a, uint24 b) = hook.getFee(key);
        assertEq(a, BASE);
        assertEq(b, BASE);
        assertEq(_swapFee(true), BASE);
        assertEq(_swapFee(false), BASE);
    }

    function test_refBelow_sellingToken0IsToward() public {
        _ref(_sqrtAt(-100)); // reference 1% below the pool
        (uint24 down, uint24 up) = hook.getFee(key);
        assertEq(up, BASE, "away");
        assertApproxEqAbs(down, 10_100, 100, "toward: 1x of 101 bp (1 / 0.99 - 1)");
        assertEq(_swapFee(true), down);
        assertEq(_swapFee(false), BASE);
    }

    function test_refAbove_buyingToken0IsToward() public {
        _ref(_sqrtAt(100)); // reference 1% above the pool
        (uint24 down, uint24 up) = hook.getFee(key);
        assertEq(down, BASE, "away");
        assertApproxEqAbs(up, 9_900, 100, "toward: 1x of 99 bp (1 - 1 / 1.01)");
        assertEq(_swapFee(false), up);
    }

    function test_nearRef_towardPaysFloor() public {
        _ref(_sqrtAt(-5)); // 5 bp away: 1x would be 5 bp, the floor is 30
        (uint24 down,) = hook.getFee(key);
        assertEq(down, FLOOR);
    }

    function test_farRef_cappedAtMaxFee() public {
        _ref(_sqrtAt(-5_000)); // 50% below
        (uint24 down,) = hook.getFee(key);
        assertEq(down, MAXF);
        _ref(uint160(TickMath.MIN_SQRT_PRICE)); // as far as a price goes
        (down,) = hook.getFee(key);
        assertEq(down, MAXF);
        _ref(uint160(TickMath.MAX_SQRT_PRICE - 1));
        (, uint24 up) = hook.getFee(key);
        assertEq(up, MAXF);
    }

    function test_atRef_baseBothWays() public {
        (uint160 sp,,,) = manager.getSlot0(key.toId());
        _ref(sp);
        (uint24 a, uint24 b) = hook.getFee(key);
        assertEq(a, BASE);
        assertEq(b, BASE);
    }

    function test_staleRef_fallsBackToBase() public {
        _ref(_sqrtAt(-100));
        vm.warp(block.timestamp + MAX_AGE + 1);
        (uint24 a, uint24 b) = hook.getFee(key);
        assertEq(a, BASE);
        assertEq(b, BASE);
        assertEq(_swapFee(true), BASE);
    }

    function test_distanceAboveAndBelow() public {
        // 2d + d^2 above, 2d - d^2 below: a 1% sqrt gap is 201 bp up and 199 bp down in price
        uint160 r = SQRT_PRICE_1_1;
        uint160 up = uint160(uint256(r) * 101 / 100);
        uint160 down = uint160(uint256(r) * 99 / 100);
        hook.setFees(0, 0, 1, MAXF, MAX_AGE); // slope 1: the fee in hundredths of a bp equals the distance in bp
        _ref(down); // pool is 1% above the reference in sqrt terms
        (uint24 f,) = hook.getFee(key);
        assertApproxEqAbs(f, 203, 1); // pool vs ref: (1/0.99)^2 - 1 = 2.03%
        _ref(up);
        (, f) = hook.getFee(key);
        assertApproxEqAbs(f, 197, 1); // 1 - (1/1.01)^2 = 1.97%
    }

    function testFuzz_feeWithinBounds(uint160 refSqrt, bool zeroForOne, int256 amount, bytes calldata hookData) public {
        refSqrt = uint160(bound(refSqrt, TickMath.MIN_SQRT_PRICE, TickMath.MAX_SQRT_PRICE - 1));
        amount = bound(amount, -1e15, 1e15); // exact in (< 0) or exact out (> 0)
        if (amount == 0) amount = -1;
        _ref(refSqrt);
        (uint24 down, uint24 up) = hook.getFee(key);
        assertGe(down, BASE);
        assertLe(down, MAXF);
        assertGe(up, BASE);
        assertLe(up, MAXF);
        // at most one side is above base: a swap toward the reference never pays less than away
        assertTrue(down == BASE || up == BASE);
        assertEq(_swapFee(zeroForOne, amount, hookData), zeroForOne ? down : up);
    }

    /// Fee bounds hold for any pool price, reference and parameters, and the fee is what the
    /// formula says: away (or at the reference) pays base, toward pays max(floor, slope x
    /// distance) up to maxFee, with distance = |P / R - 1| from the sqrt prices.
    function testFuzz_feeFormula(
        uint160 poolSqrt,
        uint160 refSqrt,
        uint24 base,
        uint24 floor_,
        uint24 slope_,
        uint24 maxF
    ) public {
        Harness h = _harness();
        poolSqrt = uint160(bound(poolSqrt, TickMath.MIN_SQRT_PRICE, TickMath.MAX_SQRT_PRICE - 1));
        refSqrt = uint160(bound(refSqrt, TickMath.MIN_SQRT_PRICE, TickMath.MAX_SQRT_PRICE - 1));
        maxF = uint24(bound(maxF, 0, h.MAX_FEE()));
        floor_ = uint24(bound(floor_, 0, maxF));
        base = uint24(bound(base, 0, floor_));
        h.setFees(base, floor_, slope_, maxF, MAX_AGE);
        vm.prank(keeper);
        h.setRef(refSqrt, uint64(block.timestamp), 1);
        uint256 dist = h.distBps(poolSqrt, refSqrt);
        assertLe(dist, h.MAX_FEE());
        for (uint256 i; i < 2; i++) {
            bool zeroForOne = i == 0;
            uint24 f = h.fee(poolSqrt, zeroForOne);
            bool toward = zeroForOne ? poolSqrt > refSqrt : poolSqrt < refSqrt;
            if (!toward) {
                assertEq(f, base);
            } else {
                uint256 want = dist * slope_;
                if (want < floor_) want = floor_;
                if (want > maxF) want = maxF;
                assertEq(f, want);
            }
        }
    }

    /// The distance agrees with |P / R - 1| computed from the squared prices, to within the 1 bp
    /// it is rounded up to.
    function testFuzz_distance(uint160 poolSqrt, uint160 refSqrt) public {
        Harness h = _harness();
        poolSqrt = uint160(bound(poolSqrt, 2 ** 64, 2 ** 128 - 1)); // squares fit in uint256 below 2**128
        refSqrt = uint160(bound(refSqrt, 2 ** 64, 2 ** 128 - 1));
        uint256 p = uint256(poolSqrt) * poolSqrt;
        uint256 r = uint256(refSqrt) * refSqrt;
        uint256 exact = FullMath.mulDiv(p > r ? p - r : r - p, 1e4, r); // floor, in bp
        uint256 got = h.distBps(poolSqrt, refSqrt);
        if (exact >= h.MAX_FEE()) {
            assertEq(got, h.MAX_FEE());
        } else {
            assertGe(got, exact);
            assertLe(got, exact + 2);
        }
    }

    // ------------------------------------------------------------ crossing, exact out, protocol fee

    /// One fee for the whole swap: a swap that crosses the reference pays the toward fee on all of it.
    function test_crossingSwap_paysTowardOnAll() public {
        _ref(_sqrtAt(-10)); // reference 10 bp below the pool
        (uint24 down,) = hook.getFee(key);
        assertEq(_swapFee(true, -1e18, ZERO_BYTES), down); // 1e18 in moves the price far past the reference
        (uint160 sp,,,) = manager.getSlot0(key.toId());
        assertLt(sp, _sqrtAt(-10), "crossed");
    }

    function test_exactOutput_sameFee() public {
        _ref(_sqrtAt(-100));
        (uint24 down, uint24 up) = hook.getFee(key);
        assertEq(_swapFee(true, 1e12, ZERO_BYTES), down);
        assertEq(_swapFee(false, 1e12, ZERO_BYTES), up);
    }

    /// getFee is the LP fee; with a protocol fee on, the swap pays both, combined as in Pool.swap.
    function test_protocolFee_combined() public {
        uint24 protocolFee = (uint24(100) << 12) | 100; // 1 bp each way, in pips
        vm.prank(feeController);
        manager.setProtocolFee(key, protocolFee);
        _ref(_sqrtAt(-100));
        (uint24 down,) = hook.getFee(key);
        uint256 want = 100 + uint256(down) - 100 * uint256(down) / 1e6;
        assertEq(_swapFee(true), want);
    }

    // ------------------------------------------------------------ reference updates

    function test_setRef_onlyKeeper() public {
        vm.expectRevert(DirectionalFee.NotKeeper.selector);
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp), 1);
    }

    function test_setRef_rejectsOldFutureOutOfOrderAndBadPrice() public {
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(DirectionalFee.FutureRef.selector, uint64(block.timestamp + 1)));
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp + 1), 1);
        vm.expectRevert(abi.encodeWithSelector(DirectionalFee.StaleRef.selector, uint256(MAX_AGE + 1)));
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp - MAX_AGE - 1), 1);
        vm.expectRevert(DirectionalFee.BadPrice.selector);
        hook.setRef(0, uint64(block.timestamp), 1);
        vm.expectRevert(DirectionalFee.BadPrice.selector);
        hook.setRef(TickMath.MAX_SQRT_PRICE, uint64(block.timestamp), 1);
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp), 5);
        vm.expectRevert(abi.encodeWithSelector(DirectionalFee.OutOfOrder.selector, uint32(5), uint32(5)));
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp), 5);
        vm.expectRevert(abi.encodeWithSelector(DirectionalFee.OutOfOrder.selector, uint32(6), uint32(5)));
        hook.setRef(SQRT_PRICE_1_1, uint64(block.timestamp - 1), 6); // older observation, newer seq
        vm.stopPrank();
    }

    // ------------------------------------------------------------ owner

    function test_setFees_ordersAndCeiling() public {
        vm.expectRevert(DirectionalFee.BadFees.selector);
        hook.setFees(4_000, 3_000, SLOPE, MAXF, MAX_AGE); // base above floor
        vm.expectRevert(DirectionalFee.BadFees.selector);
        hook.setFees(BASE, 40_000, SLOPE, MAXF, MAX_AGE); // floor above max
        vm.expectRevert(DirectionalFee.BadFees.selector);
        hook.setFees(BASE, FLOOR, SLOPE, 50_001, MAX_AGE); // above MAX_FEE
        vm.prank(keeper);
        vm.expectRevert(DirectionalFee.NotOwner.selector);
        hook.setFees(BASE, FLOOR, SLOPE, MAXF, MAX_AGE);
        hook.setFees(500, 1_000, 200, 50_000, 30);
        assertEq(hook.baseFee(), 500);
        assertEq(hook.maxAge(), 30);
    }

    function test_setKeeperAndOwner_onlyOwner() public {
        vm.prank(keeper);
        vm.expectRevert(DirectionalFee.NotOwner.selector);
        hook.setKeeper(keeper);
        vm.expectRevert(DirectionalFee.BadAddress.selector);
        hook.setKeeper(address(0));
        hook.setOwner(keeper);
        vm.expectRevert(DirectionalFee.NotOwner.selector);
        hook.setKeeper(address(this));
    }

    // ------------------------------------------------------------ pool binding

    function test_init_onePoolOnly() public {
        _expectInitRevert(hook, abi.encodeWithSelector(DirectionalFee.AlreadyBound.selector));
        initPool(currency0, currency1, IHooks(address(hook)), LPFeeLibrary.DYNAMIC_FEE_FLAG, 120, SQRT_PRICE_1_1);
    }

    function test_init_requiresDynamicFee() public {
        DirectionalFee h = _deployHook(address(uint160(FLAGS) ^ (0x5555 << 144)));
        _expectInitRevert(h, abi.encodeWithSelector(DirectionalFee.NotDynamicFee.selector));
        initPool(currency0, currency1, IHooks(address(h)), 3000, SQRT_PRICE_1_1);
    }

    function test_init_onlyOwner() public {
        DirectionalFee h = _deployHook(address(uint160(FLAGS) ^ (0x6666 << 144)));
        PoolKey memory k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(h)));
        vm.prank(keeper);
        _expectInitRevert(h, abi.encodeWithSelector(DirectionalFee.NotOwner.selector));
        manager.initialize(k, SQRT_PRICE_1_1);
        manager.initialize(k, SQRT_PRICE_1_1);
        assertTrue(h.bound());
    }
}

contract Harness is DirectionalFee {
    constructor(IPoolManager m, address k) DirectionalFee(m, msg.sender, k, 0, 0, 0, 0, 60) {}

    function distBps(uint160 p, uint160 r) external pure returns (uint256) {
        return _distBps(p, r);
    }

    function fee(uint160 sqrtPriceX96, bool zeroForOne) external view returns (uint24) {
        return _fee(sqrtPriceX96, zeroForOne);
    }
}
