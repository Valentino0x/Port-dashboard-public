import { UnifiedPosition } from '../brokers/types';

export interface GroupedPositions {
  equities: UnifiedPosition[];
  options: UnifiedPosition[];
  futures: UnifiedPosition[];
  crypto: UnifiedPosition[];
}

/** Group positions by asset class across all accounts. */
export function groupByAssetClass(positions: UnifiedPosition[]): GroupedPositions {
  return {
    equities: positions.filter((p) => p.assetType === 'equity'),
    options: positions.filter((p) => p.assetType === 'option'),
    futures: positions.filter((p) => p.assetType === 'future'),
    crypto: positions.filter((p) => p.assetType === 'crypto'),
  };
}

/** Group positions by account tag. */
export function groupByAccount(
  positions: UnifiedPosition[]
): Map<string, UnifiedPosition[]> {
  const map = new Map<string, UnifiedPosition[]>();
  for (const pos of positions) {
    const existing = map.get(pos.accountTag) ?? [];
    existing.push(pos);
    map.set(pos.accountTag, existing);
  }
  return map;
}

/** Group positions by underlying symbol (for cross-account aggregation). */
export function groupByUnderlying(
  positions: UnifiedPosition[]
): Map<string, UnifiedPosition[]> {
  const map = new Map<string, UnifiedPosition[]>();
  for (const pos of positions) {
    const key = pos.underlyingSymbol ?? pos.symbol;
    const existing = map.get(key) ?? [];
    existing.push(pos);
    map.set(key, existing);
  }
  return map;
}
