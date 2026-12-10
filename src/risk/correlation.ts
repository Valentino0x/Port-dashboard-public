import { UnifiedPosition } from '../brokers/types';
import { fetchAlignedHistory, logReturns } from './price-history';
import { getFuturesRootSymbol } from '../config/constants';

export interface CrossAssetEntry {
  row: string;
  col: string;
  value: number;
}

export interface CrossAssetCorrelation {
  assets: string[];
  symbols: string[];
  matrix: (number | null)[][];
  lookbackDays: number;
}

export interface CorrelationResult {
  symbols: string[];
  matrix: (number | null)[][];
  crossAsset: CrossAssetCorrelation;
  lookbackDays: number;
  asOf: string;
}

/** Extract unique underlying symbols from positions. */
export function extractUnderlyings(positions: UnifiedPosition[]): string[] {
  const seen = new Set<string>();
  for (const pos of positions) {
    if (pos.assetType === 'option') {
      seen.add(pos.underlyingSymbol ?? pos.symbol);
    } else if (pos.assetType === 'future') {
      // Use futures root (e.g., /ES from /ESH26) — will be mapped to proxy
      seen.add(getFuturesRootSymbol(pos.symbol));
    } else {
      seen.add(pos.symbol);
    }
  }
  return [...seen].sort();
}

function pearsonCorr(a: number[], b: number[]): number | null {
  const n = a.length;
  if (n < 2) return null;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den === 0 ? null : num / den;
}

const CROSS_ASSET_BENCHMARKS: { label: string; symbol: string }[] = [
  { label: 'ES', symbol: '@ES' },
  { label: 'NQ', symbol: '@NQ' },
  { label: 'GC', symbol: '@GC' },
  { label: 'SI', symbol: '@SI' },
  { label: 'CL', symbol: '@CL' },
  { label: 'NG', symbol: '@NG' },
  { label: 'US', symbol: '@US' },
  { label: 'DX', symbol: '@DX' },
];

async function computeCrossAsset(days: number): Promise<CrossAssetCorrelation> {
  const labels = CROSS_ASSET_BENCHMARKS.map((b) => b.label);
  const syms = CROSS_ASSET_BENCHMARKS.map((b) => b.symbol);

  const { dates, closes } = await fetchAlignedHistory(syms, days, true);

  const returnsBySymbol = new Map<string, number[]>();
  for (const sym of syms) {
    returnsBySymbol.set(sym, logReturns(closes.get(sym) ?? []));
  }

  const n = syms.length;
  const matrix: (number | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));

  for (let i = 0; i < n; i++) {
    matrix[i][i] = 1;
    const ri = returnsBySymbol.get(syms[i])!;
    for (let j = i + 1; j < n; j++) {
      const rj = returnsBySymbol.get(syms[j])!;
      const corr = pearsonCorr(ri, rj);
      const rounded = corr == null ? null : +corr.toFixed(3);
      matrix[i][j] = rounded;
      matrix[j][i] = rounded;
    }
  }

  return { assets: labels, symbols: syms, matrix, lookbackDays: dates.length };
}

export async function computeCorrelation(
  positions: UnifiedPosition[],
  days = 90,
): Promise<CorrelationResult> {
  // Exclude crypto — TradeStation has no usable history for crypto tickers and
  // returns sparse/garbage bars (e.g. USDC) that break date alignment.
  positions = positions.filter((p) => p.assetType !== 'crypto');
  const symbols = extractUnderlyings(positions);

  // Always compute cross-asset (even with few portfolio holdings)
  const crossAsset = await computeCrossAsset(days);

  if (symbols.length < 2) {
    return {
      symbols,
      matrix: symbols.map(() => symbols.map(() => 1)),
      crossAsset,
      lookbackDays: 0,
      asOf: new Date().toISOString(),
    };
  }

  const { dates, closes } = await fetchAlignedHistory(symbols, days);

  // Compute returns for each symbol
  const returnsBySymbol = new Map<string, number[]>();
  for (const sym of symbols) {
    const prices = closes.get(sym) ?? [];
    returnsBySymbol.set(sym, logReturns(prices));
  }

  // Pairwise correlation matrix
  const n = symbols.length;
  const matrix: (number | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));

  for (let i = 0; i < n; i++) {
    matrix[i][i] = 1;
    const ri = returnsBySymbol.get(symbols[i])!;
    for (let j = i + 1; j < n; j++) {
      const rj = returnsBySymbol.get(symbols[j])!;
      const corr = pearsonCorr(ri, rj);
      const rounded = corr == null ? null : +corr.toFixed(3);
      matrix[i][j] = rounded;
      matrix[j][i] = rounded;
    }
  }

  return {
    symbols,
    matrix,
    crossAsset,
    lookbackDays: dates.length,
    asOf: new Date().toISOString(),
  };
}
