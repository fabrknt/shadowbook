import { test } from "node:test";
import assert from "node:assert/strict";
import { priceFromSqrt, depthUsdPerBp, midToRaw, rawToMid, poolId, poolStateSlot } from "../src/units.mjs";

const Q96 = 2n ** 96n;
const sqrtOf = (raw) => BigInt(Math.round(Math.sqrt(raw) * 2 ** 96));
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a / b - 1) < tol, `${a} vs ${b}`);

test("price: HYPE as token0 (native HYPE / USDC)", () => {
  // $72 = 72e6 raw USDC per 1e18 raw HYPE
  near(priceFromSqrt(sqrtOf(72e6 / 1e18), { hypeIsToken0: true, decHype: 18, decUsd: 6 }), 72);
});

test("price: USDC as token0 (USDC / WHYPE, as in the v3 pools)", () => {
  near(priceFromSqrt(sqrtOf(1e18 / 72e6), { hypeIsToken0: false, decHype: 18, decUsd: 6 }), 72);
});

test("depth: a 1 bp move costs about depthUsdPerBp in both orientations", () => {
  const L = 2.4e17;
  const a = depthUsdPerBp(L, sqrtOf(70e6 / 1e18), { hypeIsToken0: true, decUsd: 6 });
  const b = depthUsdPerBp(L, sqrtOf(1e18 / 70e6), { hypeIsToken0: false, decUsd: 6 });
  near(a, b, 1e-9);
  // L * sqrt(P) * 0.5e-4 / 1e6 with sqrt(70e-12) = 8.3666e-6
  near(a, 2.4e17 * Math.sqrt(70e-12) * 0.5e-4 / 1e6, 1e-9);
});

test("mid units match the contract: $72 = 72e24 for 18 / 6 decimals", () => {
  assert.equal(midToRaw(72, { decHype: 18, decUsd: 6 }), 72n * 10n ** 24n);
  assert.equal(midToRaw(70.12345678, { decHype: 18, decUsd: 6 }), 7012345678n * 10n ** 16n);
  near(rawToMid(72n * 10n ** 24n, { decHype: 18, decUsd: 6 }), 72);
});

test("poolId and state slot match v4's layout", () => {
  const id = poolId({ currency0: "0x0000000000000000000000000000000000000000", currency1: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", fee: 0, tickSpacing: 400, hooks: "0x506f3dfba030abd60f1e5c9ac0815d67aff614c0" });
  // Elysium mainnet: the 0x506f hook pool (fee 0, tickSpacing 400, from its Initialize event)
  assert.equal(id, "0xf3ac4f8eedc7d6f26e56d6d41955216fe2a2530891a565e53db50e4b6d186573");
  assert.equal(BigInt(poolStateSlot(id, 3n)) - BigInt(poolStateSlot(id)), 3n);
});
