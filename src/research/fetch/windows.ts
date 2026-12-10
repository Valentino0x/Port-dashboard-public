/**
 * When the research fetch job must not call TradeStation (pure). It shares
 * the backend's token and its 429 backoff with everything else, so it stays
 * out of the hours the backend's own jobs use barcharts and quotes. ET wall
 * clock, [from, to):
 *
 *   07:20-07:40  trading days  the 07:30 Morning Checklist read
 *   09:15-16:15  trading days  market hours: the quote poll, JACK, the Shadow
 *                              engine, the 16:10 closes (the morning run ends 09:15)
 *   16:25-17:35  every day     the 16:30 stretch / crash / bottom-watch downloads,
 *                              futures and FX at 17:15, the Playbook post-close
 *                              run at 17:20, flow outcomes at 17:30
 *   19:45-21:45  every day     the 20:00 Idea Engine scan, the JACK pipeline and
 *                              filing pass, the Playbook evening run, the 20:10
 *                              chart capture, the 21:30 backup
 *
 * The job pauses at the start of a window and resumes by itself at its end.
 */
import { etWallToUtcMs } from '../../util/et-wall';
import { etClock, isTradingDay } from '../../util/market-hours';

export interface PauseWindow {
  /** Minutes after ET midnight, [from, to). */
  from: number;
  to: number;
  tradingDaysOnly: boolean;
  label: string;
}

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const row = (from: string, to: string, tradingDaysOnly: boolean, label: string): PauseWindow =>
  ({ from: hm(from), to: hm(to), tradingDaysOnly, label: `${label} (${from}-${to} ET)` });

export const PAUSE_WINDOWS: PauseWindow[] = [
  row('07:20', '07:40', true, 'the morning checklist read'),
  row('09:15', '16:15', true, 'market hours'),
  row('16:25', '17:35', false, 'the post-close downloads'),
  row('19:45', '21:45', false, 'the nightly scan and pipeline'),
];

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export interface Pause { until: Date; reason: string }

/** The window `now` falls in, with the instant it ends; null when fetching is allowed. */
export function pauseAt(now: Date, windows: PauseWindow[] = PAUSE_WINDOWS): Pause | null {
  const { ymd, minutes } = etClock(now);
  for (const w of windows) {
    if (minutes < w.from || minutes >= w.to) continue;
    if (w.tradingDaysOnly && !isTradingDay(ymd)) continue;
    return { until: new Date(etWallToUtcMs(ymd, hhmm(w.to))), reason: w.label };
  }
  return null;
}
