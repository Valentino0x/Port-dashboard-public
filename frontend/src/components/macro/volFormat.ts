/** Display formats for the Vol regime panel (decimal inputs: 0.25 = 25%). */

export const volPts = (v: number | null) =>
  v === null ? '—' : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}`;

export const ivPct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(0)}%`);

export const signedPct = (v: number | null, digits = 1) =>
  v === null ? '—' : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(digits)}%`;

export const share = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n}${suffix}`;
}

export const pctile = (p: number | null) => (p === null ? '' : `${ordinal(Math.round(p * 100))} pctile 1y`);
