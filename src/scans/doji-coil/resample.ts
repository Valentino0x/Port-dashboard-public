/**
 * Aggregate daily bars into higher timeframes. Input must be ascending by
 * date. Every output bar keeps `date` = the FIRST session of its period, so
 * callers can tell which week/month/quarter a pattern bar belongs to, and
 * carries `n` = sessions folded in.
 */
import { DailyBar } from '../../ideas/types';
import { Timeframe } from './config';

export interface PeriodBar extends DailyBar {
  /** Sessions aggregated into this bar. */
  n: number;
}

function isoWeekKey(date: string): string {
  const d = new Date(date + 'T00:00:00Z');
  const day = d.getUTCDay() || 7;                 // Mon=1 .. Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - day);         // Thursday of this week
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const monthKey = (t: string) => t.slice(0, 7);
const quarterKey = (t: string) => `${t.slice(0, 4)}-Q${Math.floor((Number(t.slice(5, 7)) - 1) / 3) + 1}`;

function groupBy(bars: DailyBar[], keyFn: (date: string) => string): PeriodBar[] {
  const out: (PeriodBar & { key: string })[] = [];
  let cur: (PeriodBar & { key: string }) | null = null;
  for (const b of bars) {
    const k = keyFn(b.date);
    if (!cur || cur.key !== k) {
      cur = { key: k, date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, n: 1 };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.n += 1;
    }
  }
  // Strip the grouping key so the result is a plain PeriodBar.
  return out.map(({ key: _key, ...rest }) => rest);
}

/**
 * Two-session bars anchored from the END so the current bar is always the
 * latest 1–2 sessions rather than an arbitrary pairing from the start. The
 * odd session, if any, falls at the oldest end.
 */
export function toTwoDay(bars: DailyBar[]): PeriodBar[] {
  const n = bars.length;
  const idx = new Map(bars.map((b, i) => [b.date, i]));
  return groupBy(bars, (t) => String(Math.floor((n - 1 - (idx.get(t) ?? 0)) / 2)));
}

export const toWeekly = (bars: DailyBar[]): PeriodBar[] => groupBy(bars, isoWeekKey);
export const toMonthly = (bars: DailyBar[]): PeriodBar[] => groupBy(bars, monthKey);
export const toQuarterly = (bars: DailyBar[]): PeriodBar[] => groupBy(bars, quarterKey);

/** Intraday series already at the target interval — passthrough for symmetry. */
export const passthrough = (bars: DailyBar[]): PeriodBar[] => bars.map((b) => ({ ...b, n: 1 }));

export const RESAMPLERS: Record<Timeframe, (bars: DailyBar[]) => PeriodBar[]> = {
  '2D': toTwoDay,
  'WK': toWeekly,
  'MO': toMonthly,
  'QTR': toQuarterly,
  '4H': passthrough,
};
