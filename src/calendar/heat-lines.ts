/**
 * "Major release tomorrow: CPI 8:30 AM — typical range $X on your size" for
 * held index and metals futures (/NQ /MNQ /ES /MES /GC /MGC /SI /SIL). A line
 * appears when a major US release (econ.ts MAJOR_RELEASES) falls between now
 * and the close (5 PM ET) of the next session after today — the window a
 * position held now is exposed to without another decision. The $ figure is
 * the release type's median range in ATRs × today's ATR × the family's net
 * point value (econ.ts). Read by computeHeat (risk/heat.ts) and by the
 * in-app 'econ-event' alert (calendar/index.ts).
 */
import type { UnifiedPosition } from '../brokers/types';
import { etToday, nextTradingDay } from '../util/market-hours';
import {
  RELEASE_LABEL, clock12, dollarsOnSize, econEvents, etInstant, familySizes, getReleaseRanges,
  type EconEventRow, type ReleaseRangeTable,
} from './econ';

export interface EconHeatLine {
  release: string;
  label: string;
  /** The first matching event of the release (e.g. 'Core CPI'). */
  event: string;
  date: string;
  time_et: string | null;
  /** 'today' | 'tomorrow' | weekday + date when the next session is further out. */
  when: string;
  family: string;
  contracts: string[];
  /** Net point value held in the family (Σ qty × multiplier). */
  pointValue: number;
  /** Median release-day range ÷ ATR14 over the stored history. */
  atrUnits: number | null;
  /** Typical release-day range in $ on the current size. */
  typicalRange: number | null;
  text: string;
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function whenLabel(date: string, today: string): string {
  if (date === today) return 'today';
  const t = new Date(`${today}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  if (t.toISOString().slice(0, 10) === date) return 'tomorrow';
  return `${WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()]} ${date.slice(5)}`;
}

const fmtUsd = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;

/**
 * Pure core: lines for the releases in `events` (already limited to the
 * window) against the held families.
 */
export function buildEconHeatLines(
  events: EconEventRow[],
  sizes: Record<string, { pointValue: number; contracts: string[] }>,
  table: ReleaseRangeTable | null,
  today: string,
): EconHeatLine[] {
  const held = Object.entries(sizes).filter(([, s]) => s.contracts.length > 0);
  if (held.length === 0) return [];
  // One line per release occurrence (date + key) per family; the first event names it.
  const firsts = new Map<string, EconEventRow>();
  for (const e of events) {
    if (!e.release) continue;
    const k = `${e.date}|${e.release}`;
    if (!firsts.has(k)) firsts.set(k, e);
  }
  const out: EconHeatLine[] = [];
  for (const e of firsts.values()) {
    for (const [family, s] of held) {
      const stat = table?.releases.find((r) => r.release === e.release)?.families.find((f) => f.family === family);
      const typical = table ? dollarsOnSize(table, e.release!, family, s.pointValue) : null;
      const label = RELEASE_LABEL[e.release!] ?? e.event;
      const when = whenLabel(e.date, today);
      out.push({
        release: e.release!,
        label,
        event: e.event,
        date: e.date,
        time_et: e.time_et,
        when,
        family,
        contracts: s.contracts,
        pointValue: s.pointValue,
        atrUnits: stat?.atrRelease ?? null,
        typicalRange: typical,
        text: `major release ${when}: ${label} ${clock12(e.time_et)} — typical range ${typical != null ? fmtUsd(typical) : 'n/a'} on your ${family} size (${s.contracts.join(', ')})`,
      });
    }
  }
  return out.sort((a, b) => (a.date + (a.time_et ?? '') < b.date + (b.time_et ?? '') ? -1 : 1));
}

/** The window's end: 5 PM ET on the next session after today. */
export function windowEnd(today: string): string {
  return nextTradingDay(today);
}

/** Lines for the live positions (DB reads: econ_events, idea_bars via the cached range table). */
export function econHeatLines(positions: UnifiedPosition[], now = new Date()): EconHeatLine[] {
  const sizes = familySizes(positions);
  if (!Object.values(sizes).some((s) => s.contracts.length > 0)) return [];
  const today = etToday(now);
  const end = windowEnd(today);
  const nowMs = now.getTime();
  const endMs = etInstant(end, '17:00');
  const events = econEvents(today, end, { usOnly: true, minImportance: 3 }).filter((e) => {
    const t = etInstant(e.date, e.time_et ?? '09:30');
    // Today's releases that already printed are past; an untimed one counts all day.
    return (e.time_et == null ? etInstant(e.date, '23:59') : t) >= nowMs && t <= endMs;
  });
  if (events.length === 0) return [];
  let table: ReleaseRangeTable | null = null;
  try { table = getReleaseRanges(); } catch { table = null; }
  return buildEconHeatLines(events, sizes, table, today);
}
