/**
 * Long daily history for the stretch strip (stretch_bars). The track records
 * need decades (QQQ since 1999, the sector SPDRs since 1999), which idea_bars
 * deliberately doesn't hold: its SPY calendar is the event study's.
 *
 * Every refresh re-downloads each symbol's whole history (one TradeStation
 * request each, 12 a session) and replaces its rows. An incremental fetch
 * would never revisit old bars, so a split TradeStation back-adjusts later, or
 * a bar stored before it settled, would stay wrong forever.
 *
 * Two guards around that replace (2026-11-22, when TradeStation's daily
 * history for $VIX.X / $VIX3M.X / $VVIX.X stopped at Thursday over the weekend
 * while their quotes carried Friday's close, and a restart's re-download
 * dropped the stored Friday bars from all three monitors): a download that
 * ends before the stored bars keeps the stored ones after its end
 * (`mergeDownload`); and a session that is over (it's a later ET day) but
 * still missing takes its bar from the symbol's quote when the quote is from
 * that session (`quoteSessionBar`: its official open/high/low/close). The next
 * download that has TradeStation's own bar replaces it.
 */
import { fetchQuotesDetailed } from '../brokers/tradestation/quotes';
import type { TSQuote } from '../brokers/tradestation/quotes';
import { withTsBackoff } from '../brokers/tradestation/throttle';
import { getDb } from '../db/schema';
import { fetchBars } from '../ideas/bars';
import { MIN_KEEP, mergeDownload } from '../ideas/series-heal';
import { DailyBar } from '../ideas/types';
import { etDateOf, etToday } from '../util/market-hours';

/** TradeStation serves up to 57,600 daily bars; 10,000 covers 1990 → today for $VIX.X. */
const FULL_BARS_BACK = 10_000;
const REQUEST_GAP_MS = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function stretchBars(symbol: string): DailyBar[] {
  return getDb()
    .prepare('SELECT date, open, high, low, close, volume FROM stretch_bars WHERE symbol = ? ORDER BY date')
    .all(symbol) as DailyBar[];
}

export function lastStretchBar(symbol: string): string | null {
  const r = getDb().prepare('SELECT MAX(date) AS d FROM stretch_bars WHERE symbol = ?').get(symbol) as { d: string | null };
  return r?.d ?? null;
}

function storedCount(symbol: string): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM stretch_bars WHERE symbol = ?').get(symbol) as { n: number }).n;
}

/** Replace a symbol's history in one transaction. */
export function replaceStretchBars(symbol: string, bars: DailyBar[]): void {
  const db = getDb();
  const del = db.prepare('DELETE FROM stretch_bars WHERE symbol = ?');
  const insert = db.prepare(`
    INSERT INTO stretch_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction((list: DailyBar[]) => {
    del.run(symbol);
    for (const b of list) insert.run(symbol, b.date, b.open, b.high, b.low, b.close, b.volume);
  })(bars);
}

// mergeDownload lives in src/ideas/series-heal.ts (the idea_bars split heal
// uses it too); re-exported so existing imports keep working.
export { mergeDownload } from '../ideas/series-heal';

/**
 * A missing past session's bar from the symbol's quote: only when that session
 * is over (`today` is a later ET day) and the quote's last trade is on it, so
 * its open/high/low/close are that session's final ones (on a weekend, a Cboe
 * index's 4:15 PM settle; a forex quote's 5 PM close). Null otherwise.
 */
export function quoteSessionBar(q: TSQuote, session: string, today: string): DailyBar | null {
  if (!(today > session) || !q.TradeTime || etDateOf(q.TradeTime) !== session) return null;
  const close = Number(q.Close) > 0 ? Number(q.Close) : Number(q.Last);
  if (!(close > 0)) return null;
  const open = Number(q.Open) > 0 ? Number(q.Open) : close;
  const high = Math.max(Number(q.High) > 0 ? Number(q.High) : close, open, close);
  const low = Math.min(Number(q.Low) > 0 ? Number(q.Low) : close, open, close);
  return { date: session, open, high, low, close, volume: Number(q.Volume) || 0 };
}

/**
 * Re-download `symbols` and keep only bars through `session` (the last settled
 * session): TradeStation hands over today's bar from 4:10 PM ET, before the
 * strip counts it as settled at 4:30. Stored bars past a short download are
 * kept, and a past session still missing afterwards is topped up from quotes
 * (see the header).
 */
export async function refreshStretchBars(
  symbols: readonly string[],
  session: string,
  onProgress?: (done: number, total: number) => void,
): Promise<{ failed: { symbol: string; error: string }[]; toppedUp: string[] }> {
  const failed: { symbol: string; error: string }[] = [];
  let done = 0;
  for (const symbol of symbols) {
    try {
      const bars = (await withTsBackoff(() => fetchBars(symbol, FULL_BARS_BACK))).filter((b) => b.date <= session);
      const had = storedCount(symbol);
      if (bars.length === 0) throw new Error('no bars returned');
      if (bars.length < had * MIN_KEEP) throw new Error(`only ${bars.length} bars returned vs ${had} stored; kept the stored ones`);
      const merged = mergeDownload(bars, had ? stretchBars(symbol) : [], session);
      if (merged.length > bars.length) {
        console.warn(`[stretch-bars] ${symbol}: TradeStation's history ends ${bars.at(-1)!.date}; kept ${merged.length - bars.length} stored bar(s) after it`);
      }
      replaceStretchBars(symbol, merged);
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status;
      failed.push({ symbol, error: status ? `HTTP ${status}` : (e as Error).message });
    }
    onProgress?.(++done, symbols.length);
    await sleep(REQUEST_GAP_MS);
  }

  // A session that's over but still missing (TradeStation publishing a daily bar late): top it up from the quote.
  const toppedUp: string[] = [];
  const today = etToday();
  const failedSet = new Set(failed.map((f) => f.symbol));
  const short = today > session ? symbols.filter((s) => !failedSet.has(s) && (lastStretchBar(s) ?? '') < session && lastStretchBar(s) !== null) : [];
  if (short.length) {
    try {
      const { quotes } = await withTsBackoff(() => fetchQuotesDetailed([...short]));
      const insert = getDb().prepare('INSERT OR IGNORE INTO stretch_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const q of quotes) {
        if (!short.includes(q.Symbol)) continue;
        const b = quoteSessionBar(q, session, today);
        if (!b) continue;
        insert.run(q.Symbol, b.date, b.open, b.high, b.low, b.close, b.volume);
        toppedUp.push(q.Symbol);
      }
      if (toppedUp.length) console.warn(`[stretch-bars] ${toppedUp.join(', ')}: no ${session} bar in TradeStation's history yet; added it from the session's final quote`);
    } catch (e) {
      console.warn(`[stretch-bars] quote top-up failed: ${(e as Error).message}`);
    }
  }
  return { failed, toppedUp };
}
