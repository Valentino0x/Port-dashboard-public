/**
 * The Risk tab's Calendar view in one payload: the next 10 sessions' major US
 * releases (consensus / previous, typical range in $ on the current futures
 * size), the mechanics dates, held contracts' FND / LTD countdowns, the heat
 * lines and the econ fetch status.
 */
import type { UnifiedPosition } from '../brokers/types';
import { etToday, isTradingDay, nextTradingDay } from '../util/market-hours';
import {
  RANGE_FAMILIES, RELEASE_LABEL, econEvents, econStatus, familySizes, getReleaseRanges,
  type EconStatus, type ReleaseRangeTable,
} from './econ';
import { calendarDb } from './schema';
import { addDays, businessDaysUntil, mechanicsEvents, type MechanicsEvent } from './mechanics';
import { heldContracts, type HeldContract } from './alerts';
import { econHeatLines, type EconHeatLine } from './heat-lines';

export interface ReleaseRow {
  date: string;
  time_et: string | null;
  release: string;
  label: string;
  events: { event: string; actual: string | null; consensus: string | null; previous: string | null }[];
  ranges: { family: string; atrUnits: number | null; ratio: number | null; perContract: number | null; onSize: number }[];
}

export interface ContractRow extends HeldContract {
  sessionsToFnd: number | null;
  sessionsToLtd: number;
  sessionsToRoll: number | null;
}

export interface CalendarOverview {
  asOf: string;
  today: string;
  sessions: string[];
  releases: ReleaseRow[];
  sizes: Record<string, { pointValue: number; contracts: string[] }>;
  ranges: ReleaseRangeTable | null;
  mechanics: (MechanicsEvent & { sessionsAway: number })[];
  contracts: ContractRow[];
  heat: EconHeatLine[];
  econ: EconStatus;
  /** Sessions in the window no stored response covers yet (their releases can't be listed). */
  uncovered: string[];
}

/** Of `days`, the ones no calibrated response landed on. */
export function uncoveredDays(days: string[]): string[] {
  if (days.length === 0) return [];
  try {
    const rows = calendarDb().prepare('SELECT DISTINCT events_date AS d FROM econ_days WHERE events_date BETWEEN ? AND ?')
      .all(days[0], days[days.length - 1]) as { d: string }[];
    const have = new Set(rows.map((r) => r.d));
    return days.filter((d) => !have.has(d));
  } catch {
    return days;
  }
}

/** The next n sessions, starting today when today is one. */
export function nextSessions(today: string, n = 10): string[] {
  const out: string[] = [];
  let d = isTradingDay(today) ? today : nextTradingDay(today);
  while (out.length < n) { out.push(d); d = nextTradingDay(d); }
  return out;
}

export function calendarOverview(positions: UnifiedPosition[], now = new Date()): CalendarOverview {
  const today = etToday(now);
  const sessions = nextSessions(today, 10);
  const from = today;
  const to = sessions[sessions.length - 1];
  const sizes = familySizes(positions);
  let ranges: ReleaseRangeTable | null = null;
  try { ranges = getReleaseRanges(); } catch { ranges = null; }

  const grouped = new Map<string, ReleaseRow>();
  for (const e of econEvents(from, to, { usOnly: true, minImportance: 3 })) {
    if (!e.release) continue;
    const k = `${e.date}|${e.release}`;
    let row = grouped.get(k);
    if (!row) {
      row = {
        date: e.date,
        time_et: e.time_et,
        release: e.release,
        label: RELEASE_LABEL[e.release] ?? e.event,
        events: [],
        ranges: RANGE_FAMILIES.map((f) => {
          const stat = ranges?.releases.find((r) => r.release === e.release)?.families.find((x) => x.family === f.family);
          const atr = ranges?.atrNow[f.family];
          const perContract = stat?.atrRelease != null && atr?.atr != null ? stat.atrRelease * atr.atr * atr.pointValue : null;
          const onSize = stat?.atrRelease != null && atr?.atr != null ? stat.atrRelease * atr.atr * Math.abs(sizes[f.family]?.pointValue ?? 0) : 0;
          return { family: f.family, atrUnits: stat?.atrRelease ?? null, ratio: stat?.ratio ?? null, perContract, onSize };
        }),
      };
      grouped.set(k, row);
    }
    row.events.push({ event: e.event, actual: e.actual, consensus: e.consensus, previous: e.previous });
  }

  const mechanics = mechanicsEvents(from, addDays(today, 60)).map((m) => ({ ...m, sessionsAway: businessDaysUntil(today, m.date) }));
  const contracts: ContractRow[] = heldContracts(positions, Number(today.slice(0, 4))).map((c) => ({
    ...c,
    sessionsToFnd: c.fnd ? businessDaysUntil(today, c.fnd) : null,
    sessionsToLtd: businessDaysUntil(today, c.ltd),
    sessionsToRoll: c.roll ? businessDaysUntil(today, c.roll) : null,
  }));

  let heat: EconHeatLine[] = [];
  try { heat = econHeatLines(positions, now); } catch { heat = []; }

  return {
    asOf: now.toISOString(),
    today,
    sessions,
    releases: [...grouped.values()],
    sizes,
    ranges,
    mechanics,
    contracts,
    heat,
    econ: econStatus(),
    uncovered: uncoveredDays(sessions),
  };
}
