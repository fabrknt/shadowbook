// Elysium side: read the market pools and the hook, post quotes, watch fills.
import { createPublicClient, createWalletClient, http, defineChain, parseAbi, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { priceFromSqrt, depthUsdPerBp, midToRaw, rawToMid, poolId, poolStateSlot } from "./units.mjs";

export const HOOK_ABI = parseAbi([
  "function quote() view returns (uint128 mid, uint16 bidBps, uint16 askBps, uint64 updatedAt, uint32 seq)",
  "function minMid() view returns (uint128)",
  "function maxMid() view returns (uint128)",
  "function maxAge() view returns (uint32)",
  "function paused() view returns (bool)",
  "function poolId() view returns (bytes32)",
  "function quoter() view returns (address)",
  "function inventory(address currency) view returns (uint256)",
  "function used() view returns (uint256)",
  "function notionalCap() view returns (uint192)",
  "function setQuote(uint128 mid, uint16 bidBps, uint16 askBps, uint64 asOf, uint32 seq)",
  "event Filled(bool zeroForOne, uint256 amountIn, uint256 amountOut, uint256 notional1)",
]);
// slot0 layouts differ between v3 forks; all start with sqrtPriceX96, so decode only that word
const V3_ABI = parseAbi(["function slot0() view returns (uint160)", "function liquidity() view returns (uint128)"]);
const PM_ABI = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

export class Elysium {
  /// cfg: { rpc, chainId, hook, hookPool: { currency0, currency1, fee, tickSpacing }, decHype, decUsd,
  ///        pools: [{ name, kind: "v3"|"v4", address | manager+poolId, hypeIsToken0, decHype, decUsd }] }
  constructor(cfg, quoterKey) {
    this.cfg = cfg;
    const chain = defineChain({
      id: cfg.chainId, name: "elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      rpcUrls: { default: { http: [cfg.rpc] } },
      contracts: cfg.multicall3 ? { multicall3: { address: cfg.multicall3 } } : undefined,
    });
    // The public RPC rate-limits bursts. With Multicall3 every read in a tick goes out as one call.
    const transport = http(cfg.rpc, { retryCount: 5, retryDelay: 300 });
    // Elysium makes a block every 100 ms; viem's default 4 s receipt polling would age every quote
    this.pub = createPublicClient({ chain, transport, pollingInterval: 250, batch: cfg.multicall3 ? { multicall: { wait: 0 } } : undefined });
    if (quoterKey) this.wallet = createWalletClient({ chain, transport: http(cfg.rpc), account: privateKeyToAccount(quoterKey) });
    this.hook = getAddress(cfg.hook);
    this.units = { decHype: cfg.decHype ?? 18, decUsd: cfg.decUsd ?? 6 };
    this.currency0 = cfg.hookPool.currency0;
    this.currency1 = cfg.hookPool.currency1;
    this.lastBlock = null;
    // Observe mode: no hook deployed yet. Read the market only and report what would be quoted.
    this.observe = BigInt(this.hook) === 0n;
  }

  /// Refuse to run against the wrong hook or with the wrong key.
  async verify() {
    if (this.observe) return;
    const want = poolId({ ...this.cfg.hookPool, hooks: this.hook });
    const [id, quoter] = await Promise.all([this.read("poolId"), this.read("quoter")]);
    if (id.toLowerCase() !== want.toLowerCase()) throw new Error(`hook serves pool ${id}, config describes ${want}`);
    if (this.wallet && getAddress(quoter) !== this.wallet.account.address)
      throw new Error(`hook quoter is ${quoter}, key is ${this.wallet.account.address}`);
    if (BigInt(this.currency0) !== 0n) throw new Error("keeper assumes the hook pool's token0 is native HYPE");
  }

  read(functionName, args = []) {
    return this.pub.readContract({ address: this.hook, abi: HOOK_ABI, functionName, args });
  }

  async hookState() {
    if (this.observe) {
      const block = await this.pub.getBlock();
      const o = this.cfg.observe ?? {};
      return {
        quote: null, seq: 0, band: [0, Infinity], maxAge: 2, paused: false,
        hookHype: o.hookHype ?? 0, hookUsdc: o.hookUsdc ?? 0,
        blockTime: Number(block.timestamp), blockNumber: block.number,
      };
    }
    const [q, minMid, maxMid, maxAge, paused, inv0, inv1, block] = await Promise.all([
      this.read("quote"), this.read("minMid"), this.read("maxMid"), this.read("maxAge"), this.read("paused"),
      this.read("inventory", [this.currency0]), this.read("inventory", [this.currency1]), this.pub.getBlock(),
    ]);
    const [mid, bidBps, askBps, updatedAt, seq] = q;
    return {
      quote: mid ? { mid: rawToMid(mid, this.units), bidBps, askBps, updatedAt: Number(updatedAt), seq } : null,
      seq,
      band: [rawToMid(minMid, this.units), rawToMid(maxMid, this.units)],
      maxAge: Number(maxAge),
      paused,
      hookHype: Number(inv0) / 10 ** this.units.decHype,
      hookUsdc: Number(inv1) / 10 ** this.units.decUsd,
      blockTime: Number(block.timestamp),
      blockNumber: block.number,
    };
  }

  /// [{ name, price (USD per HYPE), depth (USD per bp) }] for the configured market pools.
  async readPools() {
    return Promise.all(
      this.cfg.pools.map(async (p) => {
        try {
          let sqrtP, L;
          if (p.kind === "v3") {
            const [s0, liq] = await Promise.all([
              this.pub.readContract({ address: p.address, abi: V3_ABI, functionName: "slot0" }),
              this.pub.readContract({ address: p.address, abi: V3_ABI, functionName: "liquidity" }),
            ]);
            [sqrtP, L] = [s0, liq];
          } else {
            const [w0, w3] = await Promise.all([
              this.pub.readContract({ address: p.manager, abi: PM_ABI, functionName: "extsload", args: [poolStateSlot(p.poolId)] }),
              this.pub.readContract({ address: p.manager, abi: PM_ABI, functionName: "extsload", args: [poolStateSlot(p.poolId, 3n)] }),
            ]);
            sqrtP = BigInt(w0) & ((1n << 160n) - 1n);
            L = BigInt(w3) & ((1n << 128n) - 1n);
          }
          return { name: p.name, price: priceFromSqrt(sqrtP, p), depth: depthUsdPerBp(L, sqrtP, p) };
        } catch (e) {
          return { name: p.name, price: null, depth: 0, error: e.shortMessage ?? e.message };
        }
      }),
    );
  }

  /// `asOf`: chain time of the reads behind the quote. The hook ages the quote from it and refuses
  /// it once older than maxAge, so a transaction that lands late cannot post an old price. `seq`
  /// must exceed the live quote's, so a late one cannot overwrite a newer one either.
  async postQuote({ mid, bidBps, askBps }, asOf, seq) {
    if (this.observe) throw new Error("observe mode: no hook to quote");
    const hash = await this.wallet.writeContract({
      address: this.hook, abi: HOOK_ABI, functionName: "setQuote", args: [midToRaw(mid, this.units), bidBps, askBps, BigInt(asOf), seq],
    });
    const r = await this.pub.waitForTransactionReceipt({ hash, timeout: 5_000 });
    if (r.status !== "success") throw new Error(`setQuote reverted (${hash})`);
    return hash;
  }

  /// Filled events since the last call, as { hypeIn (signed: + hook received HYPE), usdc, txHash }.
  async newFills(toBlock) {
    if (this.observe) return [];
    if (this.lastBlock === null) {
      this.lastBlock = toBlock;
      return [];
    }
    if (toBlock <= this.lastBlock) return [];
    const logs = await this.pub.getContractEvents({
      address: this.hook, abi: HOOK_ABI, eventName: "Filled", fromBlock: this.lastBlock + 1n, toBlock,
    });
    this.lastBlock = toBlock;
    const h = 10 ** this.units.decHype, u = 10 ** this.units.decUsd;
    return logs.map(({ args: a, transactionHash }) => ({
      hypeIn: a.zeroForOne ? Number(a.amountIn) / h : -Number(a.amountOut) / h,
      usdc: Number(a.notional1) / u,
      txHash: transactionHash,
    }));
  }
}

export const FEE_HOOK_ABI = parseAbi([
  "function ref() view returns (uint160 sqrtPriceX96, uint64 updatedAt, uint32 seq)",
  "function maxAge() view returns (uint32)",
  "function poolId() view returns (bytes32)",
  "function keeper() view returns (address)",
  "function poolManager() view returns (address)",
  "function setRef(uint160 sqrtPriceX96, uint64 asOf, uint32 seq)",
]);

/// The DirectionalFee hook: read its reference, push a new one. Shares the RPC setup with Elysium.
export class FeeHook {
  /// cfg: the elysium config plus feeHook: { address, pool: { currency0, currency1, fee, tickSpacing },
  ///      hypeIsToken0, decHype, decUsd }
  constructor(ely, cfg, keeperKey) {
    this.pub = ely.pub;
    this.cfg = cfg.feeHook;
    this.marketPools = cfg.pools ?? [];
    this.address = getAddress(this.cfg.address);
    // Observe mode: no fee hook deployed yet. Compute E and report what would be pushed.
    this.observe = BigInt(this.address) === 0n;
    this.units = { hypeIsToken0: this.cfg.hypeIsToken0, decHype: this.cfg.decHype ?? 18, decUsd: this.cfg.decUsd ?? 6 };
    if (keeperKey) {
      const chain = ely.pub.chain;
      this.wallet = createWalletClient({ chain, transport: http(cfg.rpc), account: privateKeyToAccount(keeperKey) });
    }
  }

  read(functionName, args = []) {
    return this.pub.readContract({ address: this.address, abi: FEE_HOOK_ABI, functionName, args });
  }

  /// Refuse to run against the wrong hook, with the wrong key, with a token order or decimals that
  /// would post the reciprocal or a scaled price, or with the hook's own pool among the market
  /// pools (it would feed its own reference).
  async verify() {
    const { pool } = this.cfg, native = BigInt(pool.currency0) === 0n;
    if (this.units.hypeIsToken0 !== native)
      throw new Error(`feeHook.hypeIsToken0 is ${this.units.hypeIsToken0} but currency0 is ${native ? "native HYPE" : pool.currency0}`);
    if (this.observe) return;
    const want = poolId({ ...pool, hooks: this.address });
    const [id, keeper, manager] = await Promise.all([this.read("poolId"), this.read("keeper"), this.read("poolManager")]);
    if (id.toLowerCase() !== want.toLowerCase()) throw new Error(`fee hook serves pool ${id}, config describes ${want}`);
    if (this.wallet && getAddress(keeper) !== this.wallet.account.address)
      throw new Error(`fee hook keeper is ${keeper}, key is ${this.wallet.account.address}`);
    const own = this.marketPools.find((p) => p.kind === "v4" && getAddress(p.manager) === getAddress(manager) && p.poolId.toLowerCase() === id.toLowerCase());
    if (own) throw new Error(`market pool "${own.name}" is the fee hook's own pool: it would feed its own reference`);
    const usd = this.units.hypeIsToken0 ? pool.currency1 : pool.currency0;
    const dec = await this.pub.readContract({ address: usd, abi: parseAbi(["function decimals() view returns (uint8)"]), functionName: "decimals" });
    if (Number(dec) !== this.units.decUsd) throw new Error(`USD token has ${dec} decimals, config says ${this.units.decUsd}`);
  }

  /// { ref: { usd, sqrtPriceX96, updatedAt, seq } | null, maxAge, blockTime }
  async state() {
    if (this.observe) return { ref: null, seq: 0, maxAge: this.cfg.observeMaxAge ?? 60, blockTime: Number((await this.pub.getBlock()).timestamp) };
    const [[sqrtPriceX96, updatedAt, seq], maxAge, block] = await Promise.all([this.read("ref"), this.read("maxAge"), this.pub.getBlock()]);
    return {
      ref: updatedAt ? { usd: priceFromSqrt(sqrtPriceX96, this.units), sqrtPriceX96, updatedAt: Number(updatedAt), seq: Number(seq) } : null,
      seq: Number(seq), maxAge: Number(maxAge), blockTime: Number(block.timestamp),
    };
  }

  /// `asOf`: chain time of the reads behind E; the hook ages the reference from it and refuses it
  /// once older than maxAge. `seq` must exceed the live one's.
  async postRef(sqrtPriceX96, asOf, seq) {
    if (this.observe) throw new Error("observe mode: no fee hook to update");
    const hash = await this.wallet.writeContract({
      address: this.address, abi: FEE_HOOK_ABI, functionName: "setRef", args: [sqrtPriceX96, BigInt(asOf), seq],
    });
    const r = await this.pub.waitForTransactionReceipt({ hash, timeout: 5_000 });
    if (r.status !== "success") throw new Error(`setRef reverted (${hash})`);
    return hash;
  }
}
