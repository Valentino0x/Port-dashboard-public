/**
 * Terminal-style formatting for JACK. Uses the zinc palette deliberately:
 * index.css brightens text-gray-400/500/600 app-wide, and the terminal
 * needs a real dim tier for secondary text.
 */

export const DASH = '—';

export function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  const a = Math.abs(v);
  return v.toFixed(a >= 1000 ? 2 : a >= 10 ? 2 : a >= 1 ? 3 : 4);
}

export function fmtPct(v: number | null | undefined, dp = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  return `${v > 0 ? '+' : ''}${v.toFixed(dp)}%`;
}

export function fmtNum(v: number | null | undefined, dp = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  return v.toFixed(dp);
}

export function fmtCompact(v: number | null | undefined, prefix = ''): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  const a = Math.abs(v);
  const s = a >= 1e12 ? `${(a / 1e12).toFixed(2)}T` : a >= 1e9 ? `${(a / 1e9).toFixed(1)}B`
    : a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(0)}K` : a.toFixed(0);
  return `${v < 0 ? '-' : ''}${prefix}${s}`;
}

export function chgColor(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'text-zinc-400';
  return v > 0 ? 'text-emerald-400' : 'text-red-400';
}

/** Heat (decayed event severity sum) → color ramp. */
export function heatColor(h: number): string {
  if (h >= 8) return 'text-fuchsia-300';
  if (h >= 5) return 'text-pink-400';
  if (h >= 3) return 'text-rose-400/90';
  if (h > 0) return 'text-zinc-400';
  return 'text-zinc-700';
}

export function sevColor(s: number): string {
  if (s >= 2.5) return 'text-amber-300';
  if (s >= 2) return 'text-orange-300';
  if (s >= 1.5) return 'text-red-300';
  if (s >= 1) return 'text-zinc-300';
  return 'text-zinc-500';
}

export function dirColor(dir: number | undefined): string {
  if (dir === 1) return 'text-emerald-400';
  if (dir === -1) return 'text-red-400';
  return 'text-sky-300';
}

/** RSI tint: hot above 70, cold below 30. */
export function rsiColor(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'text-zinc-500';
  if (v >= 70) return 'text-amber-300';
  if (v <= 30) return 'text-sky-300';
  return 'text-zinc-300';
}

/** VIX/VIX3M at or over 1 is acute stress. */
export const stressColor = (vixVix3m: number | null) => (vixVix3m !== null && vixVix3m >= 1 ? 'text-red-400' : 'text-zinc-300');

/** VIX puts over calls: the market betting fear has peaked. */
export const skewColor = (rr25: number | null) => (rr25 !== null && rr25 <= 0 ? 'text-amber-300' : 'text-zinc-300');

/** Annualized decimal → signed vol points. */
export const signedVol = (v: number | null | undefined) => (v === null || v === undefined ? DASH : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(1)}`);

/** 2026-09-22 → 09-22 */
export const mmdd = (d: string) => d.slice(5);
