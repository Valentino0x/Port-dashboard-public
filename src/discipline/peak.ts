/**
 * The giveback rule's day peak (Playbook Phase 3, amendment A5): one row per
 * ET date holding the day's peak REALIZED P&L and the last two confirmed
 * readings, so a restart keeps the peak, plus the daily stop's last reading
 * for the post-close review. Written only by the
 * discipline monitor's once-a-minute pass (evaluateDisciplineAlerts); every
 * reader just reads. Created lazily (the calendar/schema.ts pattern), so a
 * database that never ran the monitor in session holds no such table.
 * Recomputable from the day's readings, so the hand-off reports it as info only.
 *
 * `basis`: 'realized' since 2026-11-27. A row without one was recorded when
 * the rule read the NAV-delta day P&L (open marks included): its peak isn't a
 * realized peak, so readPeak leaves it out and the monitor starts that day's
 * realized peak fresh; its `last` is still the stop's reading (readDayPnl).
 *
 * `day_basis`: what the stop's reading (`day_pnl`) measured. 'realized' since
 * 2026-12-04, when the daily stop moved to realized P&L too; a row without one
 * holds the NAV-delta day P&L the stop read before (readDayPnl says 'nav').
 */
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import type { PeakRow } from './rules';

const DDL = `
  CREATE TABLE IF NOT EXISTS discipline_day_peak (
    et_date TEXT PRIMARY KEY,
    peak REAL, peak_at TEXT,
    prev REAL, prev_at TEXT,
    last REAL, last_at TEXT,
    updated_at TEXT NOT NULL,
    basis TEXT,
    day_pnl REAL, day_pnl_at TEXT,
    day_basis TEXT
  );
`;

/** Columns added after the table first shipped (2026-11-23): basis and the stop's reading 2026-11-27, day_basis 2026-12-04. */
const ADDED: [string, string][] = [['basis', 'TEXT'], ['day_pnl', 'REAL'], ['day_pnl_at', 'TEXT'], ['day_basis', 'TEXT']];

let ensured: Database.Database | null = null;

/** Create the table (or add the later columns) on this DB handle once; returns the handle. */
export function ensurePeakTable(db: Database.Database = getDb()): Database.Database {
  if (ensured === db) return db;
  db.exec(DDL);
  const have = new Set((db.prepare(`PRAGMA table_info(discipline_day_peak)`).all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of ADDED) if (!have.has(name)) db.exec(`ALTER TABLE discipline_day_peak ADD COLUMN ${name} ${type}`);
  ensured = db;
  return db;
}

interface Stored {
  peak: number | null; peak_at: string | null; prev: number | null; prev_at: string | null; last: number | null; last_at: string | null;
  basis: string | null; day_pnl: number | null; day_pnl_at: string | null; day_basis: string | null;
}

function stored(date: string): Stored | undefined {
  return ensurePeakTable().prepare(`
    SELECT peak, peak_at, prev, prev_at, last, last_at, basis, day_pnl, day_pnl_at, day_basis FROM discipline_day_peak WHERE et_date = ?`).get(date) as Stored | undefined;
}

/** The day's realized-P&L giveback row; null before its first realized reading (or on a day recorded on the NAV basis). */
export function readPeak(date: string): PeakRow | null {
  const r = stored(date);
  return r && r.basis === 'realized'
    ? { peak: r.peak, peakAt: r.peak_at, prev: r.prev, prevAt: r.prev_at, last: r.last, lastAt: r.last_at }
    : null;
}

/** What a stop reading measured: realized P&L (from 2026-12-04) or the NAV-delta day P&L (before). */
export type DayPnlBasis = 'realized' | 'nav';

/** The daily stop's last confirmed reading, its time and what it measured; null when the monitor recorded nothing that day. */
export function readDayPnl(date: string): { pnl: number | null; at: string | null; basis: DayPnlBasis } | null {
  const r = stored(date);
  if (!r) return null;
  if (r.basis !== 'realized') return { pnl: r.last, at: r.last_at, basis: 'nav' };
  return { pnl: r.day_pnl, at: r.day_pnl_at, basis: r.day_basis === 'realized' ? 'realized' : 'nav' };
}

/** Write the day's realized giveback row and, when given, the stop's reading (realized P&L since 2026-12-04). */
export function writePeak(date: string, row: PeakRow, day: { pnl: number; at: string } | null = null): void {
  ensurePeakTable().prepare(`
    INSERT INTO discipline_day_peak (et_date, peak, peak_at, prev, prev_at, last, last_at, updated_at, basis, day_pnl, day_pnl_at, day_basis)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'realized', ?, ?, ?)
    ON CONFLICT(et_date) DO UPDATE SET peak = excluded.peak, peak_at = excluded.peak_at, prev = excluded.prev, prev_at = excluded.prev_at,
      last = excluded.last, last_at = excluded.last_at, updated_at = excluded.updated_at, basis = excluded.basis,
      day_pnl = excluded.day_pnl, day_pnl_at = excluded.day_pnl_at, day_basis = excluded.day_basis`)
    .run(date, row.peak, row.peakAt, row.prev, row.prevAt, row.last, row.lastAt, new Date().toISOString(), day?.pnl ?? null, day?.at ?? null, day ? 'realized' : null);
}
