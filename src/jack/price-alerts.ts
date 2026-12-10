/**
 * Price alerts set by clicking the JACK chart. Each alert is one level on one
 * symbol. Its direction comes from where price was when it was set — a level
 * above the last trade fires when price trades up to it, one below when price
 * trades down to it — and it fires once, then stays listed as triggered for a
 * day.
 *
 * Checked on their own loop, independent of the universe poller and of
 * whether a JACK window is open: every POLL_MS from the premarket open (4:00
 * ET) to the close, quoting only the symbols that carry an active alert
 * (quotes the universe poll fetched moments ago are reused). After the bell
 * the shared quotes hold the official close, so after-hours prints don't
 * trigger. Delivery is the dashboard's alert engine: toast, browser
 * notification, ALERT_WEBHOOK_URL.
 */
import { getDb } from '../db/schema';
import { emitAlert } from '../alerts/engine';
import { getQuote, quoteNow, refreshQuotes, sessionPhase } from './quotes';

const POLL_MS = 15_000;
/** A quote younger than this (e.g. from the universe poll) is reused, not re-fetched. */
const REUSE_QUOTE_MS = 10_000;
/** Triggered alerts stay listed this long. */
const KEEP_TRIGGERED_HOURS = 24;

export type AlertDirection = 'above' | 'below';

export interface PriceAlert {
  id: number;
  symbol: string;
  price: number;
  direction: AlertDirection;
  status: 'active' | 'triggered';
  createdPrice: number;
  createdAt: string;
  triggeredAt: string | null;
  triggerPrice: number | null;
  /** Latest polled price, for distance-to-level in the lists. */
  last: number | null;
}

interface Row {
  id: number; symbol: string; price: number; direction: AlertDirection; status: 'active' | 'triggered';
  created_price: number; created_at: string; triggered_at: string | null; trigger_price: number | null;
}

const toAlert = (r: Row): PriceAlert => ({
  id: r.id, symbol: r.symbol, price: r.price, direction: r.direction, status: r.status,
  createdPrice: r.created_price, createdAt: r.created_at, triggeredAt: r.triggered_at, triggerPrice: r.trigger_price,
  last: getQuote(r.symbol)?.last ?? null,
});

export class PriceAlertError extends Error {}

// ── Pure helpers ─────────────────────────────────────────────────────────────

/** Which way price has to travel from `last` to reach `level`; null when it's already there. */
export function directionFor(level: number, last: number): AlertDirection | null {
  if (level > last) return 'above';
  if (level < last) return 'below';
  return null;
}

/** Whether a print at `last` has reached the alert's level. */
export function reached(a: { price: number; direction: AlertDirection }, last: number): boolean {
  return a.direction === 'above' ? last >= a.price : last <= a.price;
}

/** Same decimals the chart shows: 2 at $10+, 3 at $1+, else 4. */
export function fmtLevel(p: number): string {
  return p.toFixed(p >= 10 ? 2 : p >= 1 ? 3 : 4);
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

let activeCount = 0;
const refreshActiveCount = () => {
  activeCount = (getDb().prepare("SELECT COUNT(*) AS n FROM jack_price_alerts WHERE status = 'active'").get() as { n: number }).n;
};

/** Active alerts plus those triggered in the last day — all symbols, or one. */
export function listPriceAlerts(symbol?: string): PriceAlert[] {
  const rows = getDb().prepare(`
    SELECT * FROM jack_price_alerts
    WHERE (status = 'active' OR triggered_at >= datetime('now', '-${KEEP_TRIGGERED_HOURS} hours'))
      AND (? IS NULL OR symbol = ?)
    ORDER BY status = 'active' DESC, symbol, price DESC
  `).all(symbol ?? null, symbol ?? null) as Row[];
  return rows.map(toAlert);
}

export async function createPriceAlert(symbol: string, price: number): Promise<PriceAlert> {
  if (!(Number.isFinite(price) && price > 0)) throw new PriceAlertError('price must be a positive number');
  const level = Math.round(price * 1e4) / 1e4;
  const q = await quoteNow(symbol);
  if (!q) throw new PriceAlertError(`no quote for ${symbol} — TradeStation must be authorized`);
  const direction = directionFor(level, q.last);
  if (!direction) throw new PriceAlertError(`${symbol} is trading at ${fmtLevel(level)} right now`);
  const id = Number(getDb().prepare(`
    INSERT INTO jack_price_alerts (symbol, price, direction, created_price) VALUES (?, ?, ?, ?)
  `).run(symbol, level, direction, q.last).lastInsertRowid);
  refreshActiveCount();
  return toAlert(getDb().prepare('SELECT * FROM jack_price_alerts WHERE id = ?').get(id) as Row);
}

export function deletePriceAlert(id: number): boolean {
  const ok = getDb().prepare('DELETE FROM jack_price_alerts WHERE id = ?').run(id).changes > 0;
  refreshActiveCount();
  return ok;
}

// ── Checking ─────────────────────────────────────────────────────────────────

const etStamp = (sqliteUtc: string) => new Date(`${sqliteUtc.replace(' ', 'T')}Z`).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

async function check(): Promise<void> {
  const phase = sessionPhase();
  if (activeCount === 0 || (phase !== 'pre' && phase !== 'rth')) return;
  const active = (getDb().prepare("SELECT * FROM jack_price_alerts WHERE status = 'active'").all() as Row[]).map(toAlert);
  const symbols = [...new Set(active.map((a) => a.symbol))];
  const stale = symbols.filter((s) => {
    const q = getQuote(s);
    return !q || Date.now() - q.fetchedAt > REUSE_QUOTE_MS;
  });
  if (stale.length) await refreshQuotes(stale);

  const mark = getDb().prepare(`
    UPDATE jack_price_alerts SET status = 'triggered', triggered_at = datetime('now'), trigger_price = ?
    WHERE id = ? AND status = 'active'
  `);
  for (const a of active) {
    const q = getQuote(a.symbol);
    if (!q || !reached(a, q.last)) continue;
    if (mark.run(q.last, a.id).changes === 0) continue; // deleted meanwhile
    emitAlert({
      kind: 'price-alert',
      severity: 'warn',
      title: `${a.symbol} ${a.direction === 'above' ? 'up to' : 'down to'} ${fmtLevel(a.price)}`,
      body: `last ${fmtLevel(q.last)} · alert set ${etStamp(a.createdAt)} ET with price at ${fmtLevel(a.createdPrice)}`,
      dedupeKey: `price-alert:${a.id}`,
    });
  }
  refreshActiveCount();
}

let timer: NodeJS.Timeout | null = null;

function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    check()
      .catch((err) => console.warn('[jack] price alert check failed:', String(err)))
      .finally(() => schedule(POLL_MS));
  }, ms);
}

export function startPriceAlerts(): void {
  refreshActiveCount();
  schedule(20_000);
}

export function stopPriceAlerts(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
