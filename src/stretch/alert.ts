/**
 * The qqq-washout alert texts (pure: no DB, so tests can import it directly).
 * monitor.ts decides when to look and hands each spec to emitAlert, whose
 * dedupe key makes every one of them fire at most once.
 */
import { DailyBar } from '../ideas/types';
import { FlagRecord, washoutState } from './math';

/** Sessions back the push still goes out for a first washout close missed while the backend was down. */
export const LATE_PUSH_SESSIONS = 3;

export interface WashoutAlert {
  dedupeKey: string;
  title: string;
  body: string;
  /** false = in-app only. */
  relay: boolean;
}

const atr = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)} ATR`;
const pct = (x: number, digits = 1) => `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(digits)}%`;
export const shortDate = (ymd: string) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/**
 * Alerts for the last LATE_PUSH_SESSIONS settled QQQ closes: a push for each
 * episode's first washout close (marked late when it isn't the latest bar),
 * and an in-app line when the latest close is a later one in its episode.
 */
export function washoutAlerts(bars: DailyBar[], stretch: number[], rec: FlagRecord, lookback = LATE_PUSH_SESSIONS): WashoutAlert[] {
  const out: WashoutAlert[] = [];
  const n = bars.length - 1;
  for (let i = Math.max(0, n - lookback + 1); i <= n; i++) {
    const st = washoutState(bars.slice(0, i + 1), stretch.slice(0, i + 1));
    if (!st.flagged || !st.start) continue;
    const b = bars[i];
    const x = Math.abs(stretch[i]).toFixed(2);
    if (st.fresh) {
      const before = rec.recent.filter((o) => o.date < b.date).slice(-2);
      const lastTwo = before.length
        ? ` Last ${before.length === 2 ? 'two' : 'one'}: ${before.map((o) => `${shortDate(o.date)} ${o.ret === null ? 'n/a' : pct(o.ret)}${o.pending ? ' so far' : ''}`).join(', ')}.`
        : '';
      const late = i < n
        ? ` Sent late: the dashboard was offline at that close; QQQ is ${atr(stretch[n])} from its 10 EMA now (${shortDate(bars[n].date)}).`
        : '';
      const worst = rec.worst[0];
      out.push({
        dedupeKey: `qqq-washout:${b.date}`,
        title: `QQQ washout close ${shortDate(b.date)}: ${x} ATR under its 10 EMA`,
        body:
          `QQQ closed ${b.close.toFixed(2)}, ${x} ATR under its 10 EMA.${late} ` +
          `Past ${rec.episodes.n} first closes like this: next 20 sessions median ${pct(rec.episodes.median)} ` +
          `(any day ${pct(rec.baseline.median)}), up ${Math.round(rec.episodes.up * 100)}% (any day ${Math.round(rec.baseline.up * 100)}%). ` +
          `Weak evidence${worst ? `; worst ${pct(worst.ret as number, 0)} (${worst.date})` : ''}.${lastTwo} Context, not a buy signal. Macro tab.`,
        relay: true,
      });
    } else if (i === n) {
      out.push({
        dedupeKey: `qqq-washout:${st.start}:${b.date}`,
        title: `QQQ washout close #${st.closeNo} of the ${shortDate(st.start)} episode (${x} ATR under)`,
        body: `Same episode as ${st.start}, so no new push. The record counts each episode once, from its first close.`,
        relay: false,
      });
    }
  }
  return out;
}
