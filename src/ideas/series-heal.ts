/**
 * Pure helpers for keeping a stored daily series in the frame TradeStation
 * serves today. TradeStation adjusts history after the fact: a stock split
 * divides every earlier bar (and a futures roll shifts a continuous series), so
 * bars fetched incrementally and bars stored before the change sit in two
 * different price frames. The stored series is healed by refetching it whole
 * and replacing it (src/ideas/bars.ts for idea_bars, src/jack/futures.ts for
 * the futures roots, src/stretch/bars.ts re-downloads every time).
 *
 *  - seriesReshifted / changedCloses: the tail checks (moved here from
 *    src/jack/futures.ts, which re-exports them). Their default tolerance is
 *    the futures one (1e-9); stocks pass STOCK_TOLERANCE.
 *  - mergeDownload: a whole download plus the stored bars past its end (moved
 *    here from src/stretch/bars.ts, which re-exports it).
 *  - seriesDiff: the full compare behind a heal and the verify route.
 *  - splitRatioOf / splitLabel: what a difference looks like, for the log.
 *  - verifyBucketOf / rollingVerifyPlan: the nightly rolling full compare.
 */
import type { DailyBar } from './types';

/** Relative tolerance on futures closes (src/jack/futures.ts), unchanged from before the move. */
export const FUTURES_TOLERANCE = 1e-9;
/**
 * Relative tolerance on stock prices: a stored price further than this from
 * TradeStation's counts as changed. TradeStation's history doesn't drift
 * (checked 2026-11-25: idea_bars and the freshly re-downloaded stretch_bars
 * agree exactly over ~1,330 sessions for 28 ETFs, while the 3:1 SOXX step reads
 * 2.0 relative), so this only keeps print noise from triggering a reload.
 */
export const STOCK_TOLERANCE = 5e-4;
/** A refetch with fewer bars than this share of the stored ones is suspect; the stored ones stay. */
export const MIN_KEEP = 0.9;
/** Nights in the rolling verify's rotation: every stored symbol is fully compared once per this many nightly scans. */
export const VERIFY_BUCKETS = 10;

const differs = (a: number, b: number, tol: number) => Math.abs(a - b) > tol * Math.max(1, Math.abs(b));

/**
 * TradeStation's continuous futures are back-adjusted, and a stock split
 * divides every earlier bar: either way a tail refresh would leave the stored
 * bars before the tail in the old frame. The oldest stored bar the fetch
 * overlaps is long settled, so a different close there means the series was
 * re-shifted (or the fetch doesn't reach what's stored): reload it all.
 */
export function seriesReshifted(stored: DailyBar[], fetched: DailyBar[], tol = FUTURES_TOLERANCE): boolean {
  const byDate = new Map(stored.map((b) => [b.date, b.close]));
  const first = fetched.find((b) => byDate.has(b.date));
  if (!first) return stored.length > 0 && fetched.length > 0;
  return differs(first.close, byDate.get(first.date)!, tol);
}

/** Stored sessions whose close the fetch changed (for the log: a re-shift shows as nearly all of them). */
export function changedCloses(stored: DailyBar[], fetched: DailyBar[], tol = FUTURES_TOLERANCE): number {
  const byDate = new Map(fetched.map((b) => [b.date, b.close]));
  let n = 0;
  for (const b of stored) {
    const c = byDate.get(b.date);
    if (c !== undefined && differs(c, b.close, tol)) n++;
  }
  return n;
}

/**
 * A download (already cut at the settled session) with the stored bars it
 * doesn't reach kept on: TradeStation sometimes serves a history that stops a
 * session or two before what was stored, and a plain replace would drop
 * settled bars. Where both have a date, the download wins.
 */
export function mergeDownload(downloaded: DailyBar[], stored: DailyBar[], session: string): DailyBar[] {
  const end = downloaded.at(-1)?.date ?? '';
  const kept = stored.filter((b) => b.date > end && b.date <= session);
  return kept.length ? [...downloaded, ...kept] : downloaded;
}

export interface BarDiffPoint { date: string; storedClose: number; fetchedClose: number }

export interface SeriesDiff {
  /** Stored bars (on a date both have) whose open, high, low or close the fetch changed. */
  changed: number;
  /** Oldest / newest such bar (null when none). */
  first: BarDiffPoint | null;
  last: BarDiffPoint | null;
  /** Dates the fetch has inside the stored range that weren't stored (holes). */
  missing: number;
  /** Stored dates inside the fetch's range the fetch doesn't have. */
  extra: number;
  /** The oldest missing or extra date (null when none). */
  firstGap: string | null;
}

/**
 * Full compare of a stored series with a fetch of it. Only bars stored before
 * `tailFrom` count as changed: the newest few are rewritten by every
 * incremental refresh anyway (an index bar stored before its 4:15 PM settle,
 * say), and calling that a heal would rewrite the series for nothing. Pass ''
 * to count every bar.
 */
export function seriesDiff(stored: DailyBar[], fetched: DailyBar[], tol = STOCK_TOLERANCE, tailFrom = ''): SeriesDiff {
  const byDate = new Map(fetched.map((b) => [b.date, b]));
  const storedDates = new Set(stored.map((b) => b.date));
  let changed = 0;
  let first: BarDiffPoint | null = null;
  let last: BarDiffPoint | null = null;
  for (const s of stored) {
    if (tailFrom && s.date >= tailFrom) continue;
    const f = byDate.get(s.date);
    if (!f) continue;
    if (differs(f.open, s.open, tol) || differs(f.high, s.high, tol) || differs(f.low, s.low, tol) || differs(f.close, s.close, tol)) {
      changed++;
      const p = { date: s.date, storedClose: s.close, fetchedClose: f.close };
      if (!first) first = p;
      last = p;
    }
  }
  let missing = 0;
  let extra = 0;
  let firstGap: string | null = null;
  const gap = (d: string) => { if (firstGap === null || d < firstGap) firstGap = d; };
  if (stored.length && fetched.length) {
    const sFrom = stored[0].date;
    const sTo = stored[stored.length - 1].date;
    const fFrom = fetched[0].date;
    const fTo = fetched[fetched.length - 1].date;
    for (const f of fetched) if (f.date > sFrom && f.date < sTo && !storedDates.has(f.date)) { missing++; gap(f.date); }
    for (const s of stored) if (s.date > fFrom && s.date < fTo && !byDate.has(s.date)) { extra++; gap(s.date); }
  }
  return { changed, first, last, missing, extra, firstGap };
}

/** Split ratios as stored ÷ fetched: a missed 3:1 split leaves the stored bars at 3× TradeStation's. */
const SPLITS: { ratio: number; label: string }[] = (() => {
  const pairs: [number, number][] = [
    ...[2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 25, 30, 40, 50, 100].map((n): [number, number] => [n, 1]),
    [3, 2], [4, 3], [5, 4], [5, 2], [5, 3], [7, 2],
  ];
  const out: { ratio: number; label: string }[] = [];
  for (const [a, b] of pairs) {
    out.push({ ratio: a / b, label: `${a}:${b}` });
    out.push({ ratio: b / a, label: `${b}:${a}` });
  }
  return out;
})();
/**
 * The split a stored close vs TradeStation's close looks like: the nearest
 * ratio (stored ÷ fetched: 3 = a 3:1 split, 0.1 = a 1:10 reverse split, 1.5 =
 * 3:2) when within about 2% (`slack`), else 'revision' (a corrected print). For
 * the log. scripts/find-split-steps.ts passes a wider slack, since a one-session
 * step also carries that day's move.
 */
export function splitRatioOf(storedClose: number, fetchedClose: number, slack = 0.02): number | 'revision' {
  const r = storedClose / fetchedClose;
  if (!(r > 0) || !Number.isFinite(r)) return 'revision';
  const maxD = Math.log(1 + slack);
  let best: { ratio: number; d: number } | null = null;
  for (const s of SPLITS) {
    const d = Math.abs(Math.log(r / s.ratio));
    if (d <= maxD && (!best || d < best.d)) best = { ratio: s.ratio, d };
  }
  return best ? best.ratio : 'revision';
}

/** '3:1', '1:10', '3:2' for a ratio splitRatioOf returned; 'revision' otherwise. */
export function splitLabel(ratio: number | 'revision' | null): string {
  if (ratio === null || ratio === 'revision') return 'revision';
  return SPLITS.find((s) => Math.abs(s.ratio - ratio) < 1e-9)?.label ?? `${ratio.toFixed(3)}×`;
}

/** The verify bucket (0 … buckets−1) a symbol belongs to: FNV-1a of the symbol, so it's fixed across universe changes. */
export function verifyBucketOf(symbol: string, buckets = VERIFY_BUCKETS): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < symbol.length; i++) {
    h ^= symbol.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % buckets;
}

/** Stored in settings (key ideaBarsVerify): when the first full pass ran and which bucket the last night checked. */
export interface VerifyMarker {
  v: 1;
  /** The session of the first full pass. */
  firstPass: string;
  /** The session of the last verify (a second scan that session verifies nothing). */
  session: string;
  /** The bucket verified that session (buckets − 1 after the full pass, so the next night starts at 0). */
  bucket: number;
}

export interface VerifyPlan {
  /** Symbols to fully refetch and compare this session. */
  symbols: string[];
  /** True on the first night: every candidate is checked. */
  full: boolean;
  bucket: number | null;
  /** The marker to store once the pass has run. */
  next: VerifyMarker;
}

/**
 * Tonight's slice of the rolling verify. No marker yet (the first scan after
 * this shipped) = every candidate; a marker from this session = nothing (one
 * pass a session, however many scans run); otherwise the bucket after the
 * last one, so each symbol is compared once every VERIFY_BUCKETS scan nights
 * whatever nights are skipped.
 */
export function rollingVerifyPlan(marker: VerifyMarker | null, session: string, candidates: string[], buckets = VERIFY_BUCKETS): VerifyPlan {
  const uniq = [...new Set(candidates)].sort();
  if (!marker) {
    return { symbols: uniq, full: true, bucket: null, next: { v: 1, firstPass: session, session, bucket: buckets - 1 } };
  }
  if (marker.session === session) return { symbols: [], full: false, bucket: null, next: marker };
  const bucket = (((marker.bucket + 1) % buckets) + buckets) % buckets;
  return {
    symbols: uniq.filter((s) => verifyBucketOf(s, buckets) === bucket),
    full: false,
    bucket,
    next: { ...marker, session, bucket },
  };
}
