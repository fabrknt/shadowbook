// End to end on anvil: the real hook, a market pool standing in for Elysium's HYPE/USDC pools,
// and the keeper in paper mode with a fixed HyperCore price. Needs anvil and forge on PATH.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, defineChain, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Elysium } from "../src/elysium.mjs";
import { StaticFeed, PaperHedger } from "../src/hl.mjs";
import { Keeper } from "../src/keeper.mjs";
import { CLOSED } from "../src/pricing.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = 8547, RPC = `http://127.0.0.1:${PORT}`;
const QUOTER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const SWAPPER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const NATIVE = "0x0000000000000000000000000000000000000000";
const MARKET_SQRT = "662870000000000000000000"; // about $70.00
const HL_MID = 71.0; // HyperCore 141 bp above the market pool: the discount regime

const SWAP_ABI = parseAbi([
  "function swap((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, (bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96) params, (bool takeClaims, bool settleUsingBurn) settings, bytes hookData) payable returns (int256)",
]);
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const swapper = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(SWAPPER_KEY) });

let anvil, dep, cfg, logs;

before(async () => {
  // mine every second like a live chain, so the latest block's time is current (quotes carry it as asOf)
  anvil = spawn("anvil", ["--disable-code-size-limit", "--silent", "--block-time", "1", "--port", String(PORT)], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try { await pub.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  execFileSync("forge", ["script", "script/Demo.s.sol", "--rpc-url", RPC, "--broadcast", "--disable-code-size-limit"], {
    cwd: root, env: { ...process.env, MAX_AGE: "5", MARKET_SQRT_PRICE_X96: MARKET_SQRT }, stdio: "ignore",
  });
  dep = JSON.parse(fs.readFileSync(path.join(root, "demo/deployment.json")));
  cfg = {
    rpc: RPC, chainId: 31337, hook: dep.hook,
    hookPool: { currency0: NATIVE, currency1: dep.usdc, fee: 0, tickSpacing: 60 },
    pools: [{ name: "market 0.3%", kind: "v4", manager: dep.manager, poolId: dep.marketPoolId, hypeIsToken0: true, decHype: 18, decUsd: 6 }],
  };
});
after(() => anvil?.kill());

function keeper({ feed = new StaticFeed(HL_MID), hedger = new PaperHedger(), keeperCfg = {} } = {}) {
  logs = [];
  return new Keeper({
    elysium: new Elysium(cfg, QUOTER_KEY), feed, hedger, mode: "paper",
    cfg: { targetHype: 100, minLocalDepthUsdPerBp: 50, ...keeperCfg }, log: (l) => logs.push(JSON.parse(l)), // market pool: ~$100/bp
  });
}
const hookKey = () => ({ currency0: NATIVE, currency1: dep.usdc, fee: 0, tickSpacing: 60, hooks: dep.hook });
const sellHype = (amount) =>
  swapper.writeContract({
    address: dep.swapRouter, abi: SWAP_ABI, functionName: "swap", value: amount,
    args: [hookKey(), { zeroForOne: true, amountSpecified: -amount, sqrtPriceLimitX96: 4295128740n }, { takeClaims: false, settleUsingBurn: false }, "0x"],
  });
const buyHype = (usdc) =>
  pub.simulateContract({
    account: swapper.account, address: dep.swapRouter, abi: SWAP_ABI, functionName: "swap",
    args: [hookKey(), { zeroForOne: false, amountSpecified: -usdc, sqrtPriceLimitX96: 1461446703485210103287273052203988822378723970341n }, { takeClaims: false, settleUsingBurn: false }, "0x"],
  });

test("keeper refuses a key that is not the hook's quoter", async () => {
  const e = new Elysium(cfg, SWAPPER_KEY);
  await assert.rejects(e.verify(), /quoter/);
});

test("discount: quotes the market pool's price, bid only, and hedges fills", async () => {
  const k = keeper();
  const hedger = k.hedger;
  await k.start();

  const t1 = await k.tick();
  assert.equal(t1.quote.regime, "discount");
  assert.ok(t1.posted?.startsWith("0x"), "posted a quote");
  const st = await k.ely.hookState();
  assert.ok(Math.abs(st.quote.mid - 70) < 0.05, `mid ${st.quote.mid} follows the market pool, not HyperCore's ${HL_MID}`);
  assert.equal(st.quote.bidBps, 5);
  assert.equal(st.quote.askBps, CLOSED);

  const t2 = await k.tick();
  assert.equal(t2.posted, null, "no repost when nothing moved");

  // a seller hits the hook's bid; the keeper sees the fill and shorts the same HYPE on HyperCore
  await pub.waitForTransactionReceipt({ hash: await sellHype(parseEther("2")) });
  const t3 = await k.tick();
  assert.equal(t3.fills.length, 1);
  assert.equal(t3.fills[0].hypeIn, 2);
  assert.equal(t3.hedge.size, -2);
  assert.equal(await hedger.position(), -2);

  // the ask is closed: nobody can buy HYPE back from the hook
  await assert.rejects(buyHype(100_000_000n), /SideClosed|reverted/);
});

test("stale HyperCore feed: stops quoting and lets the quote expire", async () => {
  const feed = new StaticFeed(HL_MID);
  const k = keeper({ feed });
  await k.start();
  feed.at = Date.now() - 60_000;
  const t = await k.tick();
  assert.equal(t.skip, "HyperCore feed stale");
  assert.equal(t.posted, null);
});

test("repeated hedge failures halt and close both sides on-chain", async () => {
  const broken = { init: async () => {}, position: async () => { throw new Error("HL down"); }, order: async () => {} };
  const k = keeper({ hedger: broken, keeperCfg: { maxHedgeErrors: 2 } });
  await k.start();
  await k.tick();
  await k.tick();
  assert.match(k.halted, /hedge failed 2 times/);
  const st = await k.ely.hookState();
  assert.equal(st.quote.bidBps, CLOSED);
  assert.equal(st.quote.askBps, CLOSED);
  const t = await k.tick();
  assert.match(t.skip, /halted/);
  assert.ok(logs.some((l) => l.event === "halt"));
});

test("premium: HyperCore below Elysium -> ask only", async () => {
  const k = keeper({ feed: new StaticFeed(69.0) });
  await k.start();
  const t = await k.tick();
  assert.equal(t.quote.regime, "premium");
  const st = await k.ely.hookState();
  assert.equal(st.quote.bidBps, CLOSED);
  assert.equal(st.quote.askBps, 5);
});
