import { test } from "node:test";
import assert from "node:assert/strict";
import { computeQuote, shouldPost, localPrice, CLOSED, DEFAULTS } from "../src/pricing.mjs";

const base = { hlMid: 72, hookHype: 100, hookUsdc: 10_000, band: [60, 90] };
const cfg = { ...DEFAULTS, targetHype: 100 };
const noEdge = { ...cfg, hedgeEdgeBps: 0 }; // isolate the skew rules from the HyperCore cap

test("discount: Elysium 140 bp under HyperCore -> buy only, at Elysium's price", () => {
  const q = computeQuote({ ...base, localMid: 72 * (1 - 0.014) }, cfg);
  assert.equal(q.regime, "discount");
  assert.equal(q.askBps, CLOSED);
  assert.equal(q.bidBps, 5);
  assert.ok(Math.abs(q.mid - 72 * 0.986) < 1e-9, "quotes the local price, not HyperCore's");
});

test("premium: Elysium above HyperCore -> sell only", () => {
  const q = computeQuote({ ...base, localMid: 72 * 1.005 }, cfg);
  assert.equal(q.regime, "premium");
  assert.equal(q.bidBps, CLOSED);
  assert.equal(q.askBps, 5);
});

test("two-sided: skew pushes inventory back to target", () => {
  const flat = computeQuote({ ...base, localMid: 72 }, noEdge);
  assert.deepEqual([flat.bidBps, flat.askBps], [5, 5]);
  const long = computeQuote({ ...base, hookHype: 200, localMid: 72 }, noEdge); // +100 HYPE = $7,200 -> 3.6 bp
  assert.ok(long.bidBps > 5 && long.askBps < 5, `long ${long.bidBps}/${long.askBps}`);
  const short = computeQuote({ ...base, hookHype: 20, localMid: 72 }, noEdge);
  assert.ok(short.bidBps < 5 && short.askBps > 5, `short ${short.bidBps}/${short.askBps}`);
  const huge = computeQuote({ ...base, hookHype: 10_000, localMid: 72 }, noEdge);
  assert.equal(huge.bidBps, 5 + cfg.maxSkewBps);
  assert.equal(huge.askBps, 0);
});

test("in-transit HYPE counts as inventory", () => {
  const q = computeQuote({ ...base, localMid: 72, hookHype: 100, inTransitHype: 100 }, noEdge);
  assert.ok(q.bidBps > q.askBps);
});

test("no open side ever crosses HyperCore's perp touch by less than the hedge edge", () => {
  // Codex r1: HL 100, Elysium +29.9 bp (still two-sided). A 5 bp bid would be 25 bp over HL.
  const at = { ...base, hlMid: 100, hlBid: 99.99, hlAsk: 100.01, localMid: 100.299, hookHype: 100, band: [1, 1e6] };
  const q = computeQuote(at, cfg);
  assert.equal(q.regime, "two-sided");
  const bid = q.mid * (1 - q.bidBps / 1e4), ask = q.mid * (1 + q.askBps / 1e4);
  assert.ok(bid <= 99.99 * (1 - 10 / 1e4) + 1e-9, `bid ${bid}`);
  assert.ok(ask >= 100.01 * (1 + 10 / 1e4) - 1e-9, `ask ${ask}`);
  // ...and with the skew pushing the bid to 0 bp
  const skewed = computeQuote({ ...at, hookHype: -10_000 }, cfg);
  assert.ok(skewed.mid * (1 - skewed.bidBps / 1e4) <= 99.99 * 0.999 + 1e-9);
  // the same holds for the ask when Elysium sits under HyperCore
  const under = computeQuote({ ...at, localMid: 99.75 }, cfg);
  assert.ok(under.mid * (1 + under.askBps / 1e4) >= 100.01 * 1.001 - 1e-9);
  // a bid that would have to sit 100% under mid closes instead
  const absurd = computeQuote({ ...at, localMid: 1e9, band: undefined }, { ...cfg, minEdgeBps: 1e12 });
  assert.equal(absurd.bidBps, CLOSED);
});

test("fuzz: whatever the prices and inventory, open sides stay outside HyperCore", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 5_000; i++) {
    const hl = 50 + rnd() * 50, half = rnd() * 0.002;
    const input = {
      hlMid: hl, hlBid: hl * (1 - half), hlAsk: hl * (1 + half), localMid: hl * (1 + (rnd() - 0.5) * 0.04),
      hookHype: (rnd() - 0.3) * 2_000, hookUsdc: rnd() * 20_000, inTransitHype: rnd() * 500, band: [1, 1e6],
    };
    const c = { ...cfg, baseBps: Math.floor(rnd() * 20), maxSkewBps: Math.floor(rnd() * 60), hedgeEdgeBps: Math.floor(rnd() * 30) };
    const q = computeQuote(input, c);
    if (q.bidBps !== CLOSED) assert.ok(q.mid * (1 - q.bidBps / 1e4) <= input.hlBid * (1 - c.hedgeEdgeBps / 1e4) + 1e-9, JSON.stringify({ input, c, q }));
    if (q.askBps !== CLOSED) assert.ok(q.mid * (1 + q.askBps / 1e4) >= input.hlAsk * (1 + c.hedgeEdgeBps / 1e4) - 1e-9, JSON.stringify({ input, c, q }));
  }
});

test("reserves close the side that would fail", () => {
  assert.equal(computeQuote({ ...base, localMid: 71, hookUsdc: 50 }, cfg).bidBps, CLOSED);
  assert.equal(computeQuote({ ...base, localMid: 72, hookHype: 0.5 }, cfg).askBps, CLOSED);
  assert.equal(computeQuote({ ...base, localMid: 71, hookHype: 500 }, { ...cfg, maxHype: 400 }).bidBps, CLOSED);
});

test("skips: no prices, or mid outside the owner's band", () => {
  assert.ok(computeQuote({ ...base, localMid: null }, cfg).skip);
  assert.ok(computeQuote({ ...base, hlMid: 0, localMid: 72 }, cfg).skip);
  assert.match(computeQuote({ ...base, localMid: 95 }, cfg).skip, /outside band/);
});

test("shouldPost: new sides, a 1 bp move, or near expiry", () => {
  const live = { mid: 70, bidBps: 5, askBps: CLOSED, updatedAt: 1_000 };
  const same = { mid: 70, bidBps: 5, askBps: CLOSED };
  assert.equal(shouldPost(live, same, 1_000, 2, cfg), false);
  assert.equal(shouldPost(live, same, 1_001, 2, cfg), true, "refresh 1 s before a 2 s maxAge");
  assert.equal(shouldPost(live, { ...same, mid: 70 * 1.0001 }, 1_000, 2, cfg), true);
  assert.equal(shouldPost(live, { ...same, mid: 70 * 1.00005 }, 1_000, 2, cfg), false);
  assert.equal(shouldPost(live, { ...same, askBps: 5 }, 1_000, 2, cfg), true);
  assert.equal(shouldPost(null, same, 1_000, 2, cfg), true);
  assert.equal(shouldPost(live, { skip: "x" }, 1_000, 2, cfg), false);
});

test("localPrice: depth-weighted, drops empty pools and outliers", () => {
  const l = localPrice([
    { price: 70, depth: 300 },
    { price: 70.5, depth: 100 },
    { price: 74, depth: 500 }, // 5% off the median (70.5): dropped
    { price: 70.2, depth: 0 }, // no liquidity: ignored
    { price: null, depth: 0 },
  ]);
  assert.equal(l.pools, 2);
  assert.equal(l.dropped, 1);
  assert.ok(Math.abs(l.price - 70.125) < 1e-9);
  assert.equal(localPrice([{ price: null, depth: 0 }]), null);
});
