/**
 * Query layer for vol_regime_daily — one row per session, the last vol-regime
 * reading taken while it ran (src/vol/monitor.ts).
 */
import { getDb } from './schema';

export interface VolDayRow {
  date: string;
  recorded_at: string;
  vix: number | null;
  vix9d: number | null;
  vix3m: number | null;
  vix6m: number | null;
  vvix: number | null;
  skew_index: number | null;
  rr25_30d: number | null;
  atm_iv_30d: number | null;
  put25_iv_30d: number | null;
  call25_iv_30d: number | null;
  front_forward: number | null;
  front_expiry: string | null;
  /** Per-expiry summary (no smile points), JSON. */
  expiries_json: string | null;
}

export function upsertVolDay(row: VolDayRow): void {
  getDb().prepare(`
    INSERT INTO vol_regime_daily (
      date, recorded_at, vix, vix9d, vix3m, vix6m, vvix, skew_index,
      rr25_30d, atm_iv_30d, put25_iv_30d, call25_iv_30d, front_forward, front_expiry, expiries_json
    ) VALUES (
      @date, @recorded_at, @vix, @vix9d, @vix3m, @vix6m, @vvix, @skew_index,
      @rr25_30d, @atm_iv_30d, @put25_iv_30d, @call25_iv_30d, @front_forward, @front_expiry, @expiries_json
    )
    ON CONFLICT(date) DO UPDATE SET
      recorded_at = excluded.recorded_at, vix = excluded.vix, vix9d = excluded.vix9d,
      vix3m = excluded.vix3m, vix6m = excluded.vix6m, vvix = excluded.vvix,
      skew_index = excluded.skew_index, rr25_30d = excluded.rr25_30d,
      atm_iv_30d = excluded.atm_iv_30d, put25_iv_30d = excluded.put25_iv_30d,
      call25_iv_30d = excluded.call25_iv_30d, front_forward = excluded.front_forward,
      front_expiry = excluded.front_expiry, expiries_json = excluded.expiries_json
  `).run(row);
}

/** Ascending by date; latest last. */
export function volHistory(limit = 1300): VolDayRow[] {
  const rows = getDb()
    .prepare('SELECT * FROM vol_regime_daily ORDER BY date DESC LIMIT ?')
    .all(limit) as VolDayRow[];
  return rows.reverse();
}

/** The latest recorded session strictly before `date`. */
export function volDayBefore(date: string): VolDayRow | null {
  return (getDb()
    .prepare('SELECT * FROM vol_regime_daily WHERE date < ? ORDER BY date DESC LIMIT 1')
    .get(date) as VolDayRow | undefined) ?? null;
}
