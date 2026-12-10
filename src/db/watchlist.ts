/**
 * The ticker watchlist (Playbook → Checklist, under the session): read by the
 * checklist's watchlist source and suggestions and by the Flow Feed's 'watchlist'
 * alert rule. Until 2026-11-25 this file also stored the AI Morning Brief, which
 * was removed at the owner's request.
 */
import { getDb } from './schema';

export interface WatchlistEntry {
  id: number;
  ticker: string;
  note: string | null;
  addedAt: string;
}

interface WatchlistRow {
  id: number;
  ticker: string;
  note: string | null;
  added_at: string;
}

function rowToEntry(r: WatchlistRow): WatchlistEntry {
  return { id: r.id, ticker: r.ticker, note: r.note, addedAt: r.added_at };
}

export function getWatchlist(): WatchlistEntry[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM watchlist ORDER BY ticker ASC').all() as WatchlistRow[];
  return rows.map(rowToEntry);
}

export function addWatchlistTicker(ticker: string, note: string | null): WatchlistEntry {
  const db = getDb();
  const upper = ticker.trim().toUpperCase();
  db.prepare(`
    INSERT INTO watchlist (ticker, note) VALUES (?, ?)
    ON CONFLICT(ticker) DO UPDATE SET note = excluded.note
  `).run(upper, note);
  const row = db.prepare('SELECT * FROM watchlist WHERE ticker = ?').get(upper) as WatchlistRow;
  return rowToEntry(row);
}

export function removeWatchlistTicker(ticker: string): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM watchlist WHERE ticker = ?').run(ticker.trim().toUpperCase());
  return result.changes > 0;
}

/** Delete every watchlist entry. Returns the number of rows removed. */
export function clearWatchlist(): number {
  const db = getDb();
  return db.prepare('DELETE FROM watchlist').run().changes;
}

