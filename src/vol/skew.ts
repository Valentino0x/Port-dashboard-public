/**
 * VIX option skew from a chain snapshot. Per expiry: the forward implied by
 * put-call parity (the way Cboe backs out F for the VIX itself), Black-76 IVs
 * on the out-of-the-money side of that forward, and the 25-delta risk
 * reversal = call25 IV − put25 IV.
 *
 * VIX calls normally carry the premium — vol spikes up, not down — so RR25
 * sits well above zero. At or under zero the market is paying more for VIX
 * puts than calls: it is betting fear has peaked.
 */
import { forwardDelta, impliedVol } from './black76';

export interface ChainQuote {
  /** Expiry date, YYYY-MM-DD. */
  expiry: string;
  /** Settlement instant (epoch ms) — VIX options settle on the expiry morning's open. */
  settleMs: number;
  /** Option root: VIX (standard monthly) or VIXW (weekly). */
  root: string;
  isCall: boolean;
  strike: number;
  bid: number;
  ask: number;
}

export interface SmilePoint {
  strike: number;
  /** K / F */
  moneyness: number;
  iv: number;
  delta: number;
  isCall: boolean;
}

export interface ExpirySkew {
  expiry: string;
  root: string;
  monthly: boolean;
  /** Calendar days to settlement (fractional). */
  days: number;
  forward: number;
  atmIv: number | null;
  put25Iv: number | null;
  call25Iv: number | null;
  /** call25Iv − put25Iv (decimal: 0.25 = 25 vol points). */
  rr25: number | null;
  smile: SmilePoint[];
}

const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
/** Expiries closer than this are dominated by settlement noise and skipped. */
export const MIN_DAYS = 2;
/** Strikes nearest the forward used to estimate it. */
const PARITY_STRIKES = 3;

const mid = (q: ChainQuote) => (q.bid + q.ask) / 2;
const quoted = (q: ChainQuote) => q.bid > 0 && q.ask >= q.bid;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Linear interpolation of y at x0 over points sorted by x; null outside their range. */
export function interpolate(points: { x: number; y: number }[], x0: number): number | null {
  const s = [...points].sort((a, b) => a.x - b.x);
  if (s.length === 1) return s[0].x === x0 ? s[0].y : null;
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[i];
    const b = s[i + 1];
    if (x0 >= a.x && x0 <= b.x) return b.x === a.x ? a.y : a.y + ((b.y - a.y) * (x0 - a.x)) / (b.x - a.x);
  }
  return null;
}

/**
 * F = K + e^{rT}(C − P), taken where |C − P| is smallest (the strikes nearest
 * the money), median of the closest few so one stale quote can't move it.
 */
export function impliedForward(
  calls: Map<number, ChainQuote>,
  puts: Map<number, ChainQuote>,
  r: number,
  T: number,
): number | null {
  const est: { gap: number; f: number }[] = [];
  for (const [k, c] of calls) {
    const p = puts.get(k);
    if (!p || !quoted(c) || !quoted(p)) continue;
    const diff = mid(c) - mid(p);
    est.push({ gap: Math.abs(diff), f: k + Math.exp(r * T) * diff });
  }
  if (est.length === 0) return null;
  est.sort((a, b) => a.gap - b.gap);
  return median(est.slice(0, PARITY_STRIKES).map((e) => e.f));
}

/** One expiry's forward, smile and 25Δ skew; null when it can't be priced. */
export function expirySkew(quotes: ChainQuote[], r: number, nowMs: number, minDays = MIN_DAYS): ExpirySkew | null {
  if (quotes.length === 0) return null;
  const { expiry, root, settleMs } = quotes[0];
  const days = (settleMs - nowMs) / DAY_MS;
  if (!(days >= minDays)) return null;
  const T = (settleMs - nowMs) / YEAR_MS;

  const calls = new Map<number, ChainQuote>();
  const puts = new Map<number, ChainQuote>();
  for (const q of quotes) (q.isCall ? calls : puts).set(q.strike, q);
  const F = impliedForward(calls, puts, r, T);
  if (F === null || !(F > 0)) return null;

  const smile: SmilePoint[] = [];
  const strikes = [...new Set(quotes.map((q) => q.strike))].sort((a, b) => a - b);
  for (const k of strikes) {
    const q = k < F ? puts.get(k) : calls.get(k);
    if (!q || !quoted(q)) continue;
    const iv = impliedVol(mid(q), F, k, T, r, q.isCall);
    if (iv === null) continue;
    smile.push({ strike: k, moneyness: k / F, iv, delta: forwardDelta(F, k, T, iv, q.isCall), isCall: q.isCall });
  }

  const atmIv = interpolate(smile.map((p) => ({ x: p.strike, y: p.iv })), F);
  const call25Iv = interpolate(smile.filter((p) => p.isCall).map((p) => ({ x: p.delta, y: p.iv })), 0.25);
  const put25Iv = interpolate(smile.filter((p) => !p.isCall).map((p) => ({ x: p.delta, y: p.iv })), -0.25);
  return {
    expiry,
    root,
    monthly: root === 'VIX',
    days,
    forward: F,
    atmIv,
    put25Iv,
    call25Iv,
    rr25: call25Iv !== null && put25Iv !== null ? call25Iv - put25Iv : null,
    smile,
  };
}

/** Every priceable expiry in a chain, nearest first. */
export function chainSkew(quotes: ChainQuote[], r: number, nowMs: number): ExpirySkew[] {
  const groups = new Map<string, ChainQuote[]>();
  for (const q of quotes) {
    const key = `${q.root}|${q.expiry}`;
    groups.set(key, [...(groups.get(key) ?? []), q]);
  }
  return [...groups.values()]
    .map((g) => expirySkew(g, r, nowMs))
    .filter((e): e is ExpirySkew => e !== null)
    .sort((a, b) => a.days - b.days);
}

/** A per-expiry measure interpolated to a constant maturity (default 30 days). */
export function constantMaturity<E extends { days: number }>(
  expiries: E[],
  pick: (e: E) => number | null,
  days = 30,
): number | null {
  const pts = expiries
    .map((e) => ({ x: e.days, y: pick(e) }))
    .filter((p): p is { x: number; y: number } => p.y !== null);
  return interpolate(pts, days);
}
