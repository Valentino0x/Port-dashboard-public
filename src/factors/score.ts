/**
 * Regime scoring over factor z20s. Each indicator's aligned score is
 * direction × z20 (positive = the factor is moving the way the regime
 * expects). Strength is the mean aligned score over indicators with data;
 * probability is a softmax of strength across regimes; quality grades the
 * share of indicators confirming.
 */

export interface RegimeIndicator {
  factor: string;
  direction: 1 | -1;
  core: boolean;
  label: string;
}

export interface RegimeDef {
  name: string;
  tagline: string;
  indicators: RegimeIndicator[];
}

export interface ScoredIndicator extends RegimeIndicator {
  z20: number | null;
  aligned: number | null;
}

export type RegimeQuality = 'High' | 'Med' | 'Low';

export interface ScoredRegime {
  name: string;
  tagline: string;
  indicators: ScoredIndicator[];
  /** Indicators whose factor has a z20; the denominator for the stats below. */
  available: number;
  confirming: number;
  diverging: number;
  /** Aligned > 1σ (a subset of confirming). */
  strong: number;
  strength: number | null;
  probability: number | null;
  quality: RegimeQuality | null;
}

/** Numerically stable softmax. */
export function softmax(xs: number[]): number[] {
  if (xs.length === 0) return [];
  const max = Math.max(...xs);
  const exps = xs.map((x) => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

export function qualityFor(confirming: number, available: number): RegimeQuality | null {
  if (available === 0) return null;
  const share = confirming / available;
  return share > 0.8 ? 'High' : share > 0.6 ? 'Med' : 'Low';
}

/** Regimes come back in definition order; a regime with no data gets null stats and no probability. */
export function scoreRegimes(defs: RegimeDef[], z20: Record<string, number | null | undefined>): ScoredRegime[] {
  const scored: ScoredRegime[] = defs.map((def) => {
    const indicators: ScoredIndicator[] = def.indicators.map((ind) => {
      const z = z20[ind.factor] ?? null;
      return { ...ind, z20: z, aligned: z === null ? null : ind.direction * z };
    });
    const aligned = indicators.map((i) => i.aligned).filter((a): a is number => a !== null);
    const confirming = aligned.filter((a) => a > 0).length;
    return {
      name: def.name,
      tagline: def.tagline,
      indicators,
      available: aligned.length,
      confirming,
      diverging: aligned.filter((a) => a < 0).length,
      strong: aligned.filter((a) => a > 1).length,
      strength: aligned.length ? aligned.reduce((a, b) => a + b, 0) / aligned.length : null,
      probability: null,
      quality: qualityFor(confirming, aligned.length),
    };
  });

  const live = scored.filter((r) => r.strength !== null);
  softmax(live.map((r) => r.strength!)).forEach((p, i) => { live[i].probability = p; });
  return scored;
}

/** Highest-probability regime; the first defined wins a tie. */
export function headlineRegime(scored: ScoredRegime[]): ScoredRegime | null {
  let best: ScoredRegime | null = null;
  for (const r of scored) {
    if (r.probability !== null && (best === null || r.probability > best.probability!)) best = r;
  }
  return best;
}
