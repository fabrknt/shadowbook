// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {ExposureBudget} from "hl-price-guard/src/ExposureBudget.sol";
import {QuoteLib} from "./QuoteLib.sol";

/// @notice A Uniswap v4 hook that quotes one pool from an off-chain price (the HyperCore book)
/// instead of a curve. The hook takes every swap whole from its own inventory, so aggregators
/// that already route through v4 pools reach it without a new integration.
///
/// Prices are token1 raw units per token0 raw unit, scaled by PRICE_SCALE. The quoter (a keeper
/// reading the HyperCore book) pushes a mid and a distance in bp for each side, so it can skew
/// by inventory: bid = mid * (1 - bidBps), ask = mid * (1 + askBps). Either side can be closed
/// (CLOSED), e.g. to only buy token0 while it trades at a discount. A quote older than `maxAge`
/// seconds stops all swaps. Notional is counted in token1 against a rolling per-window cap.
///
/// The cap values fills at the quoted price, so it cannot bound a wrong quote by itself. The
/// owner's band [minMid, maxMid] does: the quoter cannot post a mid outside it, so a bad or
/// compromised quoter can at worst sell inventory at the band's edge.
///
/// Inventory is token balances held here plus ERC-6909 claims held in the PoolManager. A swap's
/// input arrives as claims (the swapper settles after the hook returns, so the manager holds no
/// real tokens yet); its output burns claims first and pays the rest from real balances.
/// `redeem` turns claims back into tokens for withdrawal or hedging.
contract Shadowbook is IHooks, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using ExposureBudget for ExposureBudget.Rolling;

    uint256 public constant PRICE_SCALE = 1e36;
    uint256 internal constant BPS = 10_000;
    /// A side quoted at CLOSED takes no swaps.
    uint16 public constant CLOSED = type(uint16).max;

    IPoolManager public immutable poolManager;

    address public owner;
    address public quoter;
    bool public paused;
    PoolId public poolId; // the one pool this hook serves; unset until initialized
    bool public bound;

    struct Quote {
        uint128 mid; // token1 per token0, raw units, * PRICE_SCALE
        uint16 bidBps; // bid = mid * (1 - bidBps / 1e4); CLOSED: users cannot sell token0
        uint16 askBps; // ask = mid * (1 + askBps / 1e4); CLOSED: users cannot buy token0
        uint64 updatedAt; // when the quoter observed the prices (asOf)
        uint32 seq; // strictly increasing per setQuote; at one quote a second, 2^32 lasts 136 years
    }

    Quote public quote;
    uint128 public minMid;
    uint128 public maxMid;
    uint32 public maxAge; // seconds
    uint192 public notionalCap; // token1 raw units per window
    uint64 public capWindow; // seconds; a multiple of ExposureBudget.SLICES
    ExposureBudget.Rolling internal budget;

    event QuoteSet(uint256 mid, uint16 bidBps, uint16 askBps, uint64 asOf, uint32 seq);
    event Filled(bool zeroForOne, uint256 amountIn, uint256 amountOut, uint256 notional1);
    event ParamsSet(uint32 maxAge, uint192 notionalCap, uint64 capWindow);
    event BandSet(uint128 minMid, uint128 maxMid);

    error NotPoolManager();
    error NotOwner();
    error NotQuoter();
    error Paused();
    error StaleQuote(uint256 age);
    error NoQuote();
    error WrongPool();
    error AlreadyBound();
    error NoExternalLiquidity();
    error BadSpread();
    error SideClosed(bool zeroForOne);
    error FutureQuote(uint64 asOf);
    error OutOfOrder(uint32 seq, uint32 liveSeq);
    error HookNotImplemented();
    error ZeroOutput();
    error OutOfBand(uint256 mid);
    error BadBand();
    error BadAddress();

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
        address _quoter,
        uint128 _minMid,
        uint128 _maxMid,
        uint32 _maxAge,
        uint192 _cap,
        uint64 _window
    ) {
        if (address(_poolManager).code.length == 0 || _owner == address(0) || _quoter == address(0)) {
            revert BadAddress();
        }
        poolManager = _poolManager;
        owner = _owner;
        quoter = _quoter;
        _setBand(_minMid, _maxMid);
        maxAge = _maxAge;
        budget.reconfigure(_cap, _window); // fresh budget: validates the window now, not on the first swap
        notionalCap = _cap;
        capWindow = _window;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeAddLiquidity = true;
        p.beforeSwap = true;
        p.beforeSwapReturnDelta = true;
    }

    receive() external payable {}

    // ---------------------------------------------------------------- quoter / owner

    /// bid <= mid <= ask always, so the hook never buys above what it sells at.
    /// `asOf` is when the quoter observed the prices behind this quote (in chain time). The quote
    /// ages from `asOf`, not from when the transaction lands, so a transaction that sat in the
    /// mempool cannot revive an old price: one older than `maxAge` on arrival reverts. `seq` must
    /// exceed the live quote's, so a delayed quote cannot overwrite a newer one either, even within
    /// the same second.
    function setQuote(uint128 mid, uint16 bidBps, uint16 askBps, uint64 asOf, uint32 seq) external {
        if (msg.sender != quoter) revert NotQuoter();
        if (bidBps >= BPS && bidBps != CLOSED) revert BadSpread();
        if (mid < minMid || mid > maxMid) revert OutOfBand(mid);
        if (asOf > block.timestamp) revert FutureQuote(asOf);
        if (block.timestamp - asOf > maxAge) revert StaleQuote(block.timestamp - asOf);
        Quote memory live = quote;
        if (seq <= live.seq || asOf < live.updatedAt) revert OutOfOrder(seq, live.seq);
        quote = Quote(mid, bidBps, askBps, asOf, seq);
        emit QuoteSet(mid, bidBps, askBps, asOf, seq);
    }

    function setQuoter(address q) external onlyOwner {
        if (q == address(0)) revert BadAddress();
        quoter = q;
    }

    function setOwner(address o) external onlyOwner {
        if (o == address(0)) revert BadAddress();
        owner = o;
    }

    /// Applies at once: swaps against a live quote outside the new band revert.
    function setBand(uint128 _minMid, uint128 _maxMid) external onlyOwner {
        _setBand(_minMid, _maxMid);
    }

    function _setBand(uint128 _minMid, uint128 _maxMid) internal {
        if (_minMid == 0 || _minMid > _maxMid) revert BadBand();
        (minMid, maxMid) = (_minMid, _maxMid);
        emit BandSet(_minMid, _maxMid);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
    }

    /// Lowering the cap applies at once; anything else waits until the window drains
    /// (ExposureBudget.reconfigure reverts NotDrained until then).
    function setParams(uint32 _maxAge, uint192 _cap, uint64 _window) external onlyOwner {
        if (_cap != notionalCap || _window != capWindow) budget.reconfigure(_cap, _window);
        (maxAge, notionalCap, capWindow) = (_maxAge, _cap, _window);
        emit ParamsSet(_maxAge, _cap, _window);
    }

    /// Real token balances held here; the owner tops up by plain transfer.
    function withdraw(Currency currency, address to, uint256 amount) external onlyOwner {
        currency.transfer(to, amount);
    }

    /// Burn `amount` of this hook's claims on `currency` and send the tokens to `to`.
    function redeem(Currency currency, address to, uint256 amount) external onlyOwner {
        poolManager.unlock(abi.encode(currency, to, amount));
    }

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (Currency currency, address to, uint256 amount) = abi.decode(data, (Currency, address, uint256));
        poolManager.burn(address(this), currency.toId(), amount);
        poolManager.take(currency, to, amount);
        return "";
    }

    /// Inventory of `currency`: real balance here plus claims in the PoolManager.
    function inventory(Currency currency) external view returns (uint256) {
        return currency.balanceOfSelf() + poolManager.balanceOf(address(this), currency.toId());
    }

    function used() external view returns (uint256) {
        return budget.used();
    }

    // ---------------------------------------------------------------- hooks

    function beforeInitialize(address sender, PoolKey calldata key, uint160) external onlyPoolManager returns (bytes4) {
        if (sender != owner) revert NotOwner();
        if (bound) revert AlreadyBound();
        (poolId, bound) = (key.toId(), true);
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        revert NoExternalLiquidity();
    }

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (PoolId.unwrap(key.toId()) != PoolId.unwrap(poolId)) revert WrongPool();
        if (paused) revert Paused();
        Quote memory q = quote;
        if (q.updatedAt == 0) revert NoQuote();
        if (block.timestamp - q.updatedAt > maxAge) revert StaleQuote(block.timestamp - q.updatedAt);
        if (q.mid < minMid || q.mid > maxMid) revert OutOfBand(q.mid);
        if ((params.zeroForOne ? q.bidBps : q.askBps) == CLOSED) revert SideClosed(params.zeroForOne);

        // reject amounts a BeforeSwapDelta cannot carry before negation, pricing, accounting or transfer
        if (params.amountSpecified > type(int128).max || params.amountSpecified < -type(int128).max) {
            revert QuoteLib.AmountTooLarge();
        }
        bool exactInput = params.amountSpecified < 0;
        uint256 specified = exactInput ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        uint256 unspecified = _price(params.zeroForOne, exactInput, specified, q);

        if ((exactInput ? unspecified : specified) == 0) revert ZeroOutput();
        BeforeSwapDelta d = QuoteLib.fullFillDelta(exactInput, specified, unspecified);
        _fill(key, params.zeroForOne, exactInput ? specified : unspecified, exactInput ? unspecified : specified);
        return (IHooks.beforeSwap.selector, d, 0);
    }

    /// Books the fill: counts notional against the window cap, takes the input as claims and pays
    /// the output (claims first, then real balances).
    function _fill(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 amountOut) internal {
        (Currency cin, Currency cout) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        uint256 notional1 = zeroForOne ? amountOut : amountIn;
        budget.spend(notional1, notionalCap, capWindow);
        poolManager.mint(address(this), cin.toId(), amountIn);
        _payOut(cout, amountOut);
        emit Filled(zeroForOne, amountIn, amountOut, notional1);
    }

    /// The unspecified side of a swap at the quoted bid (user sells token0) or ask (user buys
    /// token0). Rounding always favours the hook.
    function _price(bool zeroForOne, bool exactInput, uint256 amount, Quote memory q) internal pure returns (uint256) {
        // base = token0, quote = token1; a user selling token0 fills at the bid
        uint256 px = zeroForOne ? QuoteLib.bid(q.mid, q.bidBps) : QuoteLib.ask(q.mid, q.askBps);
        return QuoteLib.unspecified(zeroForOne, exactInput, amount, px, PRICE_SCALE);
    }

    function _payOut(Currency c, uint256 amount) internal {
        uint256 claims = poolManager.balanceOf(address(this), c.toId());
        uint256 burnAmt = claims < amount ? claims : amount;
        if (burnAmt != 0) poolManager.burn(address(this), c.toId(), burnAmt);
        if (amount > burnAmt) _settle(c, amount - burnAmt);
    }

    function _settle(Currency c, uint256 amount) internal {
        if (c.isAddressZero()) {
            poolManager.settle{value: amount}();
        } else {
            poolManager.sync(c);
            c.transfer(address(poolManager), amount);
            poolManager.settle();
        }
    }

    // ---------------------------------------------------------------- unused hooks

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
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
