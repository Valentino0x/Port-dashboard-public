/**
 * The data a run reads besides bars, fingerprinted: the theme baskets
 * (config/factors.json and the main database's jack_themes, as the source
 * merges them: the theme-leader flag reads them) and the name map the
 * leveraged / inverse rule reads (jack_symbols names). Code is pinned by the
 * three hashes; these are data, so each run records their sha256 when it
 * starts (rt_runs.store.inputs), VERDICTS.md carries the confirm run's, and
 * the holdout gate refuses when today's differ (the holdout would otherwise
 * judge the recorded cells over other baskets or another fund list). A
 * resumed run refuses when they changed since it started.
 */
import crypto from 'crypto';
import type { CalibrationSource } from './calibrate';

export interface InputsFingerprint {
  /** sha256 of the baskets, each {name, source, tickers sorted}, sorted by source then name. */
  baskets: string;
  basketCount: number;
  /** sha256 of the [symbol, name] pairs, sorted by symbol. */
  names: string;
  nameCount: number;
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function inputsFingerprint(src: Pick<CalibrationSource, 'baskets' | 'names'>): InputsFingerprint {
  const baskets = src.baskets()
    .map((b) => ({ name: b.name, source: b.source, tickers: [...b.tickers].sort() }))
    .sort((a, b) => (a.source + '\u0000' + a.name < b.source + '\u0000' + b.name ? -1 : a.source + '\u0000' + a.name > b.source + '\u0000' + b.name ? 1 : 0));
  const names = [...(src.names?.() ?? new Map<string, string>()).entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { baskets: sha(JSON.stringify(baskets)), basketCount: baskets.length, names: sha(JSON.stringify(names)), nameCount: names.length };
}

/** What differs between two fingerprints, in words; null when they match. */
export function inputsDiffer(a: InputsFingerprint | null | undefined, b: InputsFingerprint): string | null {
  if (!a) return 'the run recorded no fingerprint of its baskets and name map';
  const out: string[] = [];
  if (a.baskets !== b.baskets) out.push(`the theme baskets (then ${a.basketCount}, sha256 ${a.baskets.slice(0, 12)}…; now ${b.basketCount}, ${b.baskets.slice(0, 12)}…)`);
  if (a.names !== b.names) out.push(`the name map the leveraged / inverse rule reads (then ${a.nameCount} names, ${a.names.slice(0, 12)}…; now ${b.nameCount}, ${b.names.slice(0, 12)}…)`);
  return out.length ? `changed since: ${out.join('; ')}` : null;
}
