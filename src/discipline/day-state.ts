/**
 * The day's discipline state the morning checklist and the Today's plan card
 * show (contract §5.6): the giveback rule, the trades opened today and the
 * daily stop. Read only. Within 3 minutes of the monitor's last snapshot pass
 * (9 AM–8 PM ET on trading days) it is that report's; otherwise it is rebuilt
 * from the stored peak, the fills, closed_trades and the alerts, with no
 * broker call. Memoized 30 s. Nothing here can stop an order.
 */
import { getAllSettings } from '../db/settings';
import { etToday, isTradingDay } from '../util/market-hours';
import { entriesSince, lotsSince } from './data';
import type { DisciplineDayState } from './day-types';
import { alertFiredAt, lastDisciplineReport, reportWindow, tradesToday } from './monitor';
import { readPeak } from './peak';
import { dayGiveback, realizedOnSession } from './rules';

/** The monitor's report stands in for this long (it runs once a minute). */
const REPORT_MAX_AGE_MS = 3 * 60_000;
const MEMO_MS = 30_000;

let memo: { at: number; date: string; state: DisciplineDayState } | null = null;

export function disciplineDayState(now = new Date()): DisciplineDayState {
  const date = etToday(now);
  if (memo && memo.date === date && Math.abs(now.getTime() - memo.at) < MEMO_MS) return memo.state;
  const s = getAllSettings();
  const stop = { cap: s.dailyLossCap, pnl: null as number | null, hitAt: alertFiredAt(`daily-loss-cap:${date}`) };
  let giveback: DisciplineDayState['giveback'];
  let trades: DisciplineDayState['trades'];
  const last = lastDisciplineReport();
  const age = last ? now.getTime() - last.at : Infinity;
  if (last && last.report.today === date && age >= 0 && age < REPORT_MAX_AGE_MS) {
    giveback = last.report.day.giveback;
    trades = last.report.day.trades;
    stop.pnl = last.report.day.pnl;
  } else {
    // No fresh snapshot pass: the stored peak, the fills (the report's own window and count) and the realized P&L
    // the stop reads, from closed_trades (from the day before: an evening futures close is the next session's).
    const { hit: _hit, ...g } = dayGiveback(readPeak(date), s.givebackPct, s.givebackMinPeak);
    giveback = { ...g, hitAt: alertFiredAt(`giveback:${date}`), paused: null };
    const { fills, entries } = entriesSince(reportWindow(date).fillsFrom);
    trades = tradesToday(entries, fills, date, s.maxTradesPerDay);
    const prev = new Date(Date.parse(date + "T12:00:00Z") - 86_400_000).toISOString().slice(0, 10);
    stop.pnl = realizedOnSession(lotsSince(prev), date);
  }
  const state: DisciplineDayState = { date, tradingDay: isTradingDay(date), giveback, trades, stop, asOf: now.toISOString() };
  memo = { at: now.getTime(), date, state };
  return state;
}

/** Tests: forget the memo. */
export function resetDayStateMemo(): void {
  memo = null;
}
