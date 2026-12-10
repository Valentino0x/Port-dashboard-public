/**
 * Playbook Phase 4 (C7): a setup's decay flag. Pure. A setup is flagged when
 * the mean of its latest 20 results is below 0, or under half of a positive
 * lifetime mean. Results are R when at least 20 observations have one, else
 * $ (most trades carry no stop, and an R-only rule would rarely compute; on
 * $ a deliberate cut in size can read as decay, so the basis is always shown).
 * Fewer than 30 in the basis is a "small sample": shown, never suppressed.
 * Context, not a test.
 */
import { STATS_LABEL, type DecayState, type StatsObservation } from './stats-types';

export const DECAY_WINDOW = 20;
export const DECAY_SMALL_SAMPLE = 30;

/** The mean of each trailing `window` values; null until the window fills. */
export function rollingMeans(values: number[], window = DECAY_WINDOW): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= window) sum -= values[i - window];
    out.push(i >= window - 1 ? sum / window : null);
  }
  return out;
}

/** 'r' when ≥ 20 observations have R; else 'usd' when ≥ 20 have a net; else null. */
export function decayBasisOf(obs: Pick<StatsObservation, 'net' | 'r'>[]): 'r' | 'usd' | null {
  if (obs.filter((o) => o.r != null).length >= DECAY_WINDOW) return 'r';
  if (obs.filter((o) => o.net != null).length >= DECAY_WINDOW) return 'usd';
  return null;
}

/** The basis values of observations already in close order (nulls skipped). */
export function basisValues(obs: Pick<StatsObservation, 'net' | 'r'>[], basis: 'r' | 'usd'): number[] {
  return obs.map((o) => (basis === 'r' ? o.r : o.net)).filter((x): x is number => x != null);
}

const fmtR = (v: number) => `${v < 0 ? '-' : '+'}${Math.abs(v).toFixed(2)}R`;
const fmtUsd = (v: number) => `${v < 0 ? '-' : '+'}$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;

/** Values in close order, oldest first: the R's when ≥ 20 observations have one, else the nets. */
export function decayOf(obs: Pick<StatsObservation, 'net' | 'r'>[]): DecayState {
  const basis = decayBasisOf(obs);
  if (!basis) {
    const count = Math.max(obs.filter((o) => o.r != null).length, obs.filter((o) => o.net != null).length);
    return {
      status: 'insufficient', basis: null, count, lifetime: null, rolling20: null,
      small_sample: count < DECAY_SMALL_SAMPLE, reason: null, label: STATS_LABEL,
    };
  }
  const values = basisValues(obs, basis);
  const lifetime = values.reduce((s, x) => s + x, 0) / values.length;
  const rolling20 = values.slice(-DECAY_WINDOW).reduce((s, x) => s + x, 0) / DECAY_WINDOW;
  const fmt = basis === 'r' ? fmtR : fmtUsd;
  const reason = rolling20 < 0 ? `rolling-20 ${fmt(rolling20)} is below 0`
    : lifetime > 0 && rolling20 < 0.5 * lifetime ? `rolling-20 ${fmt(rolling20)} is under half of lifetime ${fmt(lifetime)}`
    : null;
  return {
    status: reason ? 'decay' : 'ok', basis, count: values.length, lifetime, rolling20,
    small_sample: values.length < DECAY_SMALL_SAMPLE, reason, label: STATS_LABEL,
  };
}
