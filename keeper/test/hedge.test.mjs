import { test } from "node:test";
import assert from "node:assert/strict";
import { targetPosition, hedgeOrder, formatPx } from "../src/hedge.mjs";

test("target: short what the hook holds above target, including HYPE in transit", () => {
  assert.equal(targetPosition({ hookHype: 130, inTransitHype: 20, targetHype: 100 }), -50);
  assert.equal(targetPosition({ hookHype: 90, targetHype: 100 }), 10);
});

test("order: rounds toward zero to the size step and skips dust", () => {
  assert.deepEqual(hedgeOrder({ target: -2.3456, position: 0, px: 72 }), { size: -2.34, side: "sell" });
  assert.deepEqual(hedgeOrder({ target: -2, position: -3, px: 72 }), { size: 1, side: "buy" });
  assert.equal(hedgeOrder({ target: -0.5, position: 0, px: 72 }), null, "$36 is under the $50 minimum");
  assert.equal(hedgeOrder({ target: -10, position: -10, px: 72 }), null);
});

test("formatPx: 5 significant figures, at most 4 decimals for HYPE", () => {
  assert.equal(formatPx(71.23456), "71.235");
  assert.equal(formatPx(71.2), "71.2");
  assert.equal(formatPx(0.0123456), "0.0123");
  assert.equal(formatPx(123456.7), "123460");
});

test("order: non-finite inputs throw instead of returning no order", () => {
  assert.throws(() => hedgeOrder({ target: NaN, position: 0, px: 72 }), /not finite/);
  assert.throws(() => hedgeOrder({ target: -2, position: 0, px: undefined }), /not finite/);
  assert.throws(() => hedgeOrder({ target: -2, position: 0, px: 0 }), /not finite/);
});
