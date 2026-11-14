// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.26;

import {Script} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {Shadowbook} from "../src/Shadowbook.sol";
import {DirectionalFee} from "../src/DirectionalFee.sol";

/// Local demo deployment on anvil: a native-HYPE / USDC pool served by Shadowbook, plus an
/// ordinary fee-tier pool with liquidity that stands in for Elysium's existing HYPE/USDC market
/// (the keeper reads its price), and an ordinary pool priced by the DirectionalFee hook.
/// anvil keys: 0 = owner, 1 = quoter, 2 = swapper, 3 = the fee hook's reference keeper.
/// Env: MAX_AGE (seconds, default 60), MARKET_SQRT_PRICE_X96 (default about $70).
/// Writes addresses to demo/deployment.json.
contract Demo is Script {
    using stdJson for string;
    using PoolIdLibrary for PoolKey;

    uint256 constant OWNER_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    uint256 constant QUOTER_PK = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    uint256 constant SWAPPER_PK = 0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a;
    uint256 constant REF_PK = 0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6;
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    uint128 constant MIN_MID = 60e24; // $60
    uint128 constant MAX_MID = 90e24; // $90
    uint192 constant CAP = 10_000e6; // $10K per window
    uint64 constant WINDOW = 60; // seconds

    address feeHook; // the DirectionalFee hook and its pool, set by _feePool
    bytes32 feePoolId;

    function run() external {
        address owner = vm.addr(OWNER_PK);
        address quoter = vm.addr(QUOTER_PK);
        address swapper = vm.addr(SWAPPER_PK);

        vm.startBroadcast(OWNER_PK);
        PoolManager manager = new PoolManager(owner);
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6);
        PoolSwapTest swapRouter = new PoolSwapTest(manager);
        PoolModifyLiquidityTest lpRouter = new PoolModifyLiquidityTest(manager);

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG
                | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG
        );
        // production would use about 2 s; 60 keeps the recorded demo from going stale while it types
        uint32 maxAge = uint32(vm.envOr("MAX_AGE", uint256(60)));
        bytes memory args = abi.encode(manager, owner, quoter, MIN_MID, MAX_MID, maxAge, CAP, WINDOW);
        (address at, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, flags, type(Shadowbook).creationCode, args);
        Shadowbook hook = new Shadowbook{salt: salt}(manager, owner, quoter, MIN_MID, MAX_MID, maxAge, CAP, WINDOW);
        require(address(hook) == at, "hook address");

        PoolKey memory key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(usdc)), 0, 60, IHooks(at));
        manager.initialize(key, 2 ** 96); // the curve never runs; any valid price will do

        // inventory: 100 HYPE and 10,000 USDC
        (bool ok,) = at.call{value: 100 ether}("");
        require(ok, "fund");
        usdc.mint(at, 10_000e6);
        usdc.mint(swapper, 50_000e6);
        bytes32 marketId = _market(manager, usdc, lpRouter);
        _feePool(manager, usdc, lpRouter);
        vm.stopBroadcast();

        vm.startBroadcast(SWAPPER_PK);
        usdc.approve(address(swapRouter), type(uint256).max);
        usdc.approve(address(lpRouter), type(uint256).max);
        vm.stopBroadcast();

        _write(address(manager), address(usdc), address(swapRouter), address(lpRouter), at, marketId);
        string memory j = "demo";
        j.serialize("feePoolId", feePoolId);
        j.serialize("refKeeper", vm.addr(REF_PK));
        vm.writeJson(j.serialize("feeHook", feeHook), "demo/deployment.json");
    }

    /// The DirectionalFee hook (30 bp base and floor, 1x the distance toward the reference, at most
    /// 300 bp) on a native-HYPE / USDC pool at the market's price, with the same depth.
    function _feePool(PoolManager manager, MockERC20 usdc, PoolModifyLiquidityTest lpRouter) internal {
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory args = abi.encode(
            manager,
            vm.addr(OWNER_PK),
            vm.addr(REF_PK),
            uint24(3_000),
            uint24(3_000),
            uint24(100),
            uint24(30_000),
            uint32(vm.envOr("MAX_AGE", uint256(60)))
        );
        (address at, bytes32 salt) =
            HookMiner.find(CREATE2_DEPLOYER, flags, abi.encodePacked(type(DirectionalFee).creationCode, args), "");
        (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, type(DirectionalFee).creationCode, args));
        require(ok && at.code.length > 0, "fee hook address");
        PoolKey memory key = PoolKey(
            Currency.wrap(address(0)), Currency.wrap(address(usdc)), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(at)
        );
        uint160 sqrtP = uint160(vm.envOr("MARKET_SQRT_PRICE_X96", uint256(662870000000000000000000)));
        manager.initialize(key, sqrtP);
        int24 tick = TickMath.getTickAtSqrtPrice(sqrtP) / 60 * 60;
        lpRouter.modifyLiquidity{value: 2_000 ether}(
            key, ModifyLiquidityParams(tick - 1020, tick + 1020, 2.4e17, bytes32(0)), ""
        );
        (feeHook, feePoolId) = (at, PoolId.unwrap(key.toId()));
    }

    /// A plain 0.3% pool (no hook) with about $100 of depth per bp within ±10% of its price.
    function _market(PoolManager manager, MockERC20 usdc, PoolModifyLiquidityTest lpRouter) internal returns (bytes32) {
        uint160 sqrtP = uint160(vm.envOr("MARKET_SQRT_PRICE_X96", uint256(662870000000000000000000)));
        PoolKey memory mk =
            PoolKey(Currency.wrap(address(0)), Currency.wrap(address(usdc)), 3000, 60, IHooks(address(0)));
        manager.initialize(mk, sqrtP);
        int24 tick = TickMath.getTickAtSqrtPrice(sqrtP) / 60 * 60;
        usdc.mint(vm.addr(OWNER_PK), 1_000_000e6);
        usdc.approve(address(lpRouter), type(uint256).max);
        lpRouter.modifyLiquidity{value: 2_000 ether}(
            mk, ModifyLiquidityParams(tick - 1020, tick + 1020, 2.4e17, bytes32(0)), ""
        );
        return PoolId.unwrap(mk.toId());
    }

    function _write(address manager, address usdc, address swapRouter, address lpRouter, address hook, bytes32 marketId)
        internal
    {
        string memory j = "demo";
        j.serialize("manager", manager);
        j.serialize("usdc", usdc);
        j.serialize("marketPoolId", marketId);
        j.serialize("swapRouter", swapRouter);
        j.serialize("lpRouter", lpRouter);
        j.serialize("owner", vm.addr(OWNER_PK));
        j.serialize("quoter", vm.addr(QUOTER_PK));
        j.serialize("swapper", vm.addr(SWAPPER_PK));
        vm.writeJson(j.serialize("hook", hook), "demo/deployment.json");
    }
}
