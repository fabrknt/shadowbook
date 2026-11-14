// What to quote, from HyperCore's price, Elysium's own price and the hook's inventory.
// Pure functions: no I/O, so the rules can be tested on their own.

/// Matches Shadowbook.CLOSED: a side quoted at this distance takes no swaps.
export const CLOSED = 65535;

export const DEFAULTS = Object.freeze({
  baseBps: 5, // distance of each open side from mid
  minEdgeBps: 30, // |Elysium - HyperCore| beyond which only the profitable side stays open
  targetHype: 0, // HYPE the hook should hold (hook + in transit), the rest is hedged or worked off
  skewUsdPerBp: 2_000, // in the two-sided regime, 1 bp of skew per this much USD off target
  maxSkewBps: 20,
  minUsdcReserve: 100, // close the bid below this much USDC in the hook
  minHypeReserve: 1, // close the ask below this much HYPE in the hook
  maxHype: Infinity, // close the bid at or above this much HYPE in the hook
  minMoveBps: 1, // repost when mid moves this much
  refreshMarginSec: 1, // repost this long before the quote would go stale
  hedgeEdgeBps: 20, // every open side stays this far outside HyperCore's perp touch; must cover
  // the hedge's IOC slippage plus taker fee (live mode refuses to start otherwise)
  hedgeSlippageBps: 10,
  takerFeeBps: 4.5,
});

/// Returns { mid, bidBps, askBps, regime, gapBps, notes } or { skip } when nothing should be posted.
/// `hlBid` / `hlAsk` are HyperCore's perp touch, where fills get hedged: whatever the regime or
/// skew, an open bid stays at least `hedgeEdgeBps` under hlBid and an open ask that far over
/// hlAsk, so no fill can be worth less than its hedge. This also bounds what a manipulated
/// Elysium pool price can do: it can make the quote worse, never a loss.
export function computeQuote(input, cfg = DEFAULTS) {
  const { hlMid, hlBid = hlMid, hlAsk = hlMid, localMid, hookHype, hookUsdc, inTransitHype = 0, band } = input;
  if (!(hlMid > 0)) return { skip: "no HyperCore price" };
  if (!(localMid > 0)) return { skip: "no Elysium price" };
  const mid = localMid; // quote Elysium's own price; quoting HyperCore's makes the hook every arbitrageur's exit
  if (band && (mid < band[0] || mid > band[1])) return { skip: `mid ${mid.toFixed(4)} outside band ${band[0]}–${band[1]}` };

  const gapBps = (localMid / hlMid - 1) * 1e4;
  const notes = [];
  let bidBps, askBps, regime;
  if (gapBps <= -cfg.minEdgeBps) {
    // Elysium HYPE is cheap: buy it, hedge on HyperCore, carry it out. Do not sell it back.
    regime = "discount";
    bidBps = cfg.baseBps;
    askBps = CLOSED;
  } else if (gapBps >= cfg.minEdgeBps) {
    // Elysium HYPE is dear: sell it, buy back on HyperCore. HYPE comes in fast, so this side refills.
    regime = "premium";
    bidBps = CLOSED;
    askBps = cfg.baseBps;
  } else {
    regime = "two-sided";
    const devUsd = (hookHype + inTransitHype - cfg.targetHype) * hlMid;
    const skew = Math.max(-cfg.maxSkewBps, Math.min(cfg.maxSkewBps, devUsd / cfg.skewUsdPerBp));
    // long HYPE: bid further away, ask closer, so flow works the inventory back to target
    bidBps = Math.max(0, Math.round(cfg.baseBps + skew));
    askBps = Math.max(0, Math.round(cfg.baseBps - skew));
    if (skew) notes.push(`skew ${skew.toFixed(1)} bp`);
  }
  if (bidBps !== CLOSED && hookUsdc < cfg.minUsdcReserve) (bidBps = CLOSED), notes.push("bid closed: USDC low");
  if (bidBps !== CLOSED && hookHype >= cfg.maxHype) (bidBps = CLOSED), notes.push("bid closed: HYPE full");
  if (askBps !== CLOSED && hookHype < cfg.minHypeReserve) (askBps = CLOSED), notes.push("ask closed: HYPE low");

  const edge = cfg.hedgeEdgeBps / 1e4;
  if (bidBps !== CLOSED) {
    const bidMax = hlBid * (1 - edge);
    if (mid * (1 - bidBps / 1e4) > bidMax) {
      const need = Math.ceil((1 - bidMax / mid) * 1e4 - 1e-9);
      bidBps = need >= 10_000 ? CLOSED : Math.max(bidBps, need);
      notes.push(`bid held under HyperCore (${bidBps === CLOSED ? "closed" : bidBps + " bp"})`);
    }
  }
  if (askBps !== CLOSED) {
    const askMin = hlAsk * (1 + edge);
    if (mid * (1 + askBps / 1e4) < askMin) {
      const need = Math.ceil((askMin / mid - 1) * 1e4 - 1e-9);
      askBps = need >= CLOSED ? CLOSED : Math.max(askBps, need);
      notes.push(`ask held over HyperCore (${askBps === CLOSED ? "closed" : askBps + " bp"})`);
    }
  }
  return { mid, bidBps, askBps, regime, gapBps, notes };
}

/// Whether a new quote differs enough from the live one (or the live one is about to expire).
export function shouldPost(live, next, nowSec, maxAge, cfg = DEFAULTS) {
  if (!next || next.skip) return false;
  if (!live || !live.mid) return true;
  if (live.bidBps !== next.bidBps || live.askBps !== next.askBps) return true;
  if (Math.abs(next.mid / live.mid - 1) * 1e4 >= cfg.minMoveBps - 1e-9) return true; // tolerance for float error
  return nowSec - live.updatedAt >= maxAge - cfg.refreshMarginSec;
}

/// Depth-weighted Elysium price from several pools, dropping pools far from the median.
export function localPrice(pools, { maxDevBps = 100, minDepthUsdPerBp = 1 } = {}) {
  const ok = pools.filter((p) => p.price > 0 && p.depth >= minDepthUsdPerBp);
  if (!ok.length) return null;
  const sorted = ok.map((p) => p.price).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const kept = ok.filter((p) => Math.abs(p.price / median - 1) * 1e4 <= maxDevBps);
  const w = kept.reduce((s, p) => s + p.depth, 0);
  return { price: kept.reduce((s, p) => s + p.price * p.depth, 0) / w, depth: w, pools: kept.length, dropped: ok.length - kept.length };
}
