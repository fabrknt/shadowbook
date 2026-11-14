// The reference price E for the DirectionalFee hook, from HyperCore's mid and Elysium's own offset.
// Pure functions and a small window: no I/O, so the rules can be tested on their own.

export const REF_DEFAULTS = Object.freeze({
  windowSec: 1_800, // Elysium's offset from HyperCore: median over this long
  minSamples: 60, // no reference until the window holds this many samples
  minSpanSec: 300, // ... spread over at least this long
  minMoveBps: 2, // repost when E moves this much
  refreshMarginSec: 5, // repost this long before the reference would go stale
  feedMaxAgeMs: 8_000,
  minLocalDepthUsdPerBp: 200,
  maxLocalDevBps: 100,
});

/// Elysium's price over HyperCore's, sampled each tick. Elysium trades tens to hundreds of bp
/// away from HyperCore for hours (the bridges make the gap), so E is HyperCore's mid times the
/// recent median of that ratio: HyperCore says where the price is going, Elysium's own recent
/// level says where it sits.
export class Basis {
  constructor({ windowSec, minSamples, minSpanSec } = REF_DEFAULTS) {
    Object.assign(this, { windowSec, minSamples, minSpanSec });
    this.samples = []; // [tSec, ratio], oldest first
  }
  add(tSec, local, hlMid) {
    if (!(local > 0) || !(hlMid > 0)) return;
    if (this.samples.length && tSec < this.samples.at(-1)[0]) return; // never out of order
    this.samples.push([tSec, local / hlMid]);
    while (this.samples.length && this.samples[0][0] < tSec - this.windowSec) this.samples.shift();
  }
  /// Median ratio, or null while the window is too thin.
  median() {
    const n = this.samples.length;
    if (n < this.minSamples || this.samples.at(-1)[0] - this.samples[0][0] < this.minSpanSec) return null;
    const r = this.samples.map((s) => s[1]).sort((a, b) => a - b);
    return n % 2 ? r[(n - 1) / 2] : (r[n / 2 - 1] + r[n / 2]) / 2;
  }
}

const Q96 = 2 ** 96;

/// The pool's sqrtPriceX96 for a price in USD per HYPE (inverse of units.priceFromSqrt).
export function sqrtFromPrice(usd, { hypeIsToken0, decHype, decUsd }) {
  if (!(usd > 0) || !Number.isFinite(usd)) throw new Error(`bad price ${usd}`);
  const raw = hypeIsToken0 ? usd / 10 ** (decHype - decUsd) : 10 ** (decHype - decUsd) / usd; // token1 raw per token0 raw
  return BigInt(Math.round(Math.sqrt(raw) * Q96));
}

/// Whether to push a new reference: none live, E moved minMoveBps, or the live one is about to age out.
export function shouldPostRef(live, nextUsd, nowSec, maxAge, cfg = REF_DEFAULTS) {
  if (!live) return true;
  if (Math.abs(nextUsd / live.usd - 1) * 1e4 >= cfg.minMoveBps - 1e-9) return true;
  return nowSec - live.updatedAt >= maxAge - cfg.refreshMarginSec;
}
