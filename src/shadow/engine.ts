/**
 * Shadow Trade Engine — Phase 1 of the auto-trading roadmap. Watches live
 * quotes for the top-N nightly scan hits' bracket levels during regular
 * hours, simulates fills with the conservative rules in simulator.ts, and
 * records hypothetical trades for the expectancy dashboard.
 *
 * NO ORDERS ARE EVER PLACED — this module is read-only against broker APIs.
 *
 * Quote source: one batched TradeStation /marketdata/quotes call every
 * SHADOW.POLL_MS during 9:30–16:00 ET (polling, not the unused stream
 * wrapper — the hardened REST client already handles token refresh; a
 * long-lived stream would outlive its ~20-min token with no reconnect).
 *
 * Offline safety net: sessions the engine did not watch are reconciled from
 * daily bars at the next scan (resolved_by='bar'), so a dark Tuesday still
 * produces honest — if coarser — fills. Live quotes always take precedence
 * where both could apply; bar reconciliation only touches rows still armed
 * or open, and only for sessions after their arming night.
 *
 * Expiry is owned EXCLUSIVELY by reconciliation — the tick never expires a
 * row, it just stops watching brackets past their window. Expiring intraday
 * would destroy fills from dark sessions before their bars ever arrive
 * (bars only refresh at scan time). Daily brackets get "the first session
 * bar after the scan night", whatever date it lands on, which also keeps
 * post-holiday cohorts in the sample; weekly/monthly windows are calendar-
 * true (the tag is only valid while its week/month is the current one).
 */
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsIsAuthenticated } from '../brokers/tradestation/auth';
import { SHADOW } from '../config/constants';
import { emitAlert } from '../alerts/engine';
import { getBarsBetween, hitsForDate, latestFinishedScan } from '../db/ideas';
import type { HitRow } from '../db/ideas';
import {
  armTrades,
  closeTrade,
  expireArmedBracket,
  expireArmedBySide,
  expireTrade,
  fillTrade,
  getShadowTrade,
  pendingReconciliation,
  updateExcursion,
  watchRows,
  ArmSpec,
  ShadowTradeRow,
} from '../db/shadow-trades';
import { onScanComplete, ScanSummary } from '../ideas/scanner';
import { TradeLevels } from '../ideas/types';
import {
  applyBarToArmed,
  applyBarToOpen,
  applyQuoteToArmed,
  applyQuoteToOpen,
  quoteTriggersEntry,
  rMultiple,
  sizeQuantity,
  tradePnl,
  validBracket,
  BracketPlan,
} from './simulator';
import {
  etDateOf,
  etToday,
  isAfterClose,
  isBeforeOpen,
  isRegularSession,
  isoWeekFriday,
  isoWeekId,
  monthEnd,
  monthId,
  nextTradingDay,
  prevTradingDay,
} from '../util/market-hours';

/** Entry order type per setup — the levels object doesn't encode this. A new
 *  scanner key must be added here consciously before its hits are armed. */
const ENTRY_KIND: Record<string, 'stop' | 'limit'> = {
  'ten-ema-tag': 'stop',
  'ten-ema-tag-weekly': 'limit',
  'ten-ema-tag-monthly': 'limit',
};

/** TS quotes endpoint accepts up to ~100 symbols per request. */
const QUOTE_BATCH = 100;

let timer: NodeJS.Timeout | null = null;
let ticking = false;
let lastTickAt: string | null = null;
let lastError: string | null = null;
let heldForReconcile: string | null = null;
let lastSeenScanId = 0;
const lastQuotes = new Map<string, number>();

export interface ShadowEngineStatus {
  running: boolean;
  inSession: boolean;
  authenticated: boolean;
  watchingArmed: number;
  /** Armed rows past their window — not polled, awaiting reconciliation-night resolution. */
  staleArmed: number;
  watchingOpen: number;
  lastTickAt: string | null;
  lastError: string | null;
  /** Set while live prints are withheld because the previous session's bar
   *  hasn't been reconciled yet (see reconcileHold). */
  heldForReconcile: string | null;
  pollMs: number;
  topN: number;
  riskUsd: number;
  longOnly: boolean;
}

export function getShadowEngineStatus(): ShadowEngineStatus {
  const rows = watchRows();
  const today = etToday();
  return {
    running: timer !== null,
    inSession: isRegularSession(),
    authenticated: tsIsAuthenticated(),
    // Mirror the tick's predicate — "watching" means actually polled.
    watchingArmed: rows.filter((r) => r.status === 'armed' && r.expires_on >= today).length,
    staleArmed: rows.filter((r) => r.status === 'armed' && r.expires_on < today).length,
    watchingOpen: rows.filter((r) => r.status === 'open').length,
    lastTickAt,
    lastError,
    heldForReconcile,
    pollMs: SHADOW.POLL_MS,
    topN: SHADOW.TOP_N,
    riskUsd: SHADOW.RISK_USD,
    longOnly: SHADOW.LONG_ONLY,
  };
}

/** Last polled price for a symbol (dashboard uses this for live open-trade R). */
export function getLastQuote(symbol: string): number | null {
  return lastQuotes.get(symbol) ?? null;
}

export function startShadowEngine(): void {
  onScanComplete(handleScanComplete);
  // Boot catch-up: arming is idempotent, so re-arm from the latest finished
  // scan (covers scans that ran while this process was down, incl. CLI runs).
  try {
    processNewScan('startup');
  } catch (e) {
    console.error('[shadow] startup arming failed:', String(e));
  }
  timer = setInterval(() => void tick(), SHADOW.POLL_MS);
  console.log(`[shadow] engine started — polling every ${SHADOW.POLL_MS / 1000}s during RTH, top ${SHADOW.TOP_N} hits, $${SHADOW.RISK_USD} risk/trade (simulation only)`);
}

export function stopShadowEngine(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

// ── Live quote loop ──

async function tick(): Promise<void> {
  if (ticking || !isRegularSession() || !tsIsAuthenticated()) return;
  ticking = true;
  try {
    const today = etToday();
    // Scans can finish outside this process's hook (CLI runs, or a scan that
    // completed while we were mid-boot) — detect and arm them cheaply here.
    processNewScan('tick');

    // Armed brackets past their window are not watched (and NOT expired here
    // — reconciliation owns expiry so dark-session bars keep their chance to
    // fill them). Open positions are always watched.
    const rows = watchRows().filter(
      (r) => r.status === 'open' || r.expires_on >= today,
    );
    if (rows.length === 0) return;

    // Reconcile-before-tick. A session the engine slept through must be
    // settled from its BAR before any live print touches a row: otherwise an
    // open position whose stop was breached yesterday books today's catch-up
    // print instead (≈−19R of overshoot on the live book), and armed daily
    // brackets fill on the wrong session. Bars only refresh at scan time, so
    // "settled" means a scan finished since the previous session's close —
    // the scheduler's boot catch-up produces one within minutes; hold until it
    // does. Skipped BEFORE the quote fetch so the catch-up scan's bar pulls
    // aren't competing with quote polls for the same TradeStation budget.
    const hold = reconcileHold(today);
    if (hold) {
      if (hold !== heldForReconcile) console.warn(`[shadow] ${hold}`);
      heldForReconcile = hold;
      return;
    }
    if (heldForReconcile) console.log('[shadow] reconciled — resuming live fills');
    heldForReconcile = null;

    const symbols = [...new Set(rows.map((r) => r.ticker))];
    const priceBySymbol = new Map<string, number>();
    const openBySymbol = new Map<string, number>();
    for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
      const quotes = await fetchQuotes(symbols.slice(i, i + QUOTE_BATCH));
      for (const q of quotes) {
        const last = Number(q.Last); // TS returns numbers as strings
        if (!Number.isFinite(last) || last <= 0) continue;
        // Holiday/stale guard: only prints from today's ET session count.
        // Strict on purpose — a quote without a parseable TradeTime could be
        // a previous session's Last (isRegularSession opens on holidays).
        if (!q.TradeTime || etDateOf(q.TradeTime) !== today) continue;
        priceBySymbol.set(q.Symbol, last);
        lastQuotes.set(q.Symbol, last);
        const open = Number(q.Open);
        if (Number.isFinite(open) && open > 0) openBySymbol.set(q.Symbol, open);
      }
    }

    // Re-read the working set before applying: the scan-completion hook can
    // run inside the fetch awaits above and rewrite still-armed brackets
    // (HTF level drift) or bar-fill rows. Transitions must apply to CURRENT
    // state, never the pre-await snapshot — a stale plan would book fills at
    // superseded levels onto the rewritten row. Everything below is
    // synchronous, so nothing can interleave past this point.
    const freshRows = watchRows().filter(
      (r) => r.status === 'open' || r.expires_on >= today,
    );
    for (const row of freshRows) {
      const last = priceBySymbol.get(row.ticker);
      if (last === undefined) continue;
      applyQuote(row, last, today, openBySymbol.get(row.ticker));
    }
    lastTickAt = new Date().toISOString();
    lastError = null;
  } catch (e) {
    // Token-refresh backoff windows and transient HTTP errors land here —
    // record them for the status endpoint, log only on change to avoid spam.
    const msg = (e as Error).message ?? String(e);
    if (msg !== lastError) console.error('[shadow] poll tick failed:', msg);
    lastError = msg;
  } finally {
    ticking = false;
  }
}

/** Why live fills are withheld right now, or null when the previous session is settled. */
function reconcileHold(today: string): string | null {
  const prev = prevTradingDay(today);
  const scan = latestFinishedScan();
  // finished_at is SQLite datetime('now') — UTC without a zone marker.
  if (scan?.finished_at && isAfterClose(scan.finished_at.replace(' ', 'T') + 'Z', prev)) return null;
  return `no scan has finished since the ${prev} close — live fills held until its bar is reconciled`;
}

function planOf(row: ShadowTradeRow): BracketPlan {
  return {
    side: row.side,
    entryKind: row.entry_kind,
    entry: row.entry_price,
    stop: row.stop_price,
    target: row.target_price,
  };
}

function applyQuote(row: ShadowTradeRow, last: number, today: string, sessionOpen?: number): void {
  const plan = planOf(row);
  if (row.status === 'armed') {
    // A limit whose levels were resting before today's open (updated_at is
    // the last arm/refresh) and that the open gapped through executed at the
    // open, whenever the engine first sees it. A refresh during the session
    // re-places the order, so it falls back to the level.
    const gappedOpen =
      row.entry_kind === 'limit' &&
      sessionOpen !== undefined &&
      isBeforeOpen(row.updated_at.replace(' ', 'T') + 'Z', today) &&
      quoteTriggersEntry(plan, sessionOpen);
    const t = gappedOpen ? applyQuoteToArmed(plan, sessionOpen, true) : applyQuoteToArmed(plan, last);
    if (t.kind === 'none') return;
    fillTrade(row.id, t.fillPrice, 'quote');
    updateExcursion(row.id, row.side, t.fillPrice, t.fillPrice);
    console.log(`[shadow] FILL ${row.ticker} ${row.side} ${row.quantity} @ ${t.fillPrice} (${row.setup_key})`);
    // Live fill → push. This is the Phase 2 precursor: the trader hears about
    // the bracket the moment it would have triggered, and decides by hand.
    emitAlert({
      kind: 'shadow-fill', severity: 'info', dedupeKey: `shadow-fill:${row.id}`,
      title: `Shadow bracket filled: ${row.ticker} ${row.side} @ ${t.fillPrice}`,
      body: `${row.setup_name} · ${row.quantity} sh · stop ${row.stop_price} · target ${row.target_price} · $${row.risk_usd} risk. Simulation only — place it yourself if you want it real.`,
    });
    if (t.kind === 'fill-exit') {
      updateExcursion(row.id, row.side, t.exitPrice, t.exitPrice);
      recordExit(row.id, row.side, row.quantity, t.fillPrice, t.exitPrice, t.reason, row.risk_usd, 'quote');
    }
  } else if (row.status === 'open' && row.fill_price !== null) {
    // Every print widens MFE/MAE while open — including the one that exits
    // (the excursion guard requires status='open', so track before closing).
    updateExcursion(row.id, row.side, last, last);
    const t = applyQuoteToOpen(plan, last);
    if (t.kind !== 'exit') return;
    recordExit(row.id, row.side, row.quantity, row.fill_price, t.exitPrice, t.reason, row.risk_usd, 'quote');
  }
}

function recordExit(
  id: number,
  side: 'long' | 'short',
  quantity: number,
  fillPrice: number,
  exitPrice: number,
  reason: 'stop' | 'target' | 'manual',
  riskUsd: number,
  source: 'quote' | 'bar',
  sessionDate?: string,
): void {
  const pnlUsd = tradePnl(side, quantity, fillPrice, exitPrice);
  closeTrade(id, { exitPrice, reason, pnlUsd, rMultiple: rMultiple(pnlUsd, riskUsd), source, sessionDate });
  const trade = getShadowTrade(id);
  console.log(`[shadow] EXIT ${trade?.ticker ?? id} ${reason} @ ${exitPrice} → ${pnlUsd >= 0 ? '+' : ''}$${pnlUsd} (${rMultiple(pnlUsd, riskUsd)}R, ${source})`);
  if (source === 'quote' && trade) {
    emitAlert({
      kind: 'shadow-exit', severity: 'info', dedupeKey: `shadow-exit:${id}`,
      title: `Shadow ${reason}: ${trade.ticker} ${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(0)} (${rMultiple(pnlUsd, riskUsd)}R)`,
      body: `${trade.setup_name} · exited @ ${exitPrice}. If you took this one, check the real fill against it in the Shadow Book.`,
    });
  }
}

// ── Post-scan arming + bar reconciliation ──

function handleScanComplete(summary: ScanSummary): void {
  try {
    lastSeenScanId = summary.scanId;
    reconcilePending(summary.scanDate);
    armFromScan(summary.scanDate, 'scan');
  } catch (e) {
    console.error('[shadow] post-scan processing failed:', String(e));
  }
}

/** Reconcile + arm when a finished scan is newer than the last one we
 *  processed — covers boot catch-up and scans run by other processes (CLI). */
function processNewScan(trigger: string): void {
  const scan = latestFinishedScan();
  if (!scan || scan.id === lastSeenScanId) return;
  lastSeenScanId = scan.id;
  reconcilePending(scan.scan_date);
  armFromScan(scan.scan_date, trigger);
}

interface ParsedHit {
  levels: TradeLevels;
  levelsConfirm: TradeLevels | null;
  stats: Record<string, string | number | boolean | null>;
}

function parseHit(row: HitRow): ParsedHit | null {
  try {
    const parsed = JSON.parse(row.stats_json) as {
      stats?: ParsedHit['stats'];
      levels?: TradeLevels;
      levelsConfirm?: TradeLevels | null;
    };
    if (!parsed.levels) return null;
    return { levels: parsed.levels, levelsConfirm: parsed.levelsConfirm ?? null, stats: parsed.stats ?? {} };
  } catch {
    return null;
  }
}

function periodFor(setupKey: string, scanDate: string): { periodId: string; expiresOn: string } {
  if (setupKey === 'ten-ema-tag-weekly') {
    return { periodId: isoWeekId(scanDate), expiresOn: isoWeekFriday(scanDate) };
  }
  if (setupKey === 'ten-ema-tag-monthly') {
    return { periodId: monthId(scanDate), expiresOn: monthEnd(scanDate) };
  }
  // Daily tags are one-session triggers: valid only for the next trading day.
  return { periodId: scanDate, expiresOn: nextTradingDay(scanDate) };
}

function armFromScan(scanDate: string, trigger: string): void {
  // Keyed by scan_date, not scan_id: same-night re-scans reassign hits'
  // scan_id (possibly to a later errored run), but the night's hits are
  // stable under their date.
  const hits = hitsForDate(scanDate); // already score DESC
  const specs: ArmSpec[] = [];
  let budget = 0; // insertable (non-refresh-only) specs so far
  let skippedUnsizable = 0;
  let expiredUnsizable = 0;
  let skippedInvalid = 0;
  let expiredInvalid = 0;
  let skippedShort = 0;
  let skippedEmpirical = 0;
  // Long-only cutover: any short bracket still waiting from before the
  // switch is retired (idempotent — 0 after the first night). Open shorts
  // are left to run to their exit like any other position.
  let expiredShort = SHADOW.LONG_ONLY ? expireArmedBySide('short') : 0;
  // First session a bracket armed tonight could fill in (holiday-aware).
  const firstSession = nextTradingDay(scanDate);
  for (const hit of hits) {
    const entryKind = ENTRY_KIND[hit.setup_key];
    if (!entryKind) continue; // watch hits and unknown future setups
    const parsed = parseHit(hit);
    if (!parsed) continue;
    const { periodId, expiresOn } = periodFor(hit.setup_key, scanDate);
    // The window must contain at least one session — a weekly tag scanned on
    // its own Friday, or a month ending on a weekend, never gets one and
    // would only ever exist to be auto-expired.
    if (firstSession > expiresOn) continue;
    const d = parsed.stats['direction'];
    const side: 'long' | 'short' =
      d === 'long' || d === 'short' ? d : parsed.stats['side'] === 'above' ? 'long' : 'short';
    if (SHADOW.LONG_ONLY && side === 'short') {
      // Tonight the idea is a short. An earlier night's LONG bracket for
      // this period no longer describes it — retire it rather than leave
      // stale long levels live and unrefreshed. (A guard: since 2026-10-19
      // an HTF tag's direction follows its streak's side, fixed for the
      // period; before, it followed the close, which sits at the EMA and
      // flipped night to night.)
      skippedShort++;
      if (expireArmedBracket(hit.ticker, hit.setup_key, periodId)) expiredShort++;
      if (entryKind === 'limit' && expireArmedBracket(hit.ticker, `${hit.setup_key}-confirm`, periodId)) expiredShort++;
      continue;
    }
    // Empirical 6-count gate for daily 10 EMA tags (2021–2026 study): only arm
    // A+ Core / Core longs when SPY > 50d SMA. Hits without these stat keys
    // (legacy rows / synthetic fixtures) pass through unchanged.
    if (hit.setup_key === 'ten-ema-tag') {
      const emp = typeof parsed.stats['empirical filter'] === 'string' ? parsed.stats['empirical filter'] : null;
      const regime = typeof parsed.stats['market regime'] === 'string' ? parsed.stats['market regime'] : null;
      const isCore = emp === null || emp.startsWith('A+ Core') || emp.startsWith('Core');
      const regimeOk = regime === null || !regime.startsWith('SPY < 50d');
      if (!isCore || !regimeOk) {
        skippedEmpirical++;
        continue;
      }
    }
    const close = typeof parsed.stats['close'] === 'number' ? parsed.stats['close'] : null;
    const main = validBracket(parsed.levels, side, close);
    const quantity = main ? sizeQuantity(main.entry, main.stop, SHADOW.RISK_USD, SHADOW.MAX_NOTIONAL_USD) : 0;
    // Beyond the nightly budget, re-fired HTF hits still refresh their
    // already-armed rows (levels drift with the developing period bar) —
    // they just can't arm NEW brackets. A hit and its '-confirm' variant are
    // one idea: they share a single budget slot.
    const refreshOnly = budget >= SHADOW.TOP_N;
    let usedSlot = false;
    if (!main) {
      // No bracket tonight — e.g. an HTF tag that closed through its stop —
      // but the confirm variant below can still carry the idea. An earlier
      // night's levels for this period are superseded: retire them.
      skippedInvalid++;
      if (expireArmedBracket(hit.ticker, hit.setup_key, periodId)) expiredInvalid++;
    } else if (quantity < 1) {
      // Tonight's bracket isn't tradeable at our sizing. If an earlier night
      // armed this period, its now-superseded levels must not stay live.
      skippedUnsizable++;
      if (expireArmedBracket(hit.ticker, hit.setup_key, periodId)) expiredUnsizable++;
    } else {
      const { entry, stop, target } = main;
      usedSlot = true;
      specs.push({
        hitId: hit.id,
        scanDate,
        periodId,
        ticker: hit.ticker,
        setupKey: hit.setup_key,
        setupName: hit.setup_name,
        score: hit.score,
        side,
        entryKind,
        entry,
        stop,
        target,
        quantity,
        riskUsd: Math.round(Math.abs(entry - stop) * quantity * 100) / 100,
        expiresOn,
        refreshOnly,
      });
    }
    // ── '-confirm' A/B variant (HTF limit setups only): same hit, stop-entry
    // above the daily retest bar instead of a resting band-edge limit. Only
    // exists on nights the daily bar has actually retested the band zone; a
    // previously-armed confirm row keeps waiting at its last retest levels on
    // nights without one. Never emitted by the scanner as its own hit — the
    // key suffix keeps the Shadow Book's per-setup expectancy split clean.
    if (entryKind === 'limit') {
      const cl = validBracket(parsed.levelsConfirm, side, close);
      const cKey = `${hit.setup_key}-confirm`;
      if (cl) {
        const cQty = sizeQuantity(cl.entry, cl.stop, SHADOW.RISK_USD, SHADOW.MAX_NOTIONAL_USD);
        if (cQty < 1) {
          skippedUnsizable++;
          if (expireArmedBracket(hit.ticker, cKey, periodId)) expiredUnsizable++;
        } else {
          usedSlot = true;
          specs.push({
            hitId: hit.id,
            scanDate,
            periodId,
            ticker: hit.ticker,
            setupKey: cKey,
            setupName: `${hit.setup_name} · Confirm`,
            score: hit.score,
            side,
            entryKind: 'stop',
            entry: cl.entry,
            stop: cl.stop,
            target: cl.target,
            quantity: cQty,
            riskUsd: Math.round(Math.abs(cl.entry - cl.stop) * cQty * 100) / 100,
            expiresOn,
            refreshOnly,
          });
        }
      }
    }
    if (usedSlot && !refreshOnly) budget++;
  }
  const res = armTrades(specs);
  console.log(
    `[shadow] ${trigger}: armed ${res.armed} new, refreshed ${res.refreshed} bracket(s) for ${scanDate}` +
    (res.untouched ? ` (${res.untouched} already resolved)` : '') +
    (skippedUnsizable ? ` (${skippedUnsizable} unsizable, ${expiredUnsizable} stale bracket(s) retired)` : '') +
    (skippedInvalid ? ` (${skippedInvalid} without a valid bracket, ${expiredInvalid} stale bracket(s) retired)` : '') +
    (skippedShort || expiredShort ? ` (long-only: ${skippedShort} short hit(s) skipped, ${expiredShort} short bracket(s) retired)` : '') +
    (skippedEmpirical ? ` (empirical/regime gate: ${skippedEmpirical} daily tag(s) skipped)` : ''),
  );
}

/**
 * Resolve armed/open rows from earlier scan nights against the daily bars of
 * the sessions the engine may have missed. Runs before arming each new scan
 * night (bars are freshly refreshed then). Conservative bar rules throughout.
 *
 * Entry-window semantics:
 *   · daily tags get exactly the FIRST session bar after their scan night,
 *     whatever calendar date it lands on (holiday-proof);
 *   · weekly/monthly tags can fill on any bar dated ≤ expires_on (their
 *     week/month), since the tag is only valid while its period is current.
 * The EXIT walk always continues through the just-scanned session — expiry
 * bounds entries, never the management of a position already filled.
 */
function reconcilePending(scanDate: string): void {
  const rows = pendingReconciliation(scanDate);
  let resolved = 0;
  for (const row of rows) {
    const plan = planOf(row);
    const isDaily = row.setup_key === 'ten-ema-tag';
    if (row.status === 'armed') {
      const bars = getBarsBetween(row.ticker, row.scan_date, scanDate);
      let state: 'armed' | 'open' | 'done' | 'expired' = 'armed';
      let fillPrice = 0;
      for (let i = 0; i < bars.length; i++) {
        const bar = bars[i];
        if (state === 'armed') {
          const entryEligible = isDaily ? i === 0 : bar.date <= row.expires_on;
          if (!entryEligible) {
            state = 'expired'; // entry window closed without a fill
            break;
          }
          const t = applyBarToArmed(plan, bar);
          if (t.kind === 'fill') {
            fillTrade(row.id, t.fillPrice, 'bar', bar.date);
            // Fill-bar high/low ordering vs the fill is unknowable — seed
            // excursions at the fill itself; later bars widen them honestly.
            updateExcursion(row.id, row.side, t.fillPrice, t.fillPrice);
            fillPrice = t.fillPrice;
            state = 'open';
            resolved++;
          } else if (t.kind === 'fill-exit') {
            fillTrade(row.id, t.fillPrice, 'bar', bar.date);
            updateExcursion(row.id, row.side, t.fillPrice, t.fillPrice);
            updateExcursion(row.id, row.side, t.exitPrice, t.exitPrice);
            recordExit(row.id, row.side, row.quantity, t.fillPrice, t.exitPrice, t.reason, row.risk_usd, 'bar', bar.date);
            state = 'done';
            resolved++;
            break;
          } else if (isDaily) {
            state = 'expired'; // the one valid session passed untouched
            break;
          }
        } else if (state === 'open') {
          const t = applyBarToOpen(plan, bar, true);
          if (t.kind === 'exit') {
            // Exit-bar extremes are excluded: the favorable side may postdate
            // the stop (ordering unknowable); the adverse side is bounded by
            // exit_price already.
            recordExit(row.id, row.side, row.quantity, fillPrice, t.exitPrice, t.reason, row.risk_usd, 'bar', bar.date);
            state = 'done';
            break;
          }
          updateExcursion(row.id, row.side, bar.high, bar.low);
        }
      }
      if (state === 'expired') {
        expireTrade(row.id);
        resolved++;
      } else if (
        state === 'armed' &&
        row.expires_on < scanDate &&
        (bars.length === 0 || bars[bars.length - 1].date < scanDate)
      ) {
        // Window past and this ticker's bars never arrived or stopped
        // arriving mid-period (pruned from the universe / delisted) — expire
        // rather than leak an armed row forever. When bars are current, the
        // walk always meets a bar dated past expires_on and expires above.
        expireTrade(row.id);
        resolved++;
      }
    } else if (row.status === 'open' && row.fill_price !== null && row.filled_at) {
      // Walk bars strictly after the fill's ET session. Bar-resolved fills
      // stamp filled_at with the fill BAR's session, so this resumes from the
      // right place; for quote fills the fill session itself is deliberately
      // not re-walked (its pre-fill prints would book false stops — a missed
      // crash-day exit self-corrects on later bars instead).
      const fillDate = etDateOf(row.filled_at.replace(' ', 'T') + 'Z') ?? row.scan_date;
      const bars = getBarsBetween(row.ticker, fillDate, scanDate);
      for (const bar of bars) {
        const t = applyBarToOpen(plan, bar, true);
        if (t.kind === 'exit') {
          recordExit(row.id, row.side, row.quantity, row.fill_price, t.exitPrice, t.reason, row.risk_usd, 'bar', bar.date);
          resolved++;
          break;
        }
        updateExcursion(row.id, row.side, bar.high, bar.low);
      }
    }
  }
  if (rows.length > 0) {
    console.log(`[shadow] reconciled ${rows.length} carried bracket(s) from daily bars — ${resolved} state change(s)`);
  }
}

/** Manually close an open shadow position at a given price (dashboard button). */
export function manualClose(id: number, price: number): ShadowTradeRow | null {
  const row = getShadowTrade(id);
  if (!row || row.status !== 'open' || row.fill_price === null) return null;
  recordExit(row.id, row.side, row.quantity, row.fill_price, price, 'manual', row.risk_usd, 'quote');
  return getShadowTrade(id);
}
