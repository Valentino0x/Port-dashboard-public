/**
 * Checks on a database copy (a backup's snapshot, or a restored one), opened
 * read-only on its own connection and closed before returning.
 *
 * integrity_check, not quick_check: quick_check skips matching every index
 * against its table, which is exactly the damage a copy made while the backend
 * writes could carry. It runs in the backup's own process, never on the
 * backend's event loop, and costs seconds: on a 561 MB synthetic database
 * (1.5 M rows under two indexes, 150 MB of blobs) integrity_check took 14 s
 * against quick_check's 0.7 s, and VACUUM INTO 2 s (2026-11-24).
 */
import Database from 'better-sqlite3';

/** The tables whose row counts a backup records and a restore prints: what can't be rebuilt from a broker. */
export const KEY_TABLES = ['fills', 'closed_trades', 'playbook_reviews', 'playbook_entries', 'checklist_sessions', 'rc_setups'];

/** 'ok', or the first problems PRAGMA integrity_check reports. */
export function integrityCheck(file: string): string {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = (db.pragma('integrity_check') as Array<Record<string, unknown>>).map((r) => String(Object.values(r)[0]));
    return rows.length === 1 && rows[0] === 'ok' ? 'ok' : rows.slice(0, 3).join('; ').slice(0, 500) || 'no answer';
  } finally {
    db.close();
  }
}

/** Row counts of KEY_TABLES; null for a table the database doesn't have. */
export function tableCounts(file: string, tables = KEY_TABLES): Record<string, number | null> {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const out: Record<string, number | null> = {};
    for (const t of tables) {
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
      out[t] = has ? (db.prepare(`SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}"`).get() as { n: number }).n : null;
    }
    return out;
  } finally {
    db.close();
  }
}
