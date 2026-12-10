/**
 * The macro strip in JACK's status bar and Market panel: the Factor Monitor's
 * headline regime and the Vol monitor's main readings, in one small payload.
 *
 * Neither source is cheap to call from every open window. A vol reading fetches
 * Schwab's whole $VIX chain, so this accepts one up to VOL_MAX_AGE_MS old: the
 * monitor refreshes every 5 minutes in session, and this asks for one only after
 * hours. A factor snapshot reads hundreds of bar histories in one blocking step
 * and only changes when a session completes, so it's refreshed rarely.
 */
import { FactorSnapshot, getFactorSnapshot } from '../factors/monitor';
import { getVolSnapshot, VolSnapshot } from '../vol/monitor';

const VOL_MAX_AGE_MS = 6 * 60_000;
const REGIME_TTL_MS = 10 * 60_000;

export interface MacroStrip {
  regime: {
    name: string;
    tagline: string;
    /** 0–1, across the regimes in config/regimes.json. */
    probability: number;
    quality: 'High' | 'Med' | 'Low' | null;
    confirming: number;
    available: number;
    asOf: string | null;
    next: { name: string; probability: number } | null;
  } | null;
  vol: {
    live: boolean;
    vix: number | null;
    vixChangePct: number | null;
    /** Where VIX sits in the trailing year of closes, 0–1. */
    vixPct1y: number | null;
    /** Over 1 = backwardated, acute stress. */
    vixVix3m: number | null;
    vvix: number | null;
    /** VIX 25-delta risk reversal at 30 days (decimal). At or under 0 = puts over calls. */
    rr25: number | null;
  } | null;
  problems: string[];
}

export function regimeOf(snap: Pick<FactorSnapshot, 'regimes' | 'headline' | 'asOf'>): MacroStrip['regime'] {
  const head = snap.regimes.find((r) => r.name === snap.headline);
  if (!head || head.probability === null) return null;
  const next = snap.regimes
    .filter((r) => r.name !== head.name && r.probability !== null)
    .sort((a, b) => b.probability! - a.probability!)[0];
  return {
    name: head.name,
    tagline: head.tagline,
    probability: head.probability,
    quality: head.quality,
    confirming: head.confirming,
    available: head.available,
    asOf: snap.asOf,
    next: next ? { name: next.name, probability: next.probability! } : null,
  };
}

export function volOf(snap: Pick<VolSnapshot, 'indices' | 'term' | 'skew' | 'live'>): MacroStrip['vol'] {
  const index = (key: string) => snap.indices.find((i) => i.key === key);
  const vix = index('vix');
  return {
    live: snap.live,
    vix: vix?.last ?? null,
    vixChangePct: vix?.changePct === null || vix?.changePct === undefined ? null : vix.changePct * 100,
    vixPct1y: vix?.pct1y ?? null,
    vixVix3m: snap.term.vixVix3m,
    vvix: index('vvix')?.last ?? null,
    rr25: snap.skew?.rr25 ?? null,
  };
}

let regimeMemo: { at: number; regime: MacroStrip['regime']; problems: string[] } | null = null;

export async function macroStrip(now = Date.now()): Promise<MacroStrip> {
  const problems: string[] = [];
  if (!regimeMemo || now - regimeMemo.at >= REGIME_TTL_MS) {
    try {
      const snap = getFactorSnapshot();
      regimeMemo = { at: now, regime: regimeOf(snap), problems: snap.problems };
    } catch (err) {
      regimeMemo = { at: now, regime: null, problems: [`factors: ${String(err)}`] };
    }
  }
  problems.push(...regimeMemo.problems);

  let vol: MacroStrip['vol'] = null;
  try {
    const snap = await getVolSnapshot(false, VOL_MAX_AGE_MS);
    vol = volOf(snap);
    problems.push(...snap.problems);
  } catch (err) {
    problems.push(`vol: ${String(err)}`);
  }
  return { regime: regimeMemo.regime, vol, problems };
}
