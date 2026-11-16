// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {DirectionalFeeLib} from "./DirectionalFeeLib.sol";

/// @notice A Uniswap v4 hook for an ordinary liquidity pool that sets each swap's LP fee by its
/// direction against a reference price pushed by a keeper (on Elysium: the HyperCore mid times
/// Elysium's recent offset from it, since Elysium cannot read HyperCore until its ArbOS upgrade).
///
/// A swap whose direction moves the pool price toward the reference pays `towardFloor` or `slope`
/// times the distance, whichever is more, up to `maxFee`: those are the swaps that take the LPs'
/// stale quotes. A swap in the other direction, and every swap while the reference is missing or
/// older than `maxAge`, pays `baseFee`. Direction and distance are taken from the pool price
/// before the swap, and one fee applies to the whole swap: a swap large enough to cross the
/// reference pays the toward fee on all of it, including the part past the reference. The fee
/// never depends on the swap's size, so `getFee` quotes it exactly.
///
/// The owner is the pool's LP and is trusted with every parameter. Given the owner's settings,
/// the keeper cannot make the pool worse for LPs than a plain pool at `baseFee`: a wrong
/// reference can only move a swap from `baseFee` to a higher fee or back. It can push fees up to
/// `maxFee` on one side, which costs volume, not LP funds.
contract DirectionalFee is IHooks {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    /// Fees are in hundredths of a bp (1e6 = 100%), as in v4.
    uint24 public constant MAX_FEE = 50_000; // 5%: the ceiling for every fee parameter

    IPoolManager public immutable poolManager;

    address public owner;
    address public keeper;
    PoolId public poolId; // the one pool this hook serves; unset until initialized
    bool public bound;

    struct Ref {
        uint160 sqrtPriceX96; // reference price in the pool's own terms
        uint64 updatedAt; // when the keeper observed the prices behind it (asOf)
        uint32 seq; // strictly increasing per setRef
    }

    Ref public ref;

    uint24 public baseFee; // away from the reference, and whenever the reference is unusable
    uint24 public towardFloor; // least a swap toward the reference pays
    uint24 public slope; // fee per bp of distance, in hundredths of a bp: 100 = 1x the distance
    uint24 public maxFee; // most any swap pays
    uint32 public maxAge; // seconds

    event RefSet(uint160 sqrtPriceX96, uint64 asOf, uint32 seq);
    event FeesSet(uint24 baseFee, uint24 towardFloor, uint24 slope, uint24 maxFee, uint32 maxAge);

    error NotPoolManager();
    error NotOwner();
    error NotKeeper();
    error WrongPool();
    error AlreadyBound();
    error NotDynamicFee();
    error BadFees();
    error BadAddress();
    error BadPrice();
    error FutureRef(uint64 asOf);
    error StaleRef(uint256 age);
    error OutOfOrder(uint32 seq, uint32 liveSeq);
    error HookNotImplemented();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        IPoolManager _poolManager,
        address _owner,
        address _keeper,
        uint24 _baseFee,
        uint24 _towardFloor,
        uint24 _slope,
        uint24 _maxFee,
        uint32 _maxAge
    ) {
        if (address(_poolManager).code.length == 0 || _owner == address(0) || _keeper == address(0)) {
            revert BadAddress();
        }
        poolManager = _poolManager;
        owner = _owner;
        keeper = _keeper;
        _setFees(_baseFee, _towardFloor, _slope, _maxFee, _maxAge);
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeSwap = true;
    }

    // ---------------------------------------------------------------- keeper / owner

    /// `asOf` is when the keeper observed the prices behind this reference (in chain time); the
    /// reference ages from it, so a transaction that sat in the mempool cannot revive an old
    /// price. `seq` must exceed the live one's, so a delayed update cannot overwrite a newer one.
    function setRef(uint160 sqrtPriceX96, uint64 asOf, uint32 seq) external {
        if (msg.sender != keeper) revert NotKeeper();
        if (sqrtPriceX96 < TickMath.MIN_SQRT_PRICE || sqrtPriceX96 >= TickMath.MAX_SQRT_PRICE) revert BadPrice();
        if (asOf > block.timestamp) revert FutureRef(asOf);
        if (block.timestamp - asOf > maxAge) revert StaleRef(block.timestamp - asOf);
        Ref memory live = ref;
        if (seq <= live.seq || asOf < live.updatedAt) revert OutOfOrder(seq, live.seq);
        ref = Ref(sqrtPriceX96, asOf, seq);
        emit RefSet(sqrtPriceX96, asOf, seq);
    }

    function setFees(uint24 _baseFee, uint24 _towardFloor, uint24 _slope, uint24 _maxFee, uint32 _maxAge)
        external
        onlyOwner
    {
        _setFees(_baseFee, _towardFloor, _slope, _maxFee, _maxAge);
    }

    /// baseFee <= towardFloor <= maxFee <= MAX_FEE: a swap toward the reference never pays less
    /// than one away from it.
    function _setFees(uint24 _baseFee, uint24 _towardFloor, uint24 _slope, uint24 _maxFee, uint32 _maxAge) internal {
        if (_baseFee > _towardFloor || _towardFloor > _maxFee || _maxFee > MAX_FEE) revert BadFees();
        (baseFee, towardFloor, slope, maxFee, maxAge) = (_baseFee, _towardFloor, _slope, _maxFee, _maxAge);
        emit FeesSet(_baseFee, _towardFloor, _slope, _maxFee, _maxAge);
    }

    function setKeeper(address k) external onlyOwner {
        if (k == address(0)) revert BadAddress();
        keeper = k;
    }

    function setOwner(address o) external onlyOwner {
        if (o == address(0)) revert BadAddress();
        owner = o;
    }

    // ---------------------------------------------------------------- fees

    /// The LP fee a swap would pay now in each direction. With a v4 protocol fee on, the swap pays
    /// protocolFee + lpFee - protocolFee * lpFee / 1e6 in total (Pool.swap).
    function getFee(PoolKey calldata key) external view returns (uint24 zeroForOne, uint24 oneForZero) {
        if (PoolId.unwrap(key.toId()) != PoolId.unwrap(poolId)) revert WrongPool();
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(poolId);
        return (_fee(sqrtPriceX96, true), _fee(sqrtPriceX96, false));
    }

    /// zeroForOne lowers the pool price, so it moves toward a reference below the pool price.
    function _fee(uint160 sqrtPriceX96, bool zeroForOne) internal view returns (uint24) {
        Ref memory r = ref;
        bool usable = r.updatedAt != 0 && block.timestamp - r.updatedAt <= maxAge;
        bool toward = zeroForOne ? sqrtPriceX96 > r.sqrtPriceX96 : sqrtPriceX96 < r.sqrtPriceX96;
        uint256 dist = usable && toward ? _distBps(sqrtPriceX96, r.sqrtPriceX96) : 0;
        // slope is in hundredths of a bp per bp of distance, so slopeUnit is 1
        return uint24(DirectionalFeeLib.fee(usable, toward, dist, baseFee, towardFloor, slope, 1, maxFee));
    }

    /// |P / R - 1| in bp for prices P and R, from their square roots p and r so nothing is lost to
    /// squaring: with d = |p / r - 1|, the price distance is 2d + d^2 above R and 2d - d^2 below.
    /// d is kept in 1e-8 units: hl-price-guard's diffBps rounds to whole bp, which the doubling
    /// would turn into up to 2 bp of fee error. Rounded up, so the fee errs toward LPs. Capped at
    /// MAX_FEE bp (500%), which already puts any slope >= 1 at maxFee, so the product with slope
    /// cannot overflow.
    function _distBps(uint160 p, uint160 r) internal pure returns (uint256) {
        uint256 diff = p > r ? p - r : r - p;
        uint256 d = (diff * 1e8 + r - 1) / r; // < 2^160 * 1e8: no overflow
        if (d >= uint256(MAX_FEE) * 1e4) return MAX_FEE;
        uint256 dist = p > r ? 2 * d + (d * d + 1e8 - 1) / 1e8 : 2 * d - (d * d) / 1e8;
        dist = (dist + 1e4 - 1) / 1e4;
        return dist > MAX_FEE ? MAX_FEE : dist;
    }

    // ---------------------------------------------------------------- hooks

    function beforeInitialize(address sender, PoolKey calldata key, uint160) external onlyPoolManager returns (bytes4) {
        if (sender != owner) revert NotOwner();
        if (bound) revert AlreadyBound();
        if (!LPFeeLibrary.isDynamicFee(key.fee)) revert NotDynamicFee();
        (poolId, bound) = (key.toId(), true);
        return IHooks.beforeInitialize.selector;
    }

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (PoolId.unwrap(key.toId()) != PoolId.unwrap(poolId)) revert WrongPool();
        (uint160 sqrtPriceX96,,,) = poolManager.getSlot0(poolId);
        uint24 fee = _fee(sqrtPriceX96, params.zeroForOne);
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    // ---------------------------------------------------------------- unused hooks

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
