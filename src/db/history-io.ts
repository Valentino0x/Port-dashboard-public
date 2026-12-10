import { getDb } from './schema';
import { brokerFills } from './fills';
import { replaceBrokerTrades } from './trades';
import { rebuildClosedTrades } from '../history/trade-sync';

/**
 * Portable export/merge of the history a broker can't give back: portfolio
 * snapshots (a day's NAV is unrecoverable once it passes), manual cash flows,
 * the idea universe, scan history with its hits (memos/workups cost real API
 * tokens), shadow trades (the auto-trading expectancy dataset), every stored
 * broker fill (durable since 2026-11-20: the brokers serve about a year, and
 * closed_trades is rebuilt from these) and the prior-year Section 1256
 * figures typed in on the Tax panel (tax_prior_1256).
 *
 * NOT a backup. Left out on purpose: idea_bars (refetched free), closed_trades
 * (rebuilt from the fills on import), broker tokens (re-auth). Left out
 * because this file was never meant to carry them: the trade journal, position
 * plans, settings, alerts, closed-account imports, JACK, tweet-feed and Daily
 * Five tables. The whole database moves with a hand-off (MIGRATION.md) or a
 * copy of data/portfolio.db; use those to back up or move a computer.
 *
 * The merge is additive by default — an incoming row never silently replaces
 * a differing local one; divergence is reported as a conflict instead.
 * Machine-local ids (scan_id, hit_id) are remapped through natural keys;
 * fills are keyed by fill_id (the broker's own), prior-year tax rows by year.
 * A fill missing here is added only from before this machine's own stored
 * history for its account (inside it, a missing fill is a bust the trade sync
 * removed, or one its next sync fetches); see importHistory.
 *
 * Never run an import across two computers to merge them: cash flows dedupe
 * on (date, amount, note), so one flow typed with different notes counts
 * twice. Divergent databases need the natural-key merge (MIGRATION.md).
 */

export const HISTORY_FORMAT = 'portfolio-dashboard-history';
// v2 added `cashFlows`; v3 adds idea universe/scans/hits and shadow trades;
// v4 adds fills, taxPrior1256 and cash flows' accountTag.
// Older files (fewer arrays) still import.
export const HISTORY_VERSION = 4;

export interface CashFlowRow {
  date: string;
  amount: number;
  note: string | null;
  /** v4; null = the whole portfolio. */
  accountTag?: string | null;
}

/** One stored broker fill (the fills table). */
export interface FillExportRow {
  fillId: string;
  broker: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  assetType: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  multiplier: number;
  time: string | null;
  etDate: string | null;
  fees: number | null;
  description: string | null;
  /** Machine-local fetch order: only orders the file's own fills on import. */
  seq: number | null;
}

/** A prior year's net Section 1256 figure (tax_prior_1256). */
export interface TaxPrior1256ExportRow {
  year: number;
  net: number;
  capitalGainNet: number | null;
  source: 'analyzer' | 'manual';
  note: string | null;
  updatedAt: string | null;
}

export interface HistorySnapshotRow {
  date: string;
  totalValue: number;
  equityValue: number;
  optionValue: number;
  futuresValue: number;
  cashValue: number;
  dayPnL: number;
  openPnL: number;
  ytdRealizedPnL: number;
  ytdUnrealizedPnL: number;
}

export interface IdeaUniverseExportRow {
  ticker: string;
  note: string | null;
  active: number;
  addedAt: string | null;
}

export interface IdeaScanExportRow {
  /** Machine-local id — carried only so hits can be re-linked on import. */
  id: number;
  scanDate: string;
  triggerSource: string;
  startedAt: string | null;
  finishedAt: string | null;
  status: string;
  universeCount: number;
  hitCount: number;
  costUsd: number;
  error: string | null;
}

export interface IdeaHitExportRow {
  /** Machine-local scan id — remapped via the scans array on import. */
  scanId: number;
  scanDate: string;
  ticker: string;
  setupKey: string;
  setupName: string;
  score: number;
  statsJson: string;
  memoMd: string | null;
  threadMd: string | null;
  memoModel: string | null;
  workupMd: string | null;
  workupJson: string | null;
  workupAt: string | null;
  published: number;
  createdAt: string | null;
}

export interface ShadowTradeExportRow {
  scanDate: string;
  periodId: string;
  ticker: string;
  setupKey: string;
  setupName: string;
  score: number;
  side: 'long' | 'short';
  entryKind: 'stop' | 'limit';
  status: 'armed' | 'open' | 'closed' | 'expired' | 'void';
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  quantity: number;
  riskUsd: number;
  expiresOn: string;
  armedAt: string | null;
  filledAt: string | null;
  fillPrice: number | null;
  exitedAt: string | null;
  exitPrice: number | null;
  exitReason: 'stop' | 'target' | 'manual' | null;
  resolvedBy: 'quote' | 'bar' | null;
  pnlUsd: number | null;
  rMultiple: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface HistoryExport {
  format: string;
  version: number;
  exportedAt: string;
  snapshots: HistorySnapshotRow[];
  cashFlows?: CashFlowRow[];
  ideaUniverse?: IdeaUniverseExportRow[];
  ideaScans?: IdeaScanExportRow[];
  ideaHits?: IdeaHitExportRow[];
  shadowTrades?: ShadowTradeExportRow[];
  fills?: FillExportRow[];
  taxPrior1256?: TaxPrior1256ExportRow[];
}

export interface HistoryImportReport {
  added: number;
  unchanged: number;
  overwritten: number;
  /** Same date on both sides with a different NAV. Left untouched unless
   *  `overwrite` was set — surfaced so a real divergence isn't hidden. */
  conflicts: Array<{ date: string; existingNav: number; incomingNav: number }>;
  dateRange: { first: string; last: string } | null;
  /** New cash-flow entries added by this merge (deduped by date+amount+note). */
  cashFlowsAdded: number;
  /** v3 arrays — new tickers / scans / hits inserted by this merge. */
  ideaUniverseAdded: number;
  ideaScansAdded: number;
  ideaHitsAdded: number;
  /** Existing hits that gained a memo/workup/published flag they lacked. */
  ideaHitsEnriched: number;
  shadowTradesAdded: number;
  /** Existing shadow trades replaced by a further-progressed incoming row
   *  (armed → open/closed/expired). */
  shadowTradesAdvanced: number;
  /** Both sides terminal but different (closed vs expired) — kept local
   *  unless `overwrite` was set. */
  shadowConflicts: number;
  /** v4: fills this machine didn't have (by fill_id). */
  fillsAdded: number;
  /** Fills stored here without fees that the file had fees for. */
  fillsEnriched: number;
  /** Same fill_id, different fill — kept local unless `overwrite`. */
  fillConflicts: number;
  /**
   * Fills missing here but dated inside this machine's own stored history for
   * their account (on or after its first stored fill there): a bust or
   * correction its trade sync removed, or a fill its next sync fetches. Not
   * added unless `overwrite`, since a resurrected bust older than the sync's
   * removal window would stay in realized P&L and the tax lots for good.
   */
  fillsSkipped: number;
  /** Brokers whose closed_trades were rebuilt from the merged fills. */
  closedTradesRebuilt: string[];
  /** v4: prior-year Section 1256 rows added / replaced (a hand-typed row over an analyzer one, or `overwrite`). */
  taxPriorAdded: number;
  taxPriorUpdated: number;
  /** Years that differ and were kept local. */
  taxPriorConflicts: number[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Everything portable, oldest first (bars excluded — rebuildable from TS). */
export function exportHistory(): HistoryExport {
  const db = getDb();
  const rows = db.prepare(`
    SELECT date, total_value, equity_value, option_value, futures_value,
           cash_value, day_pnl, open_pnl, ytd_realized_pnl, ytd_unrealized_pnl
    FROM portfolio_snapshots
    ORDER BY date ASC
  `).all() as Array<Record<string, string | number>>;

  const flows = db.prepare(
    'SELECT date, amount, note, account_tag FROM cash_flows ORDER BY date ASC, id ASC'
  ).all() as Array<Record<string, string | number | null>>;

  const fills = db.prepare(`
    SELECT fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side,
           quantity, price, multiplier, time, et_date, fees, description, seq
    FROM fills ORDER BY COALESCE(seq, rowid), fill_id
  `).all() as Array<Record<string, string | number | null>>;

  const taxPrior = db.prepare(
    'SELECT year, net, capital_gain_net, source, note, updated_at FROM tax_prior_1256 ORDER BY year'
  ).all() as Array<Record<string, string | number | null>>;

  const universe = db.prepare(
    'SELECT ticker, note, active, added_at FROM idea_universe ORDER BY ticker'
  ).all() as Array<Record<string, string | number | null>>;

  const scans = db.prepare(`
    SELECT id, scan_date, trigger_source, started_at, finished_at, status,
           universe_count, hit_count, cost_usd, error
    FROM idea_scans ORDER BY id ASC
  `).all() as Array<Record<string, string | number | null>>;

  const hits = db.prepare(`
    SELECT scan_id, scan_date, ticker, setup_key, setup_name, score, stats_json,
           memo_md, thread_md, memo_model, workup_md, workup_json, workup_at,
           published, created_at
    FROM idea_hits ORDER BY scan_date ASC, ticker ASC
  `).all() as Array<Record<string, string | number | null>>;

  const shadows = db.prepare(`
    SELECT scan_date, period_id, ticker, setup_key, setup_name, score, side,
           entry_kind, status, entry_price, stop_price, target_price, quantity,
           risk_usd, expires_on, armed_at, filled_at, fill_price, exited_at,
           exit_price, exit_reason, resolved_by, pnl_usd, r_multiple,
           created_at, updated_at
    FROM shadow_trades ORDER BY scan_date ASC, ticker ASC
  `).all() as Array<Record<string, string | number | null>>;

  const str = (v: string | number | null) => (v == null ? null : String(v));
  const num0 = (v: string | number | null) => (v == null ? 0 : Number(v));
  const numN = (v: string | number | null) => (v == null ? null : Number(v));

  return {
    format: HISTORY_FORMAT,
    version: HISTORY_VERSION,
    exportedAt: new Date().toISOString(),
    snapshots: rows.map((r) => ({
      date: String(r.date),
      totalValue: Number(r.total_value),
      equityValue: Number(r.equity_value),
      optionValue: Number(r.option_value),
      futuresValue: Number(r.futures_value),
      cashValue: Number(r.cash_value),
      dayPnL: Number(r.day_pnl),
      openPnL: Number(r.open_pnl),
      ytdRealizedPnL: Number(r.ytd_realized_pnl),
      ytdUnrealizedPnL: Number(r.ytd_unrealized_pnl),
    })),
    cashFlows: flows.map((r) => ({
      date: String(r.date),
      amount: Number(r.amount),
      note: str(r.note),
      accountTag: str(r.account_tag),
    })),
    ideaUniverse: universe.map((r) => ({
      ticker: String(r.ticker),
      note: str(r.note),
      active: Number(r.active) ? 1 : 0,
      addedAt: str(r.added_at),
    })),
    ideaScans: scans.map((r) => ({
      id: Number(r.id),
      scanDate: String(r.scan_date),
      triggerSource: String(r.trigger_source),
      startedAt: str(r.started_at),
      finishedAt: str(r.finished_at),
      status: String(r.status),
      universeCount: num0(r.universe_count),
      hitCount: num0(r.hit_count),
      costUsd: num0(r.cost_usd),
      error: str(r.error),
    })),
    ideaHits: hits.map((r) => ({
      scanId: Number(r.scan_id),
      scanDate: String(r.scan_date),
      ticker: String(r.ticker),
      setupKey: String(r.setup_key),
      setupName: String(r.setup_name),
      score: Number(r.score),
      statsJson: String(r.stats_json),
      memoMd: str(r.memo_md),
      threadMd: str(r.thread_md),
      memoModel: str(r.memo_model),
      workupMd: str(r.workup_md),
      workupJson: str(r.workup_json),
      workupAt: str(r.workup_at),
      published: Number(r.published) ? 1 : 0,
      createdAt: str(r.created_at),
    })),
    shadowTrades: shadows.map((r) => ({
      scanDate: String(r.scan_date),
      periodId: String(r.period_id),
      ticker: String(r.ticker),
      setupKey: String(r.setup_key),
      setupName: String(r.setup_name),
      score: Number(r.score),
      side: String(r.side) as 'long' | 'short',
      entryKind: String(r.entry_kind) as 'stop' | 'limit',
      status: String(r.status) as ShadowTradeExportRow['status'],
      entryPrice: Number(r.entry_price),
      stopPrice: Number(r.stop_price),
      targetPrice: Number(r.target_price),
      quantity: Number(r.quantity),
      riskUsd: Number(r.risk_usd),
      expiresOn: String(r.expires_on),
      armedAt: str(r.armed_at),
      filledAt: str(r.filled_at),
      fillPrice: numN(r.fill_price),
      exitedAt: str(r.exited_at),
      exitPrice: numN(r.exit_price),
      exitReason: str(r.exit_reason) as ShadowTradeExportRow['exitReason'],
      resolvedBy: str(r.resolved_by) as ShadowTradeExportRow['resolvedBy'],
      pnlUsd: numN(r.pnl_usd),
      rMultiple: numN(r.r_multiple),
      createdAt: str(r.created_at),
      updatedAt: str(r.updated_at),
    })),
    fills: fills.map((r) => ({
      fillId: String(r.fill_id),
      broker: String(r.broker),
      accountId: String(r.account_id),
      accountTag: String(r.account_tag),
      symbol: String(r.symbol),
      assetType: String(r.asset_type),
      effect: String(r.effect) as 'open' | 'close',
      side: String(r.side) as 'buy' | 'sell',
      quantity: Number(r.quantity),
      price: Number(r.price),
      multiplier: Number(r.multiplier),
      time: str(r.time),
      etDate: str(r.et_date),
      fees: numN(r.fees),
      description: str(r.description),
      seq: numN(r.seq),
    })),
    taxPrior1256: taxPrior.map((r) => ({
      year: Number(r.year),
      net: Number(r.net),
      capitalGainNet: numN(r.capital_gain_net),
      source: String(r.source) as 'analyzer' | 'manual',
      note: str(r.note),
      updatedAt: str(r.updated_at),
    })),
  };
}

const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

interface ValidatedImport {
  snapshots: HistorySnapshotRow[];
  cashFlows: CashFlowRow[];
  ideaUniverse: IdeaUniverseExportRow[];
  ideaScans: IdeaScanExportRow[];
  ideaHits: IdeaHitExportRow[];
  shadowTrades: ShadowTradeExportRow[];
  fills: FillExportRow[];
  taxPrior1256: TaxPrior1256ExportRow[];
}

/** Throws on anything that isn't a well-formed export — this writes to the DB,
 *  so a malformed file must fail loudly rather than insert junk rows. The
 *  snapshots core stays strict; the newer arrays skip malformed rows instead
 *  (a bad idea row shouldn't block a NAV merge), except where a CHECK
 *  constraint would make the insert throw — those rows are dropped too. */
function validate(payload: unknown): ValidatedImport {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Not a JSON object');
  }
  const p = payload as Partial<HistoryExport>;
  if (p.format !== HISTORY_FORMAT) {
    throw new Error(`Unrecognized file (expected format "${HISTORY_FORMAT}")`);
  }
  if (typeof p.version !== 'number' || p.version > HISTORY_VERSION) {
    throw new Error(`Unsupported export version: ${String(p.version)}`);
  }
  if (!Array.isArray(p.snapshots)) {
    throw new Error('Missing "snapshots" array');
  }
  const snapshots = p.snapshots.map((row, i) => {
    if (!row || typeof row !== 'object') throw new Error(`snapshots[${i}] is not an object`);
    const date = String((row as HistorySnapshotRow).date ?? '');
    if (!DATE_RE.test(date)) throw new Error(`snapshots[${i}] has invalid date: "${date}"`);
    const totalValue = Number((row as HistorySnapshotRow).totalValue);
    if (!Number.isFinite(totalValue)) throw new Error(`snapshots[${i}] (${date}) has a non-numeric totalValue`);
    const r = row as Partial<HistorySnapshotRow>;
    return {
      date,
      totalValue,
      equityValue: n(r.equityValue),
      optionValue: n(r.optionValue),
      futuresValue: n(r.futuresValue),
      cashValue: n(r.cashValue),
      dayPnL: n(r.dayPnL),
      openPnL: n(r.openPnL),
      ytdRealizedPnL: n(r.ytdRealizedPnL),
      ytdUnrealizedPnL: n(r.ytdUnrealizedPnL),
    };
  });

  // cashFlows is optional (absent in v1 files). Skip anything malformed rather
  // than failing the whole import — a bad flow row shouldn't block snapshots.
  const cashFlows: CashFlowRow[] = [];
  if (Array.isArray(p.cashFlows)) {
    for (const row of p.cashFlows) {
      if (!row || typeof row !== 'object') continue;
      const date = String((row as CashFlowRow).date ?? '');
      const amount = Number((row as CashFlowRow).amount);
      if (!DATE_RE.test(date) || !Number.isFinite(amount) || amount === 0) continue;
      const note = (row as CashFlowRow).note;
      const tag = (row as CashFlowRow).accountTag;
      cashFlows.push({ date, amount, note: note == null ? null : String(note), accountTag: tag == null || tag === '' ? null : String(tag) });
    }
  }

  const sOrNull = (v: unknown): string | null => (v == null ? null : String(v));

  const ideaUniverse: IdeaUniverseExportRow[] = [];
  if (Array.isArray(p.ideaUniverse)) {
    for (const row of p.ideaUniverse) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<IdeaUniverseExportRow>;
      const ticker = String(r.ticker ?? '').trim().toUpperCase();
      if (!ticker) continue;
      ideaUniverse.push({
        ticker,
        note: sOrNull(r.note),
        active: Number(r.active) ? 1 : 0,
        addedAt: sOrNull(r.addedAt),
      });
    }
  }

  const ideaScans: IdeaScanExportRow[] = [];
  if (Array.isArray(p.ideaScans)) {
    for (const row of p.ideaScans) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<IdeaScanExportRow>;
      const id = Number(r.id);
      const scanDate = String(r.scanDate ?? '');
      if (!Number.isFinite(id) || !DATE_RE.test(scanDate)) continue;
      ideaScans.push({
        id,
        scanDate,
        triggerSource: String(r.triggerSource ?? 'manual'),
        startedAt: sOrNull(r.startedAt),
        finishedAt: sOrNull(r.finishedAt),
        status: String(r.status ?? 'done'),
        universeCount: Number.isFinite(Number(r.universeCount)) ? Number(r.universeCount) : 0,
        hitCount: Number.isFinite(Number(r.hitCount)) ? Number(r.hitCount) : 0,
        costUsd: Number.isFinite(Number(r.costUsd)) ? Number(r.costUsd) : 0,
        error: sOrNull(r.error),
      });
    }
  }

  const ideaHits: IdeaHitExportRow[] = [];
  if (Array.isArray(p.ideaHits)) {
    for (const row of p.ideaHits) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<IdeaHitExportRow>;
      const scanId = Number(r.scanId);
      const scanDate = String(r.scanDate ?? '');
      const ticker = String(r.ticker ?? '').trim().toUpperCase();
      const setupKey = String(r.setupKey ?? '');
      const score = Number(r.score);
      if (!Number.isFinite(scanId) || !DATE_RE.test(scanDate) || !ticker || !setupKey) continue;
      if (!Number.isFinite(score) || typeof r.statsJson !== 'string') continue;
      ideaHits.push({
        scanId,
        scanDate,
        ticker,
        setupKey,
        setupName: String(r.setupName ?? setupKey),
        score,
        statsJson: r.statsJson,
        memoMd: sOrNull(r.memoMd),
        threadMd: sOrNull(r.threadMd),
        memoModel: sOrNull(r.memoModel),
        workupMd: sOrNull(r.workupMd),
        workupJson: sOrNull(r.workupJson),
        workupAt: sOrNull(r.workupAt),
        published: Number(r.published) ? 1 : 0,
        createdAt: sOrNull(r.createdAt),
      });
    }
  }

  const SIDES = new Set(['long', 'short']);
  const ENTRY_KINDS = new Set(['stop', 'limit']);
  // 'void' rows are exported for the record but never imported: they carry
  // no stats and must not land anywhere as a live row.
  const STATUSES = new Set(['armed', 'open', 'closed', 'expired']);
  const EXIT_REASONS = new Set(['stop', 'target', 'manual']);
  const RESOLVERS = new Set(['quote', 'bar']);

  const shadowTrades: ShadowTradeExportRow[] = [];
  if (Array.isArray(p.shadowTrades)) {
    for (const row of p.shadowTrades) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<ShadowTradeExportRow>;
      const scanDate = String(r.scanDate ?? '');
      const periodId = String(r.periodId ?? '');
      const ticker = String(r.ticker ?? '').trim().toUpperCase();
      const setupKey = String(r.setupKey ?? '');
      const side = String(r.side ?? '');
      const entryKind = String(r.entryKind ?? '');
      const status = String(r.status ?? '');
      const nums = [r.entryPrice, r.stopPrice, r.targetPrice, r.quantity, r.riskUsd].map(Number);
      if (!DATE_RE.test(scanDate) || !periodId || !ticker || !setupKey) continue;
      if (!SIDES.has(side) || !ENTRY_KINDS.has(entryKind) || !STATUSES.has(status)) continue;
      if (nums.some((v) => !Number.isFinite(v)) || !DATE_RE.test(String(r.expiresOn ?? ''))) continue;
      const exitReason = r.exitReason != null && EXIT_REASONS.has(String(r.exitReason)) ? r.exitReason : null;
      const resolvedBy = r.resolvedBy != null && RESOLVERS.has(String(r.resolvedBy)) ? r.resolvedBy : null;
      const numOrNull = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
      shadowTrades.push({
        scanDate,
        periodId,
        ticker,
        setupKey,
        setupName: String(r.setupName ?? setupKey),
        score: Number.isFinite(Number(r.score)) ? Number(r.score) : 0,
        side: side as 'long' | 'short',
        entryKind: entryKind as 'stop' | 'limit',
        status: status as ShadowTradeExportRow['status'],
        entryPrice: nums[0],
        stopPrice: nums[1],
        targetPrice: nums[2],
        quantity: nums[3],
        riskUsd: nums[4],
        expiresOn: String(r.expiresOn),
        armedAt: sOrNull(r.armedAt),
        filledAt: sOrNull(r.filledAt),
        fillPrice: numOrNull(r.fillPrice),
        exitedAt: sOrNull(r.exitedAt),
        exitPrice: numOrNull(r.exitPrice),
        exitReason: exitReason as ShadowTradeExportRow['exitReason'],
        resolvedBy: resolvedBy as ShadowTradeExportRow['resolvedBy'],
        pnlUsd: numOrNull(r.pnlUsd),
        rMultiple: numOrNull(r.rMultiple),
        createdAt: sOrNull(r.createdAt),
        updatedAt: sOrNull(r.updatedAt),
      });
    }
  }

  // v4 fills: the fill must be one the LIFO match can use; anything else is skipped.
  const fills: FillExportRow[] = [];
  if (Array.isArray(p.fills)) {
    for (const row of p.fills) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<FillExportRow>;
      const fillId = String(r.fillId ?? '');
      const broker = String(r.broker ?? '');
      const accountId = String(r.accountId ?? '');
      const symbol = String(r.symbol ?? '');
      const effect = String(r.effect ?? '');
      const side = String(r.side ?? '');
      const nums = [r.quantity, r.price, r.multiplier].map((v) => (v == null ? NaN : Number(v)));
      const etDate = r.etDate == null ? null : String(r.etDate);
      const time = r.time == null ? null : String(r.time);
      if (!fillId || !broker || !accountId || !symbol || !r.assetType) continue;
      if ((effect !== 'open' && effect !== 'close') || (side !== 'buy' && side !== 'sell')) continue;
      if (nums.some((v) => !Number.isFinite(v)) || (etDate !== null && !DATE_RE.test(etDate))) continue;
      if (time !== null && !Number.isFinite(Date.parse(time))) continue;
      const fees = r.fees == null || !Number.isFinite(Number(r.fees)) ? null : Number(r.fees);
      fills.push({
        fillId, broker, accountId, accountTag: String(r.accountTag ?? ''), symbol, assetType: String(r.assetType),
        effect, side, quantity: nums[0], price: nums[1], multiplier: nums[2], time, etDate, fees,
        description: sOrNull(r.description),
        seq: r.seq == null || !Number.isFinite(Number(r.seq)) ? null : Number(r.seq),
      });
    }
  }

  // v4 prior-year Section 1256 rows (the table's CHECK allows only these sources).
  const taxPrior1256: TaxPrior1256ExportRow[] = [];
  if (Array.isArray(p.taxPrior1256)) {
    for (const row of p.taxPrior1256) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Partial<TaxPrior1256ExportRow>;
      const year = Number(r.year);
      const net = r.net == null ? NaN : Number(r.net);
      const source = String(r.source ?? '');
      if (!Number.isInteger(year) || year < 1990 || year > 2100 || !Number.isFinite(net)) continue;
      if (source !== 'analyzer' && source !== 'manual') continue;
      const cgn = r.capitalGainNet == null || !Number.isFinite(Number(r.capitalGainNet)) ? null : Number(r.capitalGainNet);
      taxPrior1256.push({ year, net, capitalGainNet: cgn, source, note: sOrNull(r.note), updatedAt: sOrNull(r.updatedAt) });
    }
  }

  return { snapshots, cashFlows, ideaUniverse, ideaScans, ideaHits, shadowTrades, fills, taxPrior1256 };
}

/**
 * Merge an export into this machine's history.
 *
 * Union by date: new dates are inserted, identical dates are no-ops, and a date
 * whose NAV differs is reported rather than overwritten (pass `overwrite` to
 * take the incoming value). Safe to re-run — importing the same file twice adds
 * nothing the second time.
 */
export function importHistory(
  payload: unknown,
  opts: { overwrite?: boolean } = {},
): HistoryImportReport {
  const {
    snapshots: incoming,
    cashFlows: incomingFlows,
    ideaUniverse: incomingUniverse,
    ideaScans: incomingScans,
    ideaHits: incomingHits,
    shadowTrades: incomingShadows,
    fills: incomingFills,
    taxPrior1256: incomingTaxPrior,
  } = validate(payload);
  const db = getDb();

  const findRow = db.prepare('SELECT total_value FROM portfolio_snapshots WHERE date = ?');
  const insertRow = db.prepare(`
    INSERT OR REPLACE INTO portfolio_snapshots
      (date, total_value, equity_value, option_value, futures_value,
       cash_value, day_pnl, open_pnl, ytd_realized_pnl, ytd_unrealized_pnl)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFlow = db.prepare('INSERT INTO cash_flows (date, amount, note, account_tag) VALUES (?, ?, ?, ?)');

  const report: HistoryImportReport = {
    added: 0,
    unchanged: 0,
    overwritten: 0,
    conflicts: [],
    dateRange: null,
    cashFlowsAdded: 0,
    ideaUniverseAdded: 0,
    ideaScansAdded: 0,
    ideaHitsAdded: 0,
    ideaHitsEnriched: 0,
    shadowTradesAdded: 0,
    shadowTradesAdvanced: 0,
    shadowConflicts: 0,
    fillsAdded: 0,
    fillsEnriched: 0,
    fillConflicts: 0,
    fillsSkipped: 0,
    closedTradesRebuilt: [],
    taxPriorAdded: 0,
    taxPriorUpdated: 0,
    taxPriorConflicts: [],
  };

  const write = (r: HistorySnapshotRow) => insertRow.run(
    r.date, r.totalValue, r.equityValue, r.optionValue, r.futuresValue,
    r.cashValue, r.dayPnL, r.openPnL, r.ytdRealizedPnL, r.ytdUnrealizedPnL,
  );

  // Cash flows carry no natural key, so dedup on the (date, amount, note) tuple:
  // re-importing the same file adds nothing, but two genuinely distinct flows
  // that happen to match are collapsed (acceptable for a personal ledger).
  const flowKey = (date: string, amount: number, note: string | null) =>
    `${date}|${amount}|${note ?? ''}`;

  db.transaction(() => {
    for (const row of incoming) {
      const existing = findRow.get(row.date) as { total_value: number } | undefined;
      if (!existing) {
        write(row);
        report.added++;
      } else if (Math.abs(existing.total_value - row.totalValue) < 0.005) {
        report.unchanged++;
      } else if (opts.overwrite) {
        write(row);
        report.overwritten++;
      } else {
        report.conflicts.push({
          date: row.date,
          existingNav: existing.total_value,
          incomingNav: row.totalValue,
        });
      }
    }

    if (incomingFlows.length > 0) {
      const seen = new Set(
        (db.prepare('SELECT date, amount, note FROM cash_flows').all() as CashFlowRow[])
          .map((f) => flowKey(f.date, f.amount, f.note)),
      );
      for (const f of incomingFlows) {
        const key = flowKey(f.date, f.amount, f.note);
        if (seen.has(key)) continue;
        seen.add(key);
        insertFlow.run(f.date, f.amount, f.note, f.accountTag ?? null);
        report.cashFlowsAdded++;
      }
    }

    // ── Idea universe: additive by ticker; existing rows keep local state
    // (active flags may deliberately differ between machines). ──
    if (incomingUniverse.length > 0) {
      const insertTicker = db.prepare(`
        INSERT OR IGNORE INTO idea_universe (ticker, note, active, added_at)
        VALUES (?, ?, ?, COALESCE(?, datetime('now')))
      `);
      for (const u of incomingUniverse) {
        report.ideaUniverseAdded += insertTicker.run(u.ticker, u.note, u.active, u.addedAt).changes;
      }
    }

    // ── Idea scans: machine-local ids don't travel — dedupe on the natural
    // key (scan_date, started_at, trigger_source) and build old→local id map
    // so hits can re-link. ──
    const scanIdMap = new Map<number, number>();
    if (incomingScans.length > 0) {
      const findScan = db.prepare(`
        SELECT id FROM idea_scans
        WHERE scan_date = ? AND COALESCE(started_at, '') = COALESCE(?, '') AND trigger_source = ?
      `);
      const insertScan = db.prepare(`
        INSERT INTO idea_scans (scan_date, trigger_source, started_at, finished_at,
          status, universe_count, hit_count, cost_usd, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of incomingScans) {
        const existing = findScan.get(s.scanDate, s.startedAt, s.triggerSource) as { id: number } | undefined;
        if (existing) {
          scanIdMap.set(s.id, existing.id);
        } else {
          const newId = Number(insertScan.run(
            s.scanDate, s.triggerSource, s.startedAt, s.finishedAt,
            s.status, s.universeCount, s.hitCount, s.costUsd, s.error,
          ).lastInsertRowid);
          scanIdMap.set(s.id, newId);
          report.ideaScansAdded++;
        }
      }
    }

    // ── Idea hits: keyed by (scan_date, ticker, setup_key). New hits insert
    // with the remapped scan_id; existing hits gain any memo/workup/published
    // they lack (those cost API tokens — never regenerate what a file has). ──
    if (incomingHits.length > 0) {
      const findHit = db.prepare(`
        SELECT id, memo_md, workup_md, published FROM idea_hits
        WHERE scan_date = ? AND ticker = ? AND setup_key = ?
      `);
      const insertHit = db.prepare(`
        INSERT INTO idea_hits (scan_id, scan_date, ticker, setup_key, setup_name,
          score, stats_json, memo_md, thread_md, memo_model, workup_md,
          workup_json, workup_at, published, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
      `);
      const enrichMemo = db.prepare(
        'UPDATE idea_hits SET memo_md = ?, thread_md = ?, memo_model = ? WHERE id = ? AND memo_md IS NULL',
      );
      const enrichWorkup = db.prepare(
        'UPDATE idea_hits SET workup_md = ?, workup_json = ?, workup_at = ? WHERE id = ? AND workup_md IS NULL',
      );
      const enrichPublished = db.prepare(
        'UPDATE idea_hits SET published = 1 WHERE id = ? AND published = 0',
      );
      for (const h of incomingHits) {
        const existing = findHit.get(h.scanDate, h.ticker, h.setupKey) as
          | { id: number; memo_md: string | null; workup_md: string | null; published: number }
          | undefined;
        if (!existing) {
          const scanId = scanIdMap.get(h.scanId);
          if (scanId === undefined) continue; // scan not in file — can't satisfy the FK
          insertHit.run(
            scanId, h.scanDate, h.ticker, h.setupKey, h.setupName, h.score,
            h.statsJson, h.memoMd, h.threadMd, h.memoModel, h.workupMd,
            h.workupJson, h.workupAt, h.published, h.createdAt,
          );
          report.ideaHitsAdded++;
        } else {
          let enriched = 0;
          if (h.memoMd && !existing.memo_md) {
            enriched += enrichMemo.run(h.memoMd, h.threadMd, h.memoModel, existing.id).changes;
          }
          if (h.workupMd && !existing.workup_md) {
            enriched += enrichWorkup.run(h.workupMd, h.workupJson, h.workupAt, existing.id).changes;
          }
          if (h.published && !existing.published) {
            enriched += enrichPublished.run(existing.id).changes;
          }
          if (enriched > 0) report.ideaHitsEnriched++;
        }
      }
    }

    // ── Shadow trades: keyed by (ticker, setup_key, period_id). New rows
    // insert (hit_id re-linked by natural key when possible); an existing row
    // is replaced only when the incoming one is further along the lifecycle
    // (armed → open → closed/expired). Terminal-vs-terminal disagreement is a
    // real divergence — reported, kept local unless `overwrite`. ──
    if (incomingShadows.length > 0) {
      // A voided local row is final: nothing incoming outranks it.
      const RANK: Record<ShadowTradeExportRow['status'], number> = {
        armed: 0, open: 1, closed: 2, expired: 2, void: 3,
      };
      const findShadow = db.prepare(`
        SELECT id, status FROM shadow_trades
        WHERE ticker = ? AND setup_key = ? AND period_id = ?
      `);
      const findHitId = db.prepare(
        'SELECT id FROM idea_hits WHERE scan_date = ? AND ticker = ? AND setup_key = ?',
      );
      const insertShadow = db.prepare(`
        INSERT INTO shadow_trades (hit_id, scan_date, period_id, ticker, setup_key,
          setup_name, score, side, entry_kind, status, entry_price, stop_price,
          target_price, quantity, risk_usd, expires_on, armed_at, filled_at,
          fill_price, exited_at, exit_price, exit_reason, resolved_by, pnl_usd,
          r_multiple, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          COALESCE(?, datetime('now')), ?, ?, ?, ?, ?, ?, ?, ?,
          COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
      `);
      const replaceShadow = db.prepare(`
        UPDATE shadow_trades SET hit_id = ?, scan_date = ?, setup_name = ?, score = ?,
          side = ?, entry_kind = ?, status = ?, entry_price = ?, stop_price = ?,
          target_price = ?, quantity = ?, risk_usd = ?, expires_on = ?,
          armed_at = COALESCE(?, armed_at), filled_at = ?, fill_price = ?,
          exited_at = ?, exit_price = ?, exit_reason = ?, resolved_by = ?,
          pnl_usd = ?, r_multiple = ?, updated_at = datetime('now')
        WHERE id = ?
      `);
      for (const t of incomingShadows) {
        const hitId = (findHitId.get(t.scanDate, t.ticker, t.setupKey) as { id: number } | undefined)?.id ?? null;
        const existing = findShadow.get(t.ticker, t.setupKey, t.periodId) as
          | { id: number; status: ShadowTradeExportRow['status'] }
          | undefined;
        if (!existing) {
          insertShadow.run(
            hitId, t.scanDate, t.periodId, t.ticker, t.setupKey, t.setupName,
            t.score, t.side, t.entryKind, t.status, t.entryPrice, t.stopPrice,
            t.targetPrice, t.quantity, t.riskUsd, t.expiresOn, t.armedAt,
            t.filledAt, t.fillPrice, t.exitedAt, t.exitPrice, t.exitReason,
            t.resolvedBy, t.pnlUsd, t.rMultiple, t.createdAt, t.updatedAt,
          );
          report.shadowTradesAdded++;
          continue;
        }
        const localRank = RANK[existing.status];
        const incomingRank = RANK[t.status];
        const terminalDisagreement =
          localRank === 2 && incomingRank === 2 && existing.status !== t.status;
        if (incomingRank > localRank || (terminalDisagreement && opts.overwrite)) {
          replaceShadow.run(
            hitId, t.scanDate, t.setupName, t.score, t.side, t.entryKind,
            t.status, t.entryPrice, t.stopPrice, t.targetPrice, t.quantity,
            t.riskUsd, t.expiresOn, t.armedAt, t.filledAt, t.fillPrice,
            t.exitedAt, t.exitPrice, t.exitReason, t.resolvedBy, t.pnlUsd,
            t.rMultiple, existing.id,
          );
          report.shadowTradesAdvanced++;
        } else if (terminalDisagreement) {
          report.shadowConflicts++;
        }
      }
    }

    // ── Fills: keyed by fill_id (the broker's own id). A fill missing here is
    // added only where this machine holds no history for its account: the
    // account has no stored fills, or the fill predates its first one (from
    // before this machine's sync window). Inside that span the trade sync's
    // own record wins: mergeBrokerFills deletes busts and corrections without
    // a tombstone, and a later sync removes only fills from its last
    // BUST_WINDOW_DAYS, so a resurrected bust would stay in realized P&L and
    // the tax lots for good. Those are counted (fillsSkipped) and added only
    // with `overwrite`; a real fill among them comes back with the next sync.
    // New fills insert in the file's fetch order after this machine's (seq
    // only breaks ties between fills stamped with the same time); a stored
    // fill without fees takes the file's; a differing fill is a conflict,
    // kept local unless `overwrite`. Then each broker that changed has its
    // closed_trades rebuilt from all its stored fills, as a trade sync does —
    // no broker is called. ──
    if (incomingFills.length > 0) {
      // Each account's first stored fill, read before anything is added.
      const firstStored = new Map<string, string>();
      for (const r of db.prepare(`
        SELECT broker, account_id, MIN(COALESCE(et_date, substr(time, 1, 10), '')) AS first
        FROM fills GROUP BY broker, account_id
      `).all() as Array<{ broker: string; account_id: string; first: string }>) {
        firstStored.set(`${r.broker}|${r.account_id}`, r.first);
      }
      const beforeOurHistory = (f: FillExportRow): boolean => {
        const first = firstStored.get(`${f.broker}|${f.accountId}`);
        if (first === undefined) return true;
        const d = f.etDate ?? (f.time ? f.time.slice(0, 10) : null);
        return d != null && d < first;
      };
      const findFill = db.prepare('SELECT * FROM fills WHERE fill_id = ?');
      const insertFill = db.prepare(`
        INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side,
          quantity, price, multiplier, time, et_date, fees, description, seq)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const replaceFill = db.prepare(`
        UPDATE fills SET broker = ?, account_id = ?, account_tag = ?, symbol = ?, asset_type = ?, effect = ?, side = ?,
          quantity = ?, price = ?, multiplier = ?, time = ?, et_date = ?, fees = ?, description = ?
        WHERE fill_id = ?
      `);
      const setFees = db.prepare('UPDATE fills SET fees = ? WHERE fill_id = ? AND fees IS NULL');
      let seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) FROM fills').pluck().get() as number) ?? 0;
      const changed = new Set<string>();
      const ordered = [...incomingFills].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      for (const f of ordered) {
        const local = findFill.get(f.fillId) as Record<string, string | number | null> | undefined;
        if (!local) {
          if (!opts.overwrite && !beforeOurHistory(f)) {
            report.fillsSkipped++;
            continue;
          }
          insertFill.run(f.fillId, f.broker, f.accountId, f.accountTag, f.symbol, f.assetType, f.effect, f.side,
            f.quantity, f.price, f.multiplier, f.time, f.etDate, f.fees, f.description, ++seq);
          report.fillsAdded++;
          changed.add(f.broker);
          continue;
        }
        const same = local.broker === f.broker && local.account_id === f.accountId && local.symbol === f.symbol
          && local.asset_type === f.assetType && local.effect === f.effect && local.side === f.side
          && Number(local.quantity) === f.quantity && Number(local.price) === f.price
          && Number(local.multiplier) === f.multiplier && (local.time ?? null) === f.time && (local.et_date ?? null) === f.etDate;
        if (same) {
          if (local.fees == null && f.fees != null && setFees.run(f.fees, f.fillId).changes > 0) {
            report.fillsEnriched++;
            changed.add(f.broker);
          }
        } else if (opts.overwrite) {
          replaceFill.run(f.broker, f.accountId, f.accountTag, f.symbol, f.assetType, f.effect, f.side,
            f.quantity, f.price, f.multiplier, f.time, f.etDate, f.fees ?? local.fees ?? null, f.description, f.fillId);
          changed.add(f.broker);
          changed.add(String(local.broker));
        } else {
          report.fillConflicts++;
        }
      }
      for (const broker of [...changed].sort()) {
        replaceBrokerTrades(broker, rebuildClosedTrades(brokerFills(broker), broker));
        report.closedTradesRebuilt.push(broker);
      }
    }

    // ── Prior-year Section 1256 figures: keyed by year. A figure typed in by
    // hand outranks the analyzer's import (as scripts/import-closed-accounts.ts
    // keeps a manual row); two differing figures otherwise are a conflict,
    // kept local unless `overwrite`. A missing capital gain net income is
    // filled in when the nets agree. ──
    if (incomingTaxPrior.length > 0) {
      const findPrior = db.prepare('SELECT net, capital_gain_net, source FROM tax_prior_1256 WHERE year = ?');
      const upsertPrior = db.prepare(`
        INSERT INTO tax_prior_1256 (year, net, capital_gain_net, source, note, updated_at)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
        ON CONFLICT(year) DO UPDATE SET net = excluded.net, capital_gain_net = excluded.capital_gain_net,
          source = excluded.source, note = excluded.note, updated_at = excluded.updated_at
      `);
      const setCgn = db.prepare('UPDATE tax_prior_1256 SET capital_gain_net = ? WHERE year = ? AND capital_gain_net IS NULL');
      const near = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 0.005);
      for (const t of incomingTaxPrior) {
        const local = findPrior.get(t.year) as { net: number; capital_gain_net: number | null; source: string } | undefined;
        if (!local) {
          upsertPrior.run(t.year, t.net, t.capitalGainNet, t.source, t.note, t.updatedAt);
          report.taxPriorAdded++;
          continue;
        }
        const sameNet = near(local.net, t.net);
        if (sameNet && near(local.capital_gain_net ?? null, t.capitalGainNet)) continue;
        if (sameNet && local.capital_gain_net == null && t.capitalGainNet != null) {
          report.taxPriorUpdated += setCgn.run(t.capitalGainNet, t.year).changes;
          continue;
        }
        if (opts.overwrite || (t.source === 'manual' && local.source === 'analyzer')) {
          upsertPrior.run(t.year, t.net, t.capitalGainNet, t.source, t.note, t.updatedAt);
          report.taxPriorUpdated++;
        } else {
          report.taxPriorConflicts.push(t.year);
        }
      }
    }
  })();

  if (incoming.length > 0) {
    const dates = incoming.map((r) => r.date).sort();
    report.dateRange = { first: dates[0]!, last: dates[dates.length - 1]! };
  }
  return report;
}
