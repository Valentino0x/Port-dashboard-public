/**
 * The tax desk's inputs from the database, and the model built from them,
 * kept for a minute (the pre-trade check and the panel ask often; a rebuild
 * over ~5,000 fills takes a fraction of a second, and it is rebuilt at once
 * when the fills or the imported lots change).
 */
import { getDb } from '../db/schema';
import { etToday } from '../util/market-hours';
import { barsSymbolFor, optionTerms } from './instruments';
import type { TaxFill } from './lots';
import { buildTaxModel, type ClosedLotRow, type Prior1256Row, type TaxInputs, type TaxModel } from './summary';

export function loadTaxInputs(year: number, asOf = etToday()): TaxInputs {
  const db = getDb();
  const fills = db.prepare(`
    SELECT fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, time, et_date, fees, seq
    FROM fills ORDER BY COALESCE(seq, rowid), fill_id`).all() as TaxFill[];
  const closedLots = db.prepare('SELECT * FROM closed_account_lots ORDER BY sale_date, source_key').all() as ClosedLotRow[];
  const lifo = db.prepare(`SELECT account_tag, symbol, realized_pnl FROM closed_trades WHERE broker IN ('tradestation', 'schwab')`)
    .all() as TaxInputs['lifo'];
  const prior = db.prepare('SELECT year, net, capital_gain_net, source, note, updated_at FROM tax_prior_1256 ORDER BY year').all() as Prior1256Row[];
  return { year, asOf, fills, closedLots, lifo, prior, expiryCloses: expiryCloses(fills, asOf) };
}

/** The underlying's close on each past option expiry in the fills (idea_bars; index options read the cash index). */
function expiryCloses(fills: TaxFill[], asOf: string): Record<string, number> {
  const get = getDb().prepare('SELECT close FROM idea_bars WHERE symbol = ? AND date = ?').pluck();
  const out: Record<string, number> = {};
  const seen = new Set<string>();
  for (const f of fills) {
    if (f.asset_type !== 'option') continue;
    const t = optionTerms(f.symbol);
    if (!t || t.expiry >= asOf) continue;
    const k = `${t.underlying}|${t.expiry}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const b = barsSymbolFor(t.underlying);
    const c = get.get(b.symbol, t.expiry) as number | undefined;
    if (c != null && c > 0) out[k] = c * b.scale;
  }
  return out;
}

/** What the model depends on, cheaply: it is rebuilt when this changes. */
function fingerprint(): string {
  const db = getDb();
  const f = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS s, COALESCE(SUM(quantity * price), 0) AS v FROM fills').get() as { n: number; s: number; v: number };
  const c = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(imported_at), \'\') AS t, COALESCE(SUM(pnl), 0) AS p FROM closed_account_lots').get() as { n: number; t: string; p: number };
  const p = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), \'\') AS t, COALESCE(SUM(net), 0) AS s FROM tax_prior_1256').get() as { n: number; t: string; s: number };
  return `${f.n}:${f.s}:${f.v.toFixed(2)}|${c.n}:${c.t}:${c.p.toFixed(2)}|${p.n}:${p.t}:${p.s.toFixed(2)}`;
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; key: string; model: TaxModel }>();

/** The tax model for a year (default: this year), memoized for a minute on the data's fingerprint. */
export function taxModel(year?: number, opts: { fresh?: boolean } = {}): TaxModel {
  const asOf = etToday();
  const y = year ?? Number(asOf.slice(0, 4));
  const key = `${fingerprint()}|${asOf}`;
  const hit = cache.get(String(y));
  if (!opts.fresh && hit && hit.key === key && Date.now() - hit.at < TTL_MS) return hit.model;
  const model = buildTaxModel(loadTaxInputs(y, asOf));
  cache.set(String(y), { at: Date.now(), key, model });
  return model;
}

/**
 * Enter (or change) a prior year's figures by hand: its net Section 1256
 * (Form 6781 line 7) and its capital gain net income (Schedule D line 16 when
 * a gain; 0 for a loss year), the two caps on a carryback into it.
 */
export function setPrior1256(year: number, net: number, note: string | null, capitalGainNet: number | null = null): Prior1256Row {
  const db = getDb();
  db.prepare(`
    INSERT INTO tax_prior_1256 (year, net, capital_gain_net, source, note, updated_at) VALUES (?, ?, ?, 'manual', ?, datetime('now'))
    ON CONFLICT(year) DO UPDATE SET net = excluded.net, capital_gain_net = excluded.capital_gain_net, source = 'manual',
      note = excluded.note, updated_at = excluded.updated_at`)
    .run(year, net, capitalGainNet, note);
  cache.clear();
  return db.prepare('SELECT year, net, capital_gain_net, source, note, updated_at FROM tax_prior_1256 WHERE year = ?').get(year) as Prior1256Row;
}
