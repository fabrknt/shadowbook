// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {ExposureBudget} from "hl-price-guard/src/ExposureBudget.sol";
import {Shadowbook} from "../src/Shadowbook.sol";
import {QuoteLib} from "../src/QuoteLib.sol";

contract ShadowbookTest is Deployers {
    Shadowbook hook;
    address quoter = makeAddr("quoter");

    // HYPE-like token0 (18 dp) vs USDC-like token1 (6 dp) at $72: 72e6 / 1e18 raw, * 1e36.
    uint128 constant MID = 72e24;
    uint16 constant HALF = 5; // 5 bp
    uint192 constant CAP = 100_000e6; // $100K per window
    uint64 constant WINDOW = 60;
    uint128 constant MIN_MID = 50e24; // $50
    uint128 constant MAX_MID = 100e24; // $100

    uint160 constant FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG
            | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG
    );

    PoolSwapTest.TestSettings settings = PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false});

    function setUp() public {
        vm.warp(1_000_000);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        hook = _deployHook(address(uint160(FLAGS) ^ (0x4444 << 144)));
        (key,) = initPool(currency0, currency1, IHooks(address(hook)), 0, 60, SQRT_PRICE_1_1);
        MockERC20(Currency.unwrap(currency0)).transfer(address(hook), 1_000e18);
        MockERC20(Currency.unwrap(currency1)).transfer(address(hook), 100_000e6);
        vm.prank(quoter);
        _post(hook, MID, HALF, HALF);
    }

    function _deployHook(address at) internal returns (Shadowbook h) {
        deployCodeTo(
            "Shadowbook.sol:Shadowbook",
            abi.encode(manager, address(this), quoter, MIN_MID, MAX_MID, uint32(2), CAP, WINDOW),
            at
        );
        h = Shadowbook(payable(at));
    }

    /// The PoolManager (v4-core v4.0.0) wraps a hook's revert: WrappedError(hook, callback, reason, HookCallFailed).
    /// Naming the reason keeps a refusal test from passing on some other revert.
    function _expectHookRevert(Shadowbook h, bytes4 callback, bytes memory reason) internal {
        vm.expectRevert(
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                address(h),
                callback,
                reason,
                abi.encodeWithSelector(Hooks.HookCallFailed.selector)
            )
        );
    }

    function _expectSwapRevert(Shadowbook h, bytes memory reason) internal {
        _expectHookRevert(h, IHooks.beforeSwap.selector, reason);
    }

    function _swap(PoolKey memory k, bool zeroForOne, int256 amount) internal returns (BalanceDelta) {
        return swapRouter.swap{value: k.currency0.isAddressZero() && zeroForOne ? _abs(amount) * 2 : 0}(
            k,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amount,
                sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT
            }),
            settings,
            ZERO_BYTES
        );
    }

    uint32 seq;

    /// setQuote with prices observed now and the next sequence number.
    function _post(Shadowbook h, uint128 mid, uint16 bidBps, uint16 askBps) internal {
        _postAt(h, mid, bidBps, askBps, uint64(block.timestamp));
    }

    function _postAt(Shadowbook h, uint128 mid, uint16 bidBps, uint16 askBps, uint64 asOf) internal {
        h.setQuote(mid, bidBps, askBps, asOf, ++seq);
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return uint256(x < 0 ? -x : x);
    }

    function _bal(Currency c, address a) internal view returns (uint256) {
        return c.balanceOf(a);
    }

    // ------------------------------------------------------------ pricing

    function test_sellToken0_exactIn_atBid() public {
        uint256 h0 = hook.inventory(currency0);
        uint256 h1 = hook.inventory(currency1);
        BalanceDelta d = _swap(key, true, -1e18); // sell 1 HYPE
        // bid = 72 * (1 - 5bp) = 71.964 USDC
        assertEq(d.amount0(), -1e18);
        assertEq(d.amount1(), 71_964_000);
        assertEq(hook.inventory(currency0), h0 + 1e18);
        assertEq(hook.inventory(currency1), h1 - 71_964_000);
        assertEq(manager.balanceOf(address(hook), currency0.toId()), 1e18); // input held as claims
        assertEq(hook.used(), 71_964_000);
    }

    function test_buyToken0_exactIn_atAsk() public {
        BalanceDelta d = _swap(key, false, -72_036_000); // pay 72.036 USDC = ask for 1 HYPE
        assertEq(d.amount1(), -72_036_000);
        assertEq(d.amount0(), 1e18);
        assertEq(hook.used(), 72_036_000);
    }

    function test_sellToken0_exactOut_roundsUpInput() public {
        BalanceDelta d = _swap(key, true, 71_964_000); // want 71.964 USDC out
        assertEq(d.amount1(), 71_964_000);
        assertEq(d.amount0(), -1e18);
        BalanceDelta d2 = _swap(key, true, 1); // 1 raw USDC out still costs a rounded-up input
        assertEq(d2.amount1(), 1);
        assertLt(d2.amount0(), 0);
    }

    function test_buyToken0_exactOut() public {
        BalanceDelta d = _swap(key, false, 1e18); // want 1 HYPE
        assertEq(d.amount0(), 1e18);
        assertEq(d.amount1(), -72_036_000);
    }

    /// Whatever the size, the hook never pays out more than the quoted price allows.
    function testFuzz_roundingFavoursHook(uint96 raw, bool zeroForOne, bool exactIn, uint16 bidBps, uint16 askBps)
        public
    {
        bidBps = uint16(bound(bidBps, 0, 500));
        askBps = uint16(bound(askBps, 0, 500));
        vm.prank(quoter);
        _post(hook, MID, bidBps, askBps);
        // smallest sizes whose output is at least 1 raw unit; smaller ones revert ZeroOutput
        uint256 amt = bound(raw, zeroForOne ? 1e13 : 1, zeroForOne ? 100e18 : 6_500e6);
        if (!exactIn) amt = bound(raw, 1, zeroForOne ? 6_500e6 : 90e18);
        BalanceDelta d = _swap(key, zeroForOne, exactIn ? -int256(amt) : int256(amt));
        uint256 in_ = uint256(int256(zeroForOne ? -d.amount0() : -d.amount1()));
        uint256 out = uint256(int256(zeroForOne ? d.amount1() : d.amount0()));
        if (zeroForOne) {
            // out1 <= in0 * bid
            uint256 bid = uint256(MID) * (10_000 - bidBps) / 10_000;
            assertLe(out * 1e36, in_ * bid);
        } else {
            // in1 >= out0 * ask
            uint256 ask = (uint256(MID) * (10_000 + askBps) + 9_999) / 10_000;
            assertGe(in_ * 1e36, out * ask);
        }
    }

    // ------------------------------------------------------------ guards

    function test_staleQuote_reverts() public {
        vm.warp(block.timestamp + 3);
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.StaleQuote.selector, 3));
        _swap(key, true, -1e18);
        vm.prank(quoter);
        _post(hook, MID, HALF, HALF);
        _swap(key, true, -1e18);
    }

    function test_noQuote_reverts() public {
        Shadowbook h2 = _deployHook(address(uint160(FLAGS) ^ (0x5555 << 144)));
        (PoolKey memory k2,) = initPool(currency0, currency1, IHooks(address(h2)), 0, 60, SQRT_PRICE_1_1);
        MockERC20(Currency.unwrap(currency1)).transfer(address(h2), 1_000e6);
        _expectSwapRevert(h2, abi.encodeWithSelector(Shadowbook.NoQuote.selector));
        _swap(k2, true, -1e18);
    }

    function test_paused_reverts() public {
        hook.setPaused(true);
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.Paused.selector));
        _swap(key, true, -1e18);
        hook.setPaused(false);
        _swap(key, true, -1e18);
    }

    function test_onlyQuoterSetsQuote() public {
        vm.expectRevert(Shadowbook.NotQuoter.selector);
        _post(hook, MID, HALF, HALF);
        vm.prank(quoter);
        vm.expectRevert(Shadowbook.BadSpread.selector);
        _post(hook, MID, 10_000, HALF);
    }

    /// A bad quoter cannot post a giveaway price: mid 0 or 1 used to sell token0 for ~nothing.
    function test_quoteOutsideBand_reverts() public {
        vm.startPrank(quoter);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfBand.selector, 0));
        _post(hook, 0, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfBand.selector, 1));
        _post(hook, 1, 0, 0);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfBand.selector, MAX_MID + 1));
        _post(hook, MAX_MID + 1, 0, 0);
        _post(hook, MIN_MID, 0, 0); // edges are allowed
        _post(hook, MAX_MID, 0, 0);
        vm.stopPrank();
    }

    function test_narrowedBand_stopsLiveQuote() public {
        hook.setBand(80e24, 100e24); // live mid $72 is now outside
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.OutOfBand.selector, MID));
        _swap(key, true, -1e18);
        hook.setBand(MIN_MID, MAX_MID);
        _swap(key, true, -1e18);
    }

    function test_badBand_reverts() public {
        vm.expectRevert(Shadowbook.BadBand.selector);
        hook.setBand(0, MAX_MID);
        vm.expectRevert(Shadowbook.BadBand.selector);
        hook.setBand(MAX_MID, MIN_MID);
        vm.prank(quoter);
        vm.expectRevert(Shadowbook.NotOwner.selector);
        hook.setBand(MIN_MID, MAX_MID);
    }

    /// Bad deployment parameters fail at deploy, not on the first swap. `new` (not deployCodeTo, which
    /// hides the reason) is enough: each check runs before the hook checks its own address bits.
    function test_constructor_rejectsBadConfig() public {
        vm.expectRevert(abi.encodeWithSelector(ExposureBudget.BadWindow.selector, 61));
        new Shadowbook(manager, address(this), quoter, MIN_MID, MAX_MID, uint32(2), CAP, uint64(61));
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.BadAddress.selector));
        new Shadowbook(IPoolManager(address(0)), address(this), quoter, MIN_MID, MAX_MID, uint32(2), CAP, WINDOW);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.BadAddress.selector));
        new Shadowbook(manager, address(0), quoter, MIN_MID, MAX_MID, uint32(2), CAP, WINDOW);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.BadAddress.selector));
        new Shadowbook(manager, address(this), address(0), MIN_MID, MAX_MID, uint32(2), CAP, WINDOW);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.BadBand.selector));
        new Shadowbook(manager, address(this), quoter, uint128(0), MAX_MID, uint32(2), CAP, WINDOW);
    }

    /// A quote ages from when its prices were observed, not from when the transaction lands.
    function test_quoteAgesFromAsOf() public {
        vm.warp(block.timestamp + 5); // past setUp's quote, so earlier observations are not out of order
        vm.startPrank(quoter);
        uint64 t = uint64(block.timestamp);
        // observed 2 s ago (= maxAge): accepted, and already 2 s old
        _postAt(hook, MID, HALF, HALF, t - 2);
        (,,, uint64 updatedAt,) = hook.quote();
        assertEq(updatedAt, t - 2);
        // a delayed transaction carrying 3 s old prices is refused
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.StaleQuote.selector, 3));
        _postAt(hook, MID, HALF, HALF, t - 3);
        // so is one from the future, and one older than the live quote
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.FutureQuote.selector, t + 1));
        _postAt(hook, MID, HALF, HALF, t + 1);
        _postAt(hook, MID, HALF, HALF, t);
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfOrder.selector, seq + 1, seq));
        _postAt(hook, MID, HALF, HALF, t - 1);
        vm.stopPrank();
        // and a quote observed 2 s ago expires 2 s earlier than one observed now
        vm.warp(block.timestamp + 3);
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.StaleQuote.selector, 3));
        _swap(key, true, -1e18);
    }

    /// A delayed quote cannot overwrite a newer one, even observed in the same second.
    function test_seqMustIncrease() public {
        uint64 t = uint64(block.timestamp);
        vm.startPrank(quoter);
        hook.setQuote(MID, HALF, HALF, t, 100); // newer quote lands first
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfOrder.selector, 99, 100));
        hook.setQuote(MID * 2 / 3 + 10e24, HALF, HALF, t, 99); // the older one, delayed, same asOf
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.OutOfOrder.selector, 100, 100));
        hook.setQuote(MID, HALF, HALF, t, 100); // and no replay of the same seq
        hook.setQuote(MID, HALF, HALF, t, 101);
        vm.stopPrank();
        (,,,, uint32 live) = hook.quote();
        assertEq(live, 101);
    }

    /// Skew: the keeper can quote each side at its own distance from mid.
    function test_skewedQuote() public {
        vm.prank(quoter);
        _post(hook, MID, 2, 30); // bid 72 * (1 - 2bp), ask 72 * (1 + 30bp)
        BalanceDelta d = _swap(key, true, -1e18);
        assertEq(d.amount1(), 71_985_600);
        d = _swap(key, false, 1e18);
        assertEq(d.amount1(), -72_216_000);
    }

    /// One-sided: with the ask closed the hook only buys token0, and vice versa.
    function test_closedSide_reverts() public {
        uint16 closed = hook.CLOSED();
        vm.prank(quoter);
        _post(hook, MID, HALF, closed);
        _swap(key, true, -1e18); // users can still sell HYPE, exact in
        _swap(key, true, 70e6); // and exact out
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.SideClosed.selector, false));
        _swap(key, false, 1e18); // but not buy it, exact out
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.SideClosed.selector, false));
        _swap(key, false, -72e6); // or exact in
        vm.prank(quoter);
        _post(hook, MID, closed, HALF);
        _swap(key, false, 1e18);
        _swap(key, false, -72e6);
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.SideClosed.selector, true));
        _swap(key, true, -1e18);
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.SideClosed.selector, true));
        _swap(key, true, 70e6);
    }

    /// The widest allowed distances still price on the hook's side: bid 9,999 bp under mid pays
    /// almost nothing for HYPE, ask 65,534 bp over mid charges about 7.55x mid for it.
    function test_extremeSpreads() public {
        vm.prank(quoter);
        _post(hook, MID, 9_999, 65_534);
        BalanceDelta d = _swap(key, true, -1e18);
        assertEq(d.amount1(), 7_200); // 72 * 1e6 * 1 / 1e4
        d = _swap(key, false, 1e15); // 0.001 HYPE at 72 * 7.5534
        assertEq(d.amount1(), -543_845);
    }

    function test_closedSide_errorIsSideClosed() public {
        uint16 closed = hook.CLOSED();
        vm.prank(quoter);
        _post(hook, MID, HALF, closed);
        // the PoolManager wraps hook reverts; check the inner reason via a direct beforeSwap call
        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(Shadowbook.SideClosed.selector, false));
        hook.beforeSwap(address(this), key, SwapParams(false, 1e18, MAX_PRICE_LIMIT), ZERO_BYTES);
    }

    /// A bid of 100% or more would be zero or negative; only CLOSED is allowed past it. The ask
    /// may be wide (an ask far above mid only makes the hook's selling dearer).
    function test_spreadLimits() public {
        vm.startPrank(quoter);
        vm.expectRevert(Shadowbook.BadSpread.selector);
        _post(hook, MID, 10_000, HALF);
        _post(hook, MID, 9_999, 50_000);
        _post(hook, MID, hook.CLOSED(), hook.CLOSED());
        vm.stopPrank();
    }

    function test_onlyOwnerAdmin() public {
        vm.startPrank(quoter);
        vm.expectRevert(Shadowbook.NotOwner.selector);
        hook.setPaused(true);
        vm.expectRevert(Shadowbook.NotOwner.selector);
        hook.withdraw(currency1, quoter, 1);
        vm.expectRevert(Shadowbook.NotOwner.selector);
        hook.setQuoter(quoter);
        vm.stopPrank();
    }

    function test_externalLiquidity_reverts() public {
        _expectHookRevert(
            hook, IHooks.beforeAddLiquidity.selector, abi.encodeWithSelector(Shadowbook.NoExternalLiquidity.selector)
        );
        modifyLiquidityRouter.modifyLiquidity(key, LIQUIDITY_PARAMS, ZERO_BYTES);
    }

    function test_onlyOwnerInitializes_andOnlyOnePool() public {
        // second pool on the same hook: rejected
        _expectHookRevert(
            hook, IHooks.beforeInitialize.selector, abi.encodeWithSelector(Shadowbook.AlreadyBound.selector)
        );
        initPool(currency0, currency1, IHooks(address(hook)), 0, 10, SQRT_PRICE_1_1);
        // a stranger cannot bind a fresh hook
        Shadowbook h2 = _deployHook(address(uint160(FLAGS) ^ (0x6666 << 144)));
        PoolKey memory k2 = PoolKey(currency0, currency1, 0, 60, IHooks(address(h2)));
        vm.prank(quoter);
        _expectHookRevert(h2, IHooks.beforeInitialize.selector, abi.encodeWithSelector(Shadowbook.NotOwner.selector));
        manager.initialize(k2, SQRT_PRICE_1_1);
    }

    function test_notionalCap_rolls() public {
        // $100K cap: 1,300 HYPE sold at ~$72 would be ~$93.5K; a second fill over the cap reverts
        MockERC20(Currency.unwrap(currency1)).transfer(address(hook), 200_000e6);
        _swap(key, true, -1_300e18);
        _expectSwapRevert(
            hook, abi.encodeWithSelector(ExposureBudget.BudgetExceeded.selector, 93_553_200_000, 7_196_400_000, CAP)
        );
        _swap(key, true, -100e18);
        vm.warp(block.timestamp + 71); // one window plus one slice
        vm.prank(quoter);
        _post(hook, MID, HALF, HALF);
        _swap(key, true, -100e18);
    }

    function test_dustInput_revertsZeroOutput() public {
        _expectSwapRevert(hook, abi.encodeWithSelector(Shadowbook.ZeroOutput.selector));
        _swap(key, true, -1e10); // 1e-8 HYPE is worth under 1 raw USDC
    }

    /// A mid low enough for the bid to round to zero now reverts ZeroPrice (before the
    /// extraction into QuoteLib it reverted ZeroOutput); the ask side still prices.
    function test_zeroBid_revertsZeroPrice() public {
        hook.setBand(1, MAX_MID);
        vm.prank(quoter);
        _post(hook, 1, HALF, HALF); // bid = 1 * 9995 / 10000 = 0
        _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.ZeroPrice.selector));
        _swap(key, true, -1e18);
        _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.ZeroPrice.selector));
        _swap(key, true, 1);
    }

    /// A specified amount above int128.max reverts AmountTooLarge in all four modes, before any
    /// pricing, budget accounting or transfer.
    function test_oversizedSpecified_revertsAmountTooLarge() public {
        int256 big = int256(uint256(uint128(type(int128).max))) + 1;
        for (uint256 i; i < 4; i++) {
            bool zeroForOne = i < 2;
            int256 amount = i % 2 == 0 ? -big : big;
            _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.AmountTooLarge.selector));
            _swap(key, zeroForOne, amount);
        }
        // the int256 extremes too (int256.min would otherwise panic on negation)
        for (uint256 i; i < 2; i++) {
            _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.AmountTooLarge.selector));
            _swap(key, i == 0, type(int256).min);
            _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.AmountTooLarge.selector));
            _swap(key, i == 0, type(int256).max);
        }
    }

    /// A computed amount above int128.max reverts AmountTooLarge before the budget check (which
    /// would otherwise reject these sizes with a different error) and before any transfer.
    function test_oversizedComputed_revertsAmountTooLarge() public {
        // buy token0 with 2e28 raw USDC: out0 = 2e28 * 1e36 / 72.036e24 > int128.max
        _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.AmountTooLarge.selector));
        _swap(key, false, -2e28);
        // receive 1e37 raw USDC for token0: in0 = 1e37 * 1e36 / 71.964e24 > int128.max
        _expectSwapRevert(hook, abi.encodeWithSelector(QuoteLib.AmountTooLarge.selector));
        _swap(key, true, 1e37);
    }

    function test_withdraw() public {
        uint256 before = _bal(currency1, address(this));
        hook.withdraw(currency1, address(this), 10e6);
        assertEq(_bal(currency1, address(this)), before + 10e6);
    }

    function test_insufficientInventory_reverts() public {
        hook.withdraw(currency1, address(this), _bal(currency1, address(hook)));
        // the hook's USDC payout fails in the token (balance underflow), which v4-core's CurrencyLibrary wraps
        _expectSwapRevert(
            hook,
            abi.encodeWithSelector(
                CustomRevert.WrappedError.selector,
                Currency.unwrap(currency1),
                bytes4(keccak256("transfer(address,uint256)")),
                abi.encodeWithSignature("Panic(uint256)", 0x11),
                abi.encodeWithSelector(CurrencyLibrary.ERC20TransferFailed.selector)
            )
        );
        _swap(key, true, -1e18);
    }

    // ------------------------------------------------------------ native token0 (HYPE)

    function test_nativeToken0() public {
        Shadowbook h = _deployHook(address(uint160(FLAGS) ^ (0x7777 << 144)));
        (PoolKey memory k,) =
            initPool(CurrencyLibrary.ADDRESS_ZERO, currency1, IHooks(address(h)), 0, 60, SQRT_PRICE_1_1);
        vm.deal(address(h), 10e18);
        MockERC20(Currency.unwrap(currency1)).transfer(address(h), 1_000e6);
        vm.prank(quoter);
        _post(h, MID, HALF, HALF);

        uint256 u0 = address(this).balance;
        BalanceDelta d = _swap(k, true, -1e18); // sell 1 native HYPE
        assertEq(d.amount1(), 71_964_000);
        assertEq(h.inventory(CurrencyLibrary.ADDRESS_ZERO), 11e18);
        assertEq(address(this).balance, u0 - 1e18);

        d = _swap(k, false, 1e18); // buy 1 native HYPE back: paid from claims first
        assertEq(d.amount1(), -72_036_000);
        assertEq(h.inventory(CurrencyLibrary.ADDRESS_ZERO), 10e18);
        assertEq(address(h).balance, 10e18);

        // redeem claims to real tokens
        uint256 c1 = manager.balanceOf(address(h), currency1.toId());
        h.redeem(currency1, address(h), c1);
        assertEq(manager.balanceOf(address(h), currency1.toId()), 0);
    }
}
