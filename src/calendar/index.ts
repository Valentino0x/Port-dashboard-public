/**
 * Calendar lifecycle, started from src/index.ts:
 *   econ fetch   startup catch-up (forward window + backfill) after 75 s, then
 *                every morning from 8 AM ET once per day (forward window, plus
 *                whatever backfill is left), checked every 10 minutes.
 *   alerts       every 10 minutes: 'econ-event' (in-app, 7 AM–8 PM ET) for
 *                held index / metals futures; 'futures-expiry' once a day from
 *                8 AM ET for held contracts near first notice / last trade.
 * Dependencies come in as functions (like the discipline monitor) so this
 * module never imports the alert engine or the portfolio engine itself.
 */
import type { DashboardSnapshot } from '../brokers/types';
import { etClock } from '../util/market-hours';
import { econStatus, refreshEcon } from './econ';
import { econHeatLines } from './heat-lines';
import { econEventAlerts, futuresExpiryAlerts, type AlertInput } from './alerts';

let econTimer: NodeJS.Timeout | null = null;
let alertTimer: NodeJS.Timeout | null = null;
let startTimer: NodeJS.Timeout | null = null;
let alertStartTimer: NodeJS.Timeout | null = null;
let lastExpiryCheck: string | null = null;

const CHECK_EVERY_MS = 10 * 60_000;
const DAILY_FROM_MIN = 8 * 60;

export function startCalendar(deps: {
  snapshot: () => Promise<DashboardSnapshot>;
  emit: (a: AlertInput) => unknown;
}): void {
  if (econTimer) return;

  const runEcon = () => {
    const { ymd } = etClock();
    void refreshEcon({ today: ymd }).catch((err) => console.warn('[calendar] econ refresh failed:', String(err)));
  };
  startTimer = setTimeout(runEcon, 75_000);
  econTimer = setInterval(() => {
    const { ymd, minutes } = etClock();
    const s = econStatus();
    if (!s.running && minutes >= DAILY_FROM_MIN && s.lastForwardDate !== ymd) runEcon();
  }, CHECK_EVERY_MS);

  const runAlerts = async () => {
    const now = new Date();
    const { ymd, minutes } = etClock(now);
    const econWindow = minutes >= 7 * 60 && minutes < 20 * 60;
    const expiryDue = minutes >= DAILY_FROM_MIN && lastExpiryCheck !== ymd;
    if (!econWindow && !expiryDue) return;
    try {
      const snap = await deps.snapshot();
      if (econWindow) {
        try {
          for (const a of econEventAlerts(econHeatLines(snap.positions, now), ymd)) deps.emit(a);
        } catch (err) {
          console.warn('[calendar] econ-event check failed:', String(err));
        }
      }
      if (expiryDue) {
        for (const a of futuresExpiryAlerts(snap.positions, ymd)) deps.emit(a);
        lastExpiryCheck = ymd;
      }
    } catch (err) {
      console.warn('[calendar] alert check failed:', String(err));
    }
  };
  alertTimer = setInterval(() => { void runAlerts(); }, CHECK_EVERY_MS);
  alertStartTimer = setTimeout(() => { void runAlerts(); }, 120_000);
  console.log('[calendar] Econ calendar daily from 8 AM ET (backfill in the background); econ-event / futures-expiry checks every 10 min.');
}

export function stopCalendar(): void {
  if (econTimer) clearInterval(econTimer);
  if (alertTimer) clearInterval(alertTimer);
  if (startTimer) clearTimeout(startTimer);
  if (alertStartTimer) clearTimeout(alertStartTimer);
  econTimer = alertTimer = startTimer = alertStartTimer = null;
}
