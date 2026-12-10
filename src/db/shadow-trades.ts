/**
 * Query layer for shadow_trades — the Shadow Trade Engine's simulated
 * brackets. Tables are created centrally in schema.ts.
 */
import { getDb } from './schema';

export interface ShadowTradeRow {
  id: number;
  hit_id: number | null;
  scan_date: string;
  period_id: string;
  ticker: string;
  setup_key: string;
  setup_name: string;
  score: number;
  side: 'long' | 'short';
  entry_kind: 'stop' | 'limit';
  /** 'void' = should never have existed (scanner defect); see voidTrades. */
  status: 'armed' | 'open' | 'closed' | 'expired' | 'void';
  entry_price: number;
  stop_price: number;
  target_price: number;
  quantity: number;
  risk_usd: number;
  expires_on: string;
  armed_at: string;
  filled_at: string | null;
  fill_price: number | null;
  exited_at: string | null;
  exit_price: number | null;
  exit_reason: 'stop' | 'target' | 'manual' | null;
  resolved_by: 'quote' | 'bar' | null;
  pnl_usd: number | null;
  r_multiple: number | null;
  /** Best/worst prices observed while open — see updateExcursion. */
  mfe_price: number | null;
  mae_price: number | null;
  void_reason: string | null;
  voided_from: 'armed' | 'open' | 'closed' | 'expired' | null;
  voided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ArmSpec {
  hitId: number;
  scanDate: string;
  periodId: string;
  ticker: string;
  setupKey: string;
  setupName: string;
  score: number;
  side: 'long' | 'short';
  entryKind: 'stop' | 'limit';
  entry: number;
  stop: number;
  target: number;
  quantity: number;
  riskUsd: number;
  expiresOn: string;
  /** Below the nightly arming budget: refresh an existing still-armed row's
   *  drifted levels, but never create a new bracket. */
  refreshOnly?: boolean;
}

/**
 * Arm brackets for a scan night. Idempotent: a re-fired hit for the same
 * (ticker, setup, period) refreshes the still-armed row's levels (HTF bands
 * drift as the developing week/month bar updates) and never touches a row
 * that has already filled, closed, or expired.
 */
export function armTrades(specs: ArmSpec[]): { armed: number; refreshed: number; untouched: number } {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO shadow_trades (
      hit_id, scan_date, period_id, ticker, setup_key, setup_name, score,
      side, entry_kind, entry_price, stop_price, target_price,
      quantity, risk_usd, expires_on
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ticker, setup_key, period_id) DO UPDATE SET
      hit_id = excluded.hit_id, scan_date = excluded.scan_date,
      score = excluded.score, side = excluded.side, entry_price = excluded.entry_price,
      stop_price = excluded.stop_price, target_price = excluded.target_price,
      quantity = excluded.quantity, risk_usd = excluded.risk_usd,
      expires_on = excluded.expires_on, updated_at = datetime('now')
    WHERE shadow_trades.status = 'armed'
  `);
  // Refresh-only path: drifted levels update a still-armed row, no insert.
  // `side` refreshes with the levels, so a row can never hold one side's
  // levels under the other's label (an inverted bracket "stops out" at 0R
  // the instant it fills). Since 2026-10-19 an HTF tag's direction comes
  // from the side its streak ran on, fixed for the whole period, so this is
  // a guard rather than a nightly event.
  const refresh = db.prepare(`
    UPDATE shadow_trades SET
      hit_id = ?, scan_date = ?, score = ?, side = ?, entry_price = ?, stop_price = ?,
      target_price = ?, quantity = ?, risk_usd = ?, expires_on = ?,
      updated_at = datetime('now')
    WHERE ticker = ? AND setup_key = ? AND period_id = ? AND status = 'armed'
  `);
  let armed = 0;
  let refreshed = 0;
  let untouched = 0;
  db.transaction((list: ArmSpec[]) => {
    for (const s of list) {
      if (s.refreshOnly) {
        const changes = refresh.run(
          s.hitId, s.scanDate, s.score, s.side, s.entry, s.stop, s.target,
          s.quantity, s.riskUsd, s.expiresOn,
          s.ticker, s.setupKey, s.periodId,
        ).changes;
        if (changes > 0) refreshed++;
        continue; // no armed row for this period → nothing to do below budget
      }
      const existing = db
        .prepare('SELECT id FROM shadow_trades WHERE ticker = ? AND setup_key = ? AND period_id = ?')
        .get(s.ticker, s.setupKey, s.periodId) as { id: number } | undefined;
      const changes = insert.run(
        s.hitId, s.scanDate, s.periodId, s.ticker, s.setupKey, s.setupName, s.score,
        s.side, s.entryKind, s.entry, s.stop, s.target,
        s.quantity, s.riskUsd, s.expiresOn,
      ).changes;
      // The status='armed' guard suppresses the DO UPDATE for rows already
      // open/closed/expired — those re-fired hits touch nothing.
      if (!existing) armed++;
      else if (changes > 0) refreshed++;
      else untouched++;
    }
  })(specs);
  return { armed, refreshed, untouched };
}

/**
 * Expire the still-armed bracket of one (ticker, setup, period) — used when
 * a re-fired hit's current bracket is no longer tradeable at our sizing, so
 * the stale levels must not stay live. Returns true if a row was expired.
 */
export function expireArmedBracket(ticker: string, setupKey: string, periodId: string): boolean {
  return getDb()
    .prepare(`
      UPDATE shadow_trades SET status = 'expired', updated_at = datetime('now')
      WHERE ticker = ? AND setup_key = ? AND period_id = ? AND status = 'armed'
    `)
    .run(ticker, setupKey, periodId).changes > 0;
}

/**
 * Retire every still-armed bracket on one side — the SHADOW.LONG_ONLY
 * cutover. Open positions are untouched: they manage to their exit like
 * any other trade. Returns the number of rows expired.
 */
export function expireArmedBySide(side: 'long' | 'short'): number {
  return getDb()
    .prepare(`
      UPDATE shadow_trades SET status = 'expired', updated_at = datetime('now')
      WHERE side = ? AND status = 'armed'
    `)
    .run(side).changes;
}

/** The intraday watcher's working set: everything armed or open. */
export function watchRows(): ShadowTradeRow[] {
  return getDb()
    .prepare("SELECT * FROM shadow_trades WHERE status IN ('armed','open') ORDER BY score DESC")
    .all() as ShadowTradeRow[];
}

/** Armed/open rows from scan nights before `scanDate` — the bar-reconciliation set. */
export function pendingReconciliation(scanDate: string): ShadowTradeRow[] {
  return getDb()
    .prepare("SELECT * FROM shadow_trades WHERE scan_date < ? AND status IN ('armed','open')")
    .all(scanDate) as ShadowTradeRow[];
}

/** A bar event's timestamp: the session's ET close expressed as a UTC-ish
 *  datetime. What matters is that etDateOf() round-trips to the session date
 *  (20:00 UTC = 3–4 PM ET year-round), so reconciliation resumes correctly. */
function sessionStamp(sessionDate: string | undefined): string | null {
  return sessionDate ? `${sessionDate} 20:00:00` : null;
}

/**
 * Simulated entry fill: armed → open. Bar-resolved fills pass the fill bar's
 * session date so filled_at reflects the session the fill belongs to — later
 * reconciliation walks resume from the fill BAR, not the reconcile wall clock.
 */
export function fillTrade(id: number, fillPrice: number, source: 'quote' | 'bar', sessionDate?: string): void {
  getDb()
    .prepare(`
      UPDATE shadow_trades SET status = 'open', fill_price = ?,
        filled_at = COALESCE(?, datetime('now')),
        resolved_by = ?, updated_at = datetime('now')
      WHERE id = ? AND status = 'armed'
    `)
    .run(fillPrice, sessionStamp(sessionDate), source, id);
}

/** Simulated exit: open → closed. resolved_by degrades to 'bar' if either leg was bar-resolved. */
export function closeTrade(
  id: number,
  patch: {
    exitPrice: number;
    reason: 'stop' | 'target' | 'manual';
    pnlUsd: number;
    rMultiple: number;
    source: 'quote' | 'bar';
    sessionDate?: string;
  },
): void {
  getDb()
    .prepare(`
      UPDATE shadow_trades SET status = 'closed', exit_price = ?, exit_reason = ?,
        exited_at = COALESCE(?, datetime('now')), pnl_usd = ?, r_multiple = ?,
        resolved_by = CASE WHEN resolved_by = 'bar' OR ? = 'bar' THEN 'bar' ELSE 'quote' END,
        updated_at = datetime('now')
      WHERE id = ? AND status = 'open'
    `)
    .run(patch.exitPrice, patch.reason, sessionStamp(patch.sessionDate), patch.pnlUsd, patch.rMultiple, patch.source, id);
}

/**
 * Widen a trade's favorable/adverse price extremes. side-agnostic: the caller
 * passes candidate prices and the direction decides which comparison wins, so
 * quote prints (one price) and bars (high+low) share one code path.
 */
export function updateExcursion(id: number, side: 'long' | 'short', high: number, low: number): void {
  const favorable = side === 'long' ? high : low;
  const adverse = side === 'long' ? low : high;
  const better = side === 'long' ? 'MAX' : 'MIN';
  const worse = side === 'long' ? 'MIN' : 'MAX';
  getDb()
    .prepare(`
      UPDATE shadow_trades SET
        mfe_price = ${better}(COALESCE(mfe_price, ?), ?),
        mae_price = ${worse}(COALESCE(mae_price, ?), ?)
      WHERE id = ? AND status = 'open'
    `)
    .run(favorable, favorable, adverse, adverse, id);
}

/**
 * Void rows that should never have existed — e.g. brackets the 10 EMA scanner
 * armed on the wrong side before 2026-10-19. The row is kept for the record
 * with the status it had (voided_from); 'void' is outside every status the
 * engine, the stats and the book read, and every transition is guarded by a
 * status match, so a voided row never counts and is never touched again.
 * Returns the number of rows voided (already-void rows are skipped).
 */
export function voidTrades(ids: number[], reason: string): number {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE shadow_trades SET voided_from = status, status = 'void', void_reason = ?,
      voided_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND status != 'void'
  `);
  let n = 0;
  db.transaction(() => {
    for (const id of ids) n += stmt.run(reason, id).changes;
  })();
  return n;
}

/** Voided rows by reason — the book shows what was taken out and why. */
export function voidedSummary(): { reason: string; count: number; closed: number; open: number }[] {
  return getDb()
    .prepare(`
      SELECT COALESCE(void_reason, '') AS reason, COUNT(*) AS count,
        SUM(CASE WHEN voided_from = 'closed' THEN 1 ELSE 0 END) AS closed,
        SUM(CASE WHEN voided_from = 'open' THEN 1 ELSE 0 END) AS open
      FROM shadow_trades WHERE status = 'void'
      GROUP BY void_reason ORDER BY count DESC
    `)
    .all() as { reason: string; count: number; closed: number; open: number }[];
}

/** Expire one armed bracket that never filled. */
export function expireTrade(id: number): void {
  getDb()
    .prepare(`
      UPDATE shadow_trades SET status = 'expired', updated_at = datetime('now')
      WHERE id = ? AND status = 'armed'
    `)
    .run(id);
}

export function getShadowTrade(id: number): ShadowTradeRow | null {
  return (getDb().prepare('SELECT * FROM shadow_trades WHERE id = ?').get(id) ?? null) as ShadowTradeRow | null;
}

export function recentClosed(limit = 200): ShadowTradeRow[] {
  return getDb()
    .prepare("SELECT * FROM shadow_trades WHERE status = 'closed' ORDER BY exited_at DESC LIMIT ?")
    .all(limit) as ShadowTradeRow[];
}

export function recentExpired(limit = 50): ShadowTradeRow[] {
  return getDb()
    .prepare("SELECT * FROM shadow_trades WHERE status = 'expired' ORDER BY updated_at DESC LIMIT ?")
    .all(limit) as ShadowTradeRow[];
}

export interface ShadowStatsRow {
  setup_key: string | null; // null = overall
  trades: number;
  wins: number;
  losses: number;
  win_rate: number | null;
  avg_r: number | null;
  total_r: number | null;
  total_pnl: number | null;
  quote_resolved: number;
}

/** Expectancy aggregates over closed trades — overall row (setup_key null) plus per-setup rows. */
export function bookStats(): ShadowStatsRow[] {
  const db = getDb();
  const select = (groupBy: boolean) => `
    SELECT ${groupBy ? 'setup_key' : 'NULL AS setup_key'},
      COUNT(*) AS trades,
      SUM(CASE WHEN r_multiple > 0 THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN r_multiple <= 0 THEN 1 ELSE 0 END) AS losses,
      ROUND(AVG(CASE WHEN r_multiple > 0 THEN 1.0 ELSE 0.0 END), 3) AS win_rate,
      ROUND(AVG(r_multiple), 3) AS avg_r,
      ROUND(SUM(r_multiple), 2) AS total_r,
      ROUND(SUM(pnl_usd), 2) AS total_pnl,
      SUM(CASE WHEN resolved_by = 'quote' THEN 1 ELSE 0 END) AS quote_resolved
    FROM shadow_trades WHERE status = 'closed'
    ${groupBy ? 'GROUP BY setup_key' : ''}
  `;
  const overall = (db.prepare(select(false)).all() as ShadowStatsRow[]).filter((r) => r.trades > 0);
  const bySetup = db.prepare(select(true)).all() as ShadowStatsRow[];
  return [...overall, ...bySetup];
}

// ── Excursion analysis: what would a different exit have paid? ──

export interface ExcursionBucket {
  key: string;             // setup_key, 'all', 'long', 'short', 'score 60–80', 'score 80+'
  n: number;
  withExcursion: number;   // rows that have mfe/mae recorded
  avgR: number;            // actual
  avgMfeR: number | null;
  avgMaeR: number | null;
  hit1R: number | null;    // fraction reaching +1R MFE
  hit2R: number | null;
  stoppedAfter1R: number;  // count: reached +1R then exited at stop
  whatIf: Record<string, number | null>;  // strategy → avg R
  best: { strategy: string; avgR: number } | null;
}

export interface ExcursionStats {
  strategies: { key: string; label: string }[];
  overall: ExcursionBucket;
  bySide: ExcursionBucket[];
  bySetup: ExcursionBucket[];
  byScore: ExcursionBucket[];
  targetR: { setup_key: string; avgTargetR: number }[];
}

const WHAT_IF = [
  { key: 'actual', label: 'Actual' },
  { key: 't1', label: 'Target 1R' },
  { key: 't15', label: 'Target 1.5R' },
  { key: 't2', label: 'Target 2R' },
  { key: 't3', label: 'Target 3R' },
  { key: 'be1', label: 'BE stop after +1R' },
  { key: 'half1', label: '½ off at 1R, BE on rest' },
];

function excursionR(row: ShadowTradeRow): { mfeR: number | null; maeR: number | null } {
  if (row.fill_price == null || row.risk_usd <= 0) return { mfeR: null, maeR: null };
  const perShareRisk = row.risk_usd / row.quantity;
  if (!(perShareRisk > 0)) return { mfeR: null, maeR: null };
  const fav = (p: number) => (row.side === 'long' ? p - row.fill_price! : row.fill_price! - p) / perShareRisk;
  return {
    mfeR: row.mfe_price != null ? Math.max(0, fav(row.mfe_price)) : null,
    maeR: row.mae_price != null ? Math.max(0, -fav(row.mae_price)) : null,
  };
}

/**
 * Alternate-exit outcomes from the excursion extremes. Path inside the bar
 * is unknown, so the rules are conservative: a fixed target pays exactly
 * that R if MFE reached it, otherwise the actual result; a breakeven stop
 * armed at +1R pays 0R on a later stop-out (never worse than 0).
 */
function whatIfR(row: ShadowTradeRow, mfeR: number | null): Record<string, number | null> {
  const r = row.r_multiple ?? 0;
  if (mfeR == null) return Object.fromEntries(WHAT_IF.map((s) => [s.key, s.key === 'actual' ? r : null]));
  const target = (k: number) => (mfeR >= k ? k : Math.min(r, k));
  const reached1 = mfeR >= 1;
  const be1 = reached1 ? (row.exit_reason === 'target' ? r : Math.max(r, 0)) : r;
  const half1 = reached1 ? 0.5 * 1 + 0.5 * (row.exit_reason === 'target' ? r : Math.max(r, 0)) : r;
  return { actual: r, t1: target(1), t15: target(1.5), t2: target(2), t3: target(3), be1, half1 };
}

function bucket(key: string, rows: ShadowTradeRow[]): ExcursionBucket {
  const n = rows.length;
  const ex = rows.map((r) => ({ row: r, ...excursionR(r) }));
  const withEx = ex.filter((e) => e.mfeR != null);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const whatIf: Record<string, number | null> = {};
  for (const s of WHAT_IF) {
    const vals = ex.map((e) => whatIfR(e.row, e.mfeR)[s.key]).filter((v): v is number => v != null);
    whatIf[s.key] = avg(vals);
  }
  let best: ExcursionBucket['best'] = null;
  for (const s of WHAT_IF) {
    const v = whatIf[s.key];
    if (v != null && (best == null || v > best.avgR)) best = { strategy: s.key, avgR: v };
  }
  return {
    key, n, withExcursion: withEx.length,
    avgR: avg(rows.map((r) => r.r_multiple ?? 0)) ?? 0,
    avgMfeR: avg(withEx.map((e) => e.mfeR as number)),
    avgMaeR: avg(withEx.filter((e) => e.maeR != null).map((e) => e.maeR as number)),
    hit1R: withEx.length ? withEx.filter((e) => (e.mfeR as number) >= 1).length / withEx.length : null,
    hit2R: withEx.length ? withEx.filter((e) => (e.mfeR as number) >= 2).length / withEx.length : null,
    stoppedAfter1R: withEx.filter((e) => (e.mfeR as number) >= 1 && e.row.exit_reason === 'stop').length,
    whatIf, best,
  };
}

export function excursionStats(): ExcursionStats {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM shadow_trades WHERE status = 'closed' AND fill_price IS NOT NULL`).all() as ShadowTradeRow[];
  const groupBy = (f: (r: ShadowTradeRow) => string) => {
    const m = new Map<string, ShadowTradeRow[]>();
    for (const r of rows) (m.get(f(r)) ?? m.set(f(r), []).get(f(r))!).push(r);
    return [...m.entries()].map(([k, v]) => bucket(k, v));
  };
  const targetR = db.prepare(`
    SELECT setup_key, AVG(ABS(target_price - entry_price) / NULLIF(ABS(entry_price - stop_price), 0)) AS avg_target_r
      FROM shadow_trades WHERE status != 'void' GROUP BY setup_key
  `).all() as { setup_key: string; avg_target_r: number }[];
  return {
    strategies: WHAT_IF,
    overall: bucket('all', rows),
    bySide: groupBy((r) => r.side),
    bySetup: groupBy((r) => `${r.setup_key}|${r.side}`).sort((a, b) => b.n - a.n),
    byScore: groupBy((r) => (r.score >= 80 ? 'score 80+' : r.score >= 60 ? 'score 60–80' : 'score <60')).sort((a, b) => a.key.localeCompare(b.key)),
    targetR: targetR.map((t) => ({ setup_key: t.setup_key, avgTargetR: t.avg_target_r })),
  };
}
