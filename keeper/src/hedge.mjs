// How much HyperCore HYPE perp to trade so the book is flat against what the hook holds.
// Pure: the hedger (live or paper) only executes the result.

/// HYPE the hook holds above target, plus HYPE on its way out through the bridge, is long
/// exposure; the perp position should be its negative.
export function targetPosition({ hookHype, inTransitHype = 0, targetHype = 0 }) {
  return -(hookHype + inTransitHype - targetHype);
}

/// { size } in HYPE, signed (negative = sell), rounded toward zero to the perp's size step, or
/// null when the gap is below `minUsd` (HyperCore's minimum order is $10).
export function hedgeOrder({ target, position, px, szDecimals = 2, minUsd = 50 }) {
  if (![target, position, px].every(Number.isFinite) || !(px > 0)) throw new Error(`hedge inputs not finite: ${target}, ${position}, ${px}`);
  const step = 10 ** szDecimals;
  const raw = target - position;
  const size = Math.trunc(raw * step) / step;
  if (!size || Math.abs(size) * px < minUsd) return null;
  return { size, side: size < 0 ? "sell" : "buy" };
}

/// HyperCore price string: at most 5 significant figures and (6 - szDecimals) decimals for perps.
export function formatPx(px, szDecimals = 2) {
  const maxDec = Math.max(0, 6 - szDecimals);
  const sig = Number(px.toPrecision(5));
  return sig.toFixed(maxDec).replace(/\.?0+$/, "");
}
