// Local demo backend: drives the Shadowbook hook on anvil for the demo page.
// Roles are anvil accounts 0 (owner), 1 (quoter), 2 (swapper), 3 (outsider).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, createWalletClient, http as rpc, decodeErrorResult, encodeFunctionData,
  parseEventLogs, formatUnits, parseUnits, defineChain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const abi = (n, f = n) => JSON.parse(fs.readFileSync(path.join(root, "out", `${f}.sol`, `${n}.json`))).abi;
const HOOK = abi("Shadowbook"), PM = abi("PoolManager"), SWAP = abi("PoolSwapTest"), LP = abi("PoolModifyLiquidityTest");
const ERC20 = abi("MockERC20");
const dep = JSON.parse(fs.readFileSync(path.join(here, "deployment.json")));

const RPC = process.env.RPC ?? "http://127.0.0.1:8545";
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: rpc(RPC) });
const keys = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  quoter: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  swapper: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  outsider: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
};
const wallet = Object.fromEntries(Object.entries(keys).map(([k, pk]) => [k, createWalletClient({ chain, transport: rpc(RPC), account: privateKeyToAccount(pk) })]));

const CLOSED = 65535;
const NATIVE = "0x0000000000000000000000000000000000000000";
const key = { currency0: NATIVE, currency1: dep.usdc, fee: 0, tickSpacing: 60, hooks: dep.hook };
const MIN_LIMIT = 4295128740n, MAX_LIMIT = 1461446703485210103287273052203988822378723970341n;
const SETTINGS = { takeClaims: false, settleUsingBurn: false };

// $ price <-> mid (token1 raw per token0 raw * 1e36): $1 = 1e6 / 1e18 * 1e36 = 1e24
const toMid = (usd) => BigInt(Math.round(usd * 1e4)) * 10n ** 20n;
const fromMid = (m) => Number(m / 10n ** 20n) / 1e4;
const usd = (x) => Number(formatUnits(x, 6));
const hype = (x) => Number(formatUnits(x, 18));

let MAX_AGE_HINT = 60;
let timeOffset = 0; // seconds added with evm_increaseTime
async function chainNow() {
  const b = await pub.getBlock();
  return Math.max(Number(b.timestamp), Math.floor(Date.now() / 1000) + timeOffset);
}

const read = (functionName, args = []) => pub.readContract({ address: dep.hook, abi: HOOK, functionName, args });

async function state() {
  const [q, minMid, maxMid, maxAge, cap, window, used, paused, invH, invU, owner, quoter, bound] = await Promise.all([
    read("quote"), read("minMid"), read("maxMid"), read("maxAge"), read("notionalCap"), read("capWindow"), read("used"),
    read("paused"), read("inventory", [NATIVE]), read("inventory", [dep.usdc]), read("owner"), read("quoter"), read("bound"),
  ]);
  const [claimH, claimU, realH, realU, swH, swU, now] = await Promise.all([
    pub.readContract({ address: dep.manager, abi: PM, functionName: "balanceOf", args: [dep.hook, 0n] }),
    pub.readContract({ address: dep.manager, abi: PM, functionName: "balanceOf", args: [dep.hook, BigInt(dep.usdc)] }),
    pub.getBalance({ address: dep.hook }),
    pub.readContract({ address: dep.usdc, abi: ERC20, functionName: "balanceOf", args: [dep.hook] }),
    pub.getBalance({ address: dep.swapper }),
    pub.readContract({ address: dep.usdc, abi: ERC20, functionName: "balanceOf", args: [dep.swapper] }),
    chainNow(),
  ]);
  MAX_AGE_HINT = Number(maxAge);
  const [mid, bidBps, askBps, updatedAt] = q;
  const age = updatedAt ? now - Number(updatedAt) : null;
  const side = (bps, sign) => (!mid || bps === CLOSED ? null : fromMid(mid) * (1 + (sign * bps) / 1e4));
  const bid = side(bidBps, -1), ask = side(askBps, 1);
  return {
    hook: dep.hook, flags: "0x" + (BigInt(dep.hook) & 0x3fffn).toString(16), owner, quoter, bound,
    quote: mid ? { mid: fromMid(mid), bidBps, askBps, bidClosed: bidBps === CLOSED, askClosed: askBps === CLOSED, age, bid, ask, live: age <= Number(maxAge) } : null,
    band: [fromMid(minMid), fromMid(maxMid)], maxAge: Number(maxAge), cap: usd(cap), window: Number(window), used: usd(used), paused,
    inventory: { hype: hype(invH), usdc: usd(invU), claimsHype: hype(claimH), claimsUsdc: usd(claimU), realHype: hype(realH), realUsdc: usd(realU) },
    swapper: { hype: hype(swH), usdc: usd(swU) },
  };
}

// ---------------------------------------------------------------- revert decoding
const WRAPPED = { type: "error", name: "WrappedError", inputs: [{ name: "target", type: "address" }, { name: "selector", type: "bytes4" }, { name: "reason", type: "bytes" }, { name: "details", type: "bytes" }] };
const ERRORS = [...HOOK, ...PM, WRAPPED].filter((x) => x.type === "error");
function revertData(e) {
  for (let c = e; c; c = c.cause) {
    if (typeof c.data === "string" && c.data.startsWith("0x")) return c.data;
    if (c.data?.data) return c.data.data;
    if (typeof c.raw === "string") return c.raw;
  }
  const m = /0x[0-9a-fA-F]{8,}/.exec(String(e?.details ?? e?.message ?? ""));
  return m?.[0];
}
function decode(data) {
  if (!data || data === "0x") return "reverted";
  try {
    const d = decodeErrorResult({ abi: ERRORS, data });
    if (d.errorName === "WrappedError") return decode(d.args[2]);
    const a = d.args ?? [];
    const why = {
      NoQuote: "no quote posted yet",
      StaleQuote: () => `quote is ${a[0]} s old (max ${MAX_AGE_HINT} s)`,
      OutOfBand: () => `mid $${fromMid(a[0]).toFixed(2)} is outside the owner's band`,
      BudgetExceeded: () => `$${usd(a[0]).toFixed(0)} used + $${usd(a[1]).toFixed(0)} requested > $${usd(a[2]).toFixed(0)} cap per window`,
      Paused: "hook is paused",
      NotQuoter: "only the quoter can post quotes",
      NotOwner: "only the owner can do this",
      NoExternalLiquidity: "outside liquidity is refused",
      AlreadyBound: "this hook already serves a pool",
      ZeroOutput: "output rounds to zero",
      SideClosed: () => (a[0] ? "the bid is closed: the hook is not buying HYPE" : "the ask is closed: the hook is not selling HYPE"),
    }[d.errorName];
    const text = typeof why === "function" ? why() : why;
    return text ? `${d.errorName}: ${text}` : d.errorName;
  } catch {
    return `reverted (${data.slice(0, 10)})`;
  }
}

// Simulate, then send; a revert comes back as the hook's error name.
async function send(role, { address, abi: a, functionName, args = [], value = 0n }) {
  const account = wallet[role].account;
  const data = encodeFunctionData({ abi: a, functionName, args });
  try {
    await pub.call({ account, to: address, data, value });
  } catch (e) {
    return { ok: false, error: decode(revertData(e)) };
  }
  const hash = await wallet[role].sendTransaction({ to: address, data, value, gas: 3_000_000n });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") return { ok: false, error: "reverted", tx: hash };
  return { ok: true, tx: hash, receipt: r };
}

// The quote's observation time: mine a block first so the chain clock is current (anvil only
// mines on transactions here), then use that block's time.
async function asOf() {
  await rpcCall("evm_mine", []);
  return (await pub.getBlock()).timestamp;
}

const nextSeq = async () => (await read("quote"))[4] + 1;

async function rpcCall(method, params) {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await res.json()).result;
}

async function hlMid() {
  try {
    const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }) });
    const j = await r.json();
    return { mid: Number(j.HYPE), source: "HyperCore (live)" };
  } catch {
    return { mid: 72.0, source: "fallback" };
  }
}

// ---------------------------------------------------------------- actions
const actions = {
  async quote({ usd: price, bidBps, askBps }) {
    const b = bidBps ?? CLOSED, a = askBps ?? CLOSED;
    const r = await send("quoter", { address: dep.hook, abi: HOOK, functionName: "setQuote", args: [toMid(price), b, a, await asOf(), await nextSeq()] });
    const sideText = (bps, name) => (bps === CLOSED ? `${name} closed` : `${name} −${bps} bp`.replace("ask −", "ask +"));
    return r.ok ? { ...r, summary: `quoter posted mid $${price.toFixed(4)}, ${sideText(b, "bid")}, ${sideText(a, "ask")}` } : r;
  },
  async swap({ side, exact, amount }) {
    // side: "sell" = swapper sells HYPE (zeroForOne); "buy" = swapper buys HYPE
    const zeroForOne = side === "sell";
    const exactIn = exact === "in";
    const inHype = zeroForOne; // input token is HYPE when selling
    const specifiedIsHype = exactIn ? inHype : !inHype;
    const raw = specifiedIsHype ? parseUnits(String(amount), 18) : parseUnits(String(amount), 6);
    let value = 0n;
    if (zeroForOne) {
      if (exactIn) value = raw;
      else {
        const [mid, bidBps] = await read("quote");
        const bid = bidBps === CLOSED ? 0n : (mid * BigInt(10_000 - bidBps)) / 10_000n;
        value = bid ? (raw * 10n ** 36n + bid - 1n) / bid : 0n;
      }
    }
    const params = { zeroForOne, amountSpecified: exactIn ? -raw : raw, sqrtPriceLimitX96: zeroForOne ? MIN_LIMIT : MAX_LIMIT };
    const r = await send("swapper", { address: dep.swapRouter, abi: SWAP, functionName: "swap", args: [key, params, SETTINGS, "0x"], value });
    if (!r.ok) return r;
    const [f] = parseEventLogs({ abi: HOOK, logs: r.receipt.logs, eventName: "Filled" });
    const { amountIn, amountOut } = f.args;
    const hIn = zeroForOne ? hype(amountIn) : hype(amountOut), u = zeroForOne ? usd(amountOut) : usd(amountIn);
    const px = u / hIn;
    return {
      ok: true, tx: r.tx,
      summary: zeroForOne
        ? `swapper sold ${hIn.toFixed(4)} HYPE for ${u.toFixed(2)} USDC @ $${px.toFixed(4)} (exact ${exact})`
        : `swapper bought ${hIn.toFixed(4)} HYPE for ${u.toFixed(2)} USDC @ $${px.toFixed(4)} (exact ${exact})`,
      fill: { side, exact, hype: hIn, usdc: u, price: px },
    };
  },
  async band({ min, max }) {
    const r = await send("owner", { address: dep.hook, abi: HOOK, functionName: "setBand", args: [toMid(min), toMid(max)] });
    return r.ok ? { ...r, summary: `owner set band $${min} – $${max}` } : r;
  },
  async pause({ on }) {
    const r = await send("owner", { address: dep.hook, abi: HOOK, functionName: "setPaused", args: [on] });
    return r.ok ? { ...r, summary: on ? "owner paused the hook" : "owner unpaused the hook" } : r;
  },
  async redeem() {
    const s = await state();
    const out = [];
    for (const [cur, amt, dec, name] of [[NATIVE, s.inventory.claimsHype, 18, "HYPE"], [dep.usdc, s.inventory.claimsUsdc, 6, "USDC"]]) {
      if (!amt) continue;
      const raw = await pub.readContract({ address: dep.manager, abi: PM, functionName: "balanceOf", args: [dep.hook, BigInt(cur)] });
      const r = await send("owner", { address: dep.hook, abi: HOOK, functionName: "redeem", args: [cur, dep.hook, raw] });
      if (!r.ok) return r;
      out.push(`${Number(formatUnits(raw, dec)).toFixed(dec === 6 ? 2 : 4)} ${name}`);
    }
    return { ok: true, summary: `owner redeemed claims to tokens: ${out.join(", ") || "nothing to redeem"}` };
  },
  async withdraw({ amount }) {
    const r = await send("owner", { address: dep.hook, abi: HOOK, functionName: "withdraw", args: [dep.usdc, dep.owner, parseUnits(String(amount), 6)] });
    return r.ok ? { ...r, summary: `owner withdrew ${amount} USDC` } : r;
  },
  async addLiquidity() {
    const params = { tickLower: -600, tickUpper: 600, liquidityDelta: 10n ** 18n, salt: "0x" + "0".repeat(64) };
    return send("swapper", { address: dep.lpRouter, abi: LP, functionName: "modifyLiquidity", args: [key, params, "0x"], value: 10n ** 18n });
  },
  async secondPool() {
    const k2 = { ...key, tickSpacing: 10 };
    return send("outsider", { address: dep.manager, abi: PM, functionName: "initialize", args: [k2, 2n ** 96n] });
  },
  async strangerQuote() {
    return send("outsider", { address: dep.hook, abi: HOOK, functionName: "setQuote", args: [toMid(1), 0, 0, await asOf(), await nextSeq()] });
  },
  async warp({ seconds }) {
    timeOffset += seconds;
    await rpcCall("evm_increaseTime", [seconds]);
    await rpcCall("evm_mine", []);
    return { ok: true, summary: `time advanced ${seconds} s` };
  },
};

// ---------------------------------------------------------------- http
const server = http.createServer(async (req, res) => {
  const json = (o, code = 200) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  try {
    const u = new URL(req.url, "http://x");
    const assets = { "/": "text/html", "/index.html": "text/html", "/app.js": "text/javascript", "/theme.css": "text/css" };
    if (assets[u.pathname]) {
      res.writeHead(200, { "content-type": `${assets[u.pathname]}; charset=utf-8` });
      return res.end(fs.readFileSync(path.join(here, u.pathname === "/" ? "index.html" : u.pathname.slice(1))));
    }
    if (req.url === "/api/state") return json(await state());
    if (req.url === "/api/hlmid") return json(await hlMid());
    const m = /^\/api\/do\/(\w+)$/.exec(req.url);
    if (m && req.method === "POST" && actions[m[1]]) {
      let body = "";
      for await (const c of req) body += c;
      const r = await actions[m[1]](body ? JSON.parse(body) : {});
      delete r.receipt;
      return json(r);
    }
    json({ error: "not found" }, 404);
  } catch (e) {
    json({ ok: false, error: String(e.shortMessage ?? e.message ?? e) }, 500);
  }
});
const PORT = Number(process.env.PORT ?? 5173);
server.listen(PORT, () => console.log(`demo on http://127.0.0.1:${PORT}`));
