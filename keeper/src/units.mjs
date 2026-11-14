// Unit conversions between pool state, human prices, and the hook's quote units.
import { encodeAbiParameters, keccak256, concat, pad, toHex } from "viem";

const Q96 = 2 ** 96;

/// USD per HYPE from a pool's sqrtPriceX96. sqrtPrice encodes token1 raw per token0 raw.
export function priceFromSqrt(sqrtPriceX96, { hypeIsToken0, decHype, decUsd }) {
  const raw = (Number(sqrtPriceX96) / Q96) ** 2;
  if (!raw) return null;
  return hypeIsToken0 ? raw * 10 ** (decHype - decUsd) : 10 ** (decHype - decUsd) / raw;
}

/// USD of the stable side needed to move the pool price by 1 bp at its current tick.
export function depthUsdPerBp(liquidity, sqrtPriceX96, { hypeIsToken0, decUsd }) {
  const L = Number(liquidity), s = Number(sqrtPriceX96) / Q96;
  if (!L || !s) return 0;
  const rawUsd = hypeIsToken0 ? L * s * 0.5e-4 : (L / s) * 0.5e-4; // dsqrtP/sqrtP = 0.5 bp
  return rawUsd / 10 ** decUsd;
}

/// The hook's mid: token1 raw per token0 raw * 1e36, for a pool whose token0 is HYPE.
export function midToRaw(usd, { decHype, decUsd }) {
  const e = 36 + decUsd - decHype - 8; // usd carried with 8 decimals
  const scaled = BigInt(Math.round(usd * 1e8));
  return e >= 0 ? scaled * 10n ** BigInt(e) : scaled / 10n ** BigInt(-e);
}

export function rawToMid(raw, { decHype, decUsd }) {
  const e = 36 + decUsd - decHype - 8;
  const scaled = e >= 0 ? raw / 10n ** BigInt(e) : raw * 10n ** BigInt(-e);
  return Number(scaled) / 1e8;
}

/// v4 PoolId = keccak256(abi.encode(PoolKey)).
export function poolId({ currency0, currency1, fee, tickSpacing, hooks }) {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [currency0, currency1, fee, tickSpacing, hooks],
    ),
  );
}

/// Storage slot of PoolManager.pools[id] (StateLibrary: POOLS_SLOT = 6), and an offset from it.
export function poolStateSlot(id, offset = 0n) {
  const base = BigInt(keccak256(concat([id, pad(toHex(6), { size: 32 })])));
  return pad(toHex(base + BigInt(offset)), { size: 32 });
}

export const bps = (a, b) => (a / b - 1) * 1e4;
