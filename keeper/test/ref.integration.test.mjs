// End to end on anvil: the DirectionalFee hook on a pool next to a market pool, and the reference
// keeper pushing E from a fixed HyperCore price. Needs anvil and forge on PATH.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, defineChain, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Elysium, FeeHook } from "../src/elysium.mjs";
import { StaticFeed } from "../src/hl.mjs";
import { RefKeeper } from "../src/refkeeper.mjs";
import { priceFromSqrt } from "../src/units.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 8548, RPC = `http://127.0.0.1:${PORT}`;
const REF_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const QUOTER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const SWAPPER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const NATIVE = "0x0000000000000000000000000000000000000000";
const DYNAMIC = 0x800000;
const U = { hypeIsToken0: true, decHype: 18, decUsd: 6 };

const ABI = parseAbi([
  "function getFee((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key) view returns (uint24 zeroForOne, uint24 oneForZero)",
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) settings, bytes hookData) payable returns (int256)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
]);
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const swapper = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(SWAPPER_KEY) });

let anvil, dep, cfg;

before(async () => {
  anvil = spawn("anvil", ["--disable-code-size-limit", "--silent", "--block-time", "1", "--port", String(PORT)], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  execFileSync("forge", ["script", "script/Demo.s.sol", "--rpc-url", RPC, "--broadcast", "--disable-code-size-limit"], {
    cwd: root, env: { ...process.env, MAX_AGE: "60" }, stdio: "ignore",
  });
  dep = JSON.parse(fs.readFileSync(path.join(root, "demo/deployment.json")));
  cfg = {
    rpc: RPC, chainId: 31337, hook: NATIVE, hookPool: { currency0: NATIVE, currency1: dep.usdc, fee: 0, tickSpacing: 60 },
    pools: [{ name: "market 0.3%", kind: "v4", manager: dep.manager, poolId: dep.marketPoolId, ...U }],
    feeHook: { address: dep.feeHook, pool: { currency0: NATIVE, currency1: dep.usdc, fee: DYNAMIC, tickSpacing: 60 }, ...U },
  };
});
after(() => anvil?.kill());

const feeKey = () => ({ currency0: NATIVE, currency1: dep.usdc, fee: DYNAMIC, tickSpacing: 60, hooks: dep.feeHook });
const getFee = () => pub.readContract({ address: dep.feeHook, abi: ABI, functionName: "getFee", args: [feeKey()] });

function refKeeper(feed, key = REF_KEY, c = cfg) {
  const logs = [];
  const ely = new Elysium(c);
  const k = new RefKeeper({
    elysium: ely, hook: new FeeHook(ely, c, key), feed, mode: "live",
    statePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ref-e2e-")), "ref-state.json"),
    cfg: { minSamples: 3, minSpanSec: 2, minLocalDepthUsdPerBp: 50 }, log: (l) => logs.push(JSON.parse(l)),
  });
  return { k, logs };
}
const waitBlock = async () => {
  const b = await pub.getBlockNumber();
  while ((await pub.getBlockNumber()) === b) await new Promise((r) => setTimeout(r, 100));
};

test("refuses a key that is not the fee hook's keeper", async () => {
  const { k } = refKeeper(new StaticFeed(71), QUOTER_KEY);
  await assert.rejects(k.start(), /keeper is/);
});

test("refuses the hook's own pool among the market pools, and a token order that would invert the price", async () => {
  const own = { name: "itself", kind: "v4", manager: dep.manager, poolId: dep.feePoolId, ...U };
  await assert.rejects(refKeeper(new StaticFeed(71), REF_KEY, { ...cfg, pools: [...cfg.pools, own] }).k.start(), /own pool/);
  const flipped = { ...cfg, feeHook: { ...cfg.feeHook, hypeIsToken0: false } };
  await assert.rejects(refKeeper(new StaticFeed(71), REF_KEY, flipped).k.start(), /hypeIsToken0/);
});

test("refuses a config whose pool is not the hook's, or whose USD decimals are wrong", async () => {
  const otherPool = { ...cfg, feeHook: { ...cfg.feeHook, pool: { ...cfg.feeHook.pool, tickSpacing: 120 } } };
  await assert.rejects(refKeeper(new StaticFeed(71), REF_KEY, otherPool).k.start(), /serves pool/);
  const decimals = { ...cfg, feeHook: { ...cfg.feeHook, decUsd: 18 } };
  await assert.rejects(refKeeper(new StaticFeed(71), REF_KEY, decimals).k.start(), /decimals/);
});

test("pushes E and the pool charges by direction against it", async () => {
  const feed = new StaticFeed(71); // HyperCore 1.4% above the market pool at about $70
  const fresh = setInterval(() => feed.touch(), 500); // a fixed price stays "fresh", as in bin/
  const { k, logs } = refKeeper(feed);
  await k.start();
  try {
    let [down, up] = await getFee();
    assert.equal(down, 3_000);
    assert.equal(up, 3_000, "no reference yet: base both ways");

    for (let i = 0; i < 4; i++) { await k.tick(); await waitBlock(); }
    const ref = logs.find((l) => l.event === "ref");
    assert.ok(ref, `posted a reference: ${JSON.stringify(logs)}`);
    const st = await new FeeHook(new Elysium(cfg), cfg).state();
    assert.ok(Math.abs(st.ref.usd / ref.usd - 1) < 1e-6, "on-chain reference matches E");
    assert.ok(Math.abs(st.ref.usd / 70 - 1) < 2e-3, "E = HL 71 x (market 70 / HL 71) = the market price");

    // HyperCore up 1%: E moves up 1% at the same offset; buying HYPE moves the pool toward it
    feed.set(71.71);
    for (let i = 0; i < 2; i++) { await k.tick(); await waitBlock(); }
    [down, up] = await getFee();
    assert.equal(down, 3_000, "selling HYPE moves away: base");
    assert.ok(up >= 9_500 && up <= 10_500, `buying HYPE pays about 1x the 1% distance, got ${up}`);

    const hash = await swapper.writeContract({
      address: dep.swapRouter, abi: ABI, functionName: "swap",
      args: [feeKey(), { zeroForOne: false, amountSpecified: -100_000_000n, sqrtPriceLimitX96: 1461446703485210103287273052203988822378723970341n }, { takeClaims: false, settleUsingBurn: false }, "0x"],
    });
    const r = await pub.waitForTransactionReceipt({ hash });
    const [ev] = parseEventLogs({ abi: ABI, eventName: "Swap", logs: r.logs });
    assert.equal(ev.args.fee, up, "the swap paid getFee's quote");
    assert.ok(priceFromSqrt(ev.args.sqrtPriceX96, U) > 70, "price moved up toward E");
  } finally {
    clearInterval(fresh);
    await k.stop();
  }
});
