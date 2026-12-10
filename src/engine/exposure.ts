import { UnifiedPosition, ExposureBreakdown, PositioningRow } from '../brokers/types';
import { getFuturesRootSymbol } from '../config/constants';

/**
 * Long/short exposure aggregation for the KPI tiles and positioning view.
 *
 * Exposure is measured in USD notional:
 *   - equities / options / crypto: market value
 *   - futures: contract notional (price × multiplier × qty)
 * Sign comes from quantity (short = negative). Options use premium market value
 * as a simple notional proxy (not delta-adjusted).
 */

type BucketKey = 'gold' | 'index_futures' | 'rates' | 'commodities';

// Futures root → positioning bucket (mirrors the reference's Broad Market /
// Commodities / Rates grouping, with metals split out as "Gold").
const FUTURES_BUCKET: Record<string, BucketKey> = {
  '/ES': 'index_futures', '/MES': 'index_futures', '/NQ': 'index_futures', '/MNQ': 'index_futures',
  '/RTY': 'index_futures', '/YM': 'index_futures', '/MYM': 'index_futures', '/NKD': 'index_futures',
  '/GC': 'gold', '/MGC': 'gold', '/SI': 'gold', '/SIL': 'gold', '/PL': 'gold', '/PA': 'gold',
  '/ZB': 'rates', '/ZN': 'rates', '/ZT': 'rates', '/ZF': 'rates', '/UB': 'rates',
  '/CL': 'commodities', '/MCL': 'commodities', '/NG': 'commodities', '/HG': 'commodities',
  '/ZW': 'commodities', '/ZC': 'commodities', '/ZS': 'commodities', '/ZL': 'commodities',
};

const BUCKET_LABELS: Record<string, string> = {
  stocks: 'Stocks', options: 'Options', crypto: 'Crypto',
  index_futures: 'Index Futures', gold: 'Gold', rates: 'Rates', commodities: 'Commodities', other: 'Other',
};

// Display order for the positioning rows.
const ROW_ORDER = ['stocks', 'options', 'crypto', 'index_futures', 'gold', 'rates', 'commodities', 'other'];

/** Signed USD notional for a position (negative when short). */
function signedNotional(p: UnifiedPosition): number {
  const sign = p.quantity < 0 ? -1 : 1;
  const mag = p.assetType === 'future'
    ? Math.abs(p.notionalValue ?? p.currentPrice * (p.contractMultiplier ?? 1) * p.quantity)
    : Math.abs(p.marketValue);
  return sign * mag;
}

function bucketKey(p: UnifiedPosition): string {
  switch (p.assetType) {
    case 'equity': return 'stocks';
    case 'option': return 'options';
    case 'crypto': return 'crypto';
    case 'future': return FUTURES_BUCKET[getFuturesRootSymbol(p.symbol)] ?? 'commodities';
    default: return 'other';
  }
}

export function computeExposure(positions: UnifiedPosition[]): ExposureBreakdown {
  const rows = new Map<string, PositioningRow>();
  let grossLong = 0;
  let grossShort = 0;

  for (const p of positions) {
    const sn = signedNotional(p);
    if (sn === 0) continue;
    const key = bucketKey(p);
    let row = rows.get(key);
    if (!row) { row = { key, label: BUCKET_LABELS[key] ?? key, long: 0, short: 0, net: 0 }; rows.set(key, row); }
    if (sn >= 0) { row.long += sn; grossLong += sn; } else { row.short += -sn; grossShort += -sn; }
    row.net += sn;
  }

  const ordered: PositioningRow[] = [];
  for (const k of ROW_ORDER) { const r = rows.get(k); if (r) ordered.push(r); }
  for (const [k, r] of rows) if (!ROW_ORDER.includes(k)) ordered.push(r);

  return { netLong: grossLong - grossShort, grossLong, grossShort, rows: ordered };
}
