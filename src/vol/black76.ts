/**
 * Black-76 on a forward. A VIX option settles to the VIX print at its own
 * expiry, so it prices off that expiry's forward (≈ the matching VX future),
 * not spot VIX — brokers that quote VIX greeks against spot get deep-ITM IVs
 * near 200% and identical put/call IVs per strike. Everything here is in
 * annualized decimals (σ = 0.9 is 90 vol) with T in years.
 */

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

function d1(F: number, K: number, T: number, sigma: number): number {
  const sd = sigma * Math.sqrt(T);
  return (Math.log(F / K) + 0.5 * sd * sd) / sd;
}

export function black76(F: number, K: number, T: number, sigma: number, r: number, isCall: boolean): number {
  const df = Math.exp(-r * T);
  const a = d1(F, K, T, sigma);
  const b = a - sigma * Math.sqrt(T);
  return isCall
    ? df * (F * normCdf(a) - K * normCdf(b))
    : df * (K * normCdf(-b) - F * normCdf(-a));
}

/** Forward (undiscounted) delta — the convention 25Δ risk reversals are quoted in. */
export function forwardDelta(F: number, K: number, T: number, sigma: number, isCall: boolean): number {
  const n = normCdf(d1(F, K, T, sigma));
  return isCall ? n : n - 1;
}

const IV_LO = 1e-4;
const IV_HI = 10;

/**
 * σ that reprices `price`, by bisection (price is monotone in σ). Null when
 * the price is outside the no-arbitrage band: at or under discounted
 * intrinsic, or at/over the discounted forward (call) / strike (put).
 */
export function impliedVol(price: number, F: number, K: number, T: number, r: number, isCall: boolean): number | null {
  if (!(price > 0) || !(F > 0) || !(K > 0) || !(T > 0)) return null;
  const df = Math.exp(-r * T);
  const intrinsic = df * Math.max(isCall ? F - K : K - F, 0);
  const upper = df * (isCall ? F : K);
  if (price <= intrinsic || price >= upper) return null;
  let lo = IV_LO;
  let hi = IV_HI;
  if (black76(F, K, T, hi, r, isCall) < price) return null;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    if (black76(F, K, T, mid, r, isCall) < price) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-7) break;
  }
  return 0.5 * (lo + hi);
}
