import { useMemo, useState } from 'react';
import type { CorrelationData } from '../../types';
import { usePortfolio } from '../../hooks/usePortfolio';
import { useLinkedSymbol } from '../../lib/groups';
import { formatCompact } from '../../utils/format';
import CorrelationHeatmap from './CorrelationHeatmap';
import CrossAssetTable from './CrossAssetTable';

interface Props {
  data: CorrelationData | null;
  loading: boolean;
  error: string | null;
}

interface CorrCluster {
  symbols: string[];
  avgCorr: number;
  maxCorr: number;
  exposure: number;
  pctNav: number | null;
}

const THRESHOLDS = [0.65, 0.75, 0.85] as const;

function findClusters(
  symbols: string[],
  matrix: (number | null)[][],
  threshold: number,
  exposureBySym: Map<string, number>,
  nav: number,
): CorrCluster[] {
  const n = symbols.length;
  const visited = new Array<boolean>(n).fill(false);
  const clusters: CorrCluster[] = [];

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const comp: number[] = [];
    const queue: number[] = [i];
    visited[i] = true;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (let j = 0; j < n; j++) {
        if (visited[j] || j === cur) continue;
        const c = matrix[cur]?.[j];
        if (c != null && c >= threshold) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    if (comp.length < 2) continue;

    let sum = 0;
    let pairs = 0;
    let maxCorr = -1;
    for (let a = 0; a < comp.length; a++) {
      for (let b = a + 1; b < comp.length; b++) {
        const c = matrix[comp[a]]?.[comp[b]];
        if (c != null) {
          sum += c;
          pairs++;
          if (c > maxCorr) maxCorr = c;
        }
      }
    }
    const syms = comp.map((idx) => symbols[idx]);
    const exposure = syms.reduce((acc, s) => acc + (exposureBySym.get(s.toUpperCase()) ?? 0), 0);
    clusters.push({
      symbols: syms,
      avgCorr: pairs > 0 ? sum / pairs : threshold,
      maxCorr: maxCorr >= 0 ? maxCorr : threshold,
      exposure,
      pctNav: nav > 0 ? (exposure / nav) * 100 : null,
    });
  }

  return clusters.sort((a, b) => b.exposure - a.exposure || b.symbols.length - a.symbols.length);
}

export default function CorrelationPanel({ data, loading, error }: Props) {
  const { snapshot } = usePortfolio();
  const link = useLinkedSymbol();
  const [threshold, setThreshold] = useState<number>(0.75);

  const exposureBySym = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of snapshot?.positions ?? []) {
      const key = (p.assetType === 'option' ? (p.underlyingSymbol || p.symbol) : p.symbol).trim().toUpperCase();
      if (!key) continue;
      map.set(key, (map.get(key) ?? 0) + Math.abs(p.marketValue ?? 0));
    }
    return map;
  }, [snapshot?.positions]);

  const clusters = useMemo(() => {
    if (!data || data.symbols.length < 2) return [];
    return findClusters(data.symbols, data.matrix, threshold, exposureBySym, snapshot?.allocation.total.value ?? 0);
  }, [data, threshold, exposureBySym, snapshot?.allocation.total.value]);

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">
        Computing correlation matrix...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">
        {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">
        No data available
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Cross-asset table always shown */}
      <CrossAssetTable data={data.crossAsset} />

      {/* Portfolio heatmap + correlation clusters need 2+ holdings */}
      {data.symbols.length >= 2 ? (
        <>
          {/* Hidden concentration clusters */}
          <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-400">
                  Correlation clusters · hidden concentration ({clusters.length})
                </div>
                <div className="text-[11px] font-mono text-gray-500 mt-0.5">
                  Groups of held names moving together above the threshold — shows effective single-bet exposure.
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-mono uppercase text-gray-500">Threshold</span>
                <div className="flex rounded border border-gray-800 bg-gray-950 overflow-hidden">
                  {THRESHOLDS.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setThreshold(t)}
                      className={`px-2 py-1 text-[11px] font-mono transition-colors ${
                        threshold === t ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
                      }`}
                    >
                      &gt;{t.toFixed(2)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {clusters.length === 0 ? (
              <div className="text-xs font-mono text-gray-500 py-2">
                No held pairs exceed {threshold.toFixed(2)} correlation over the last {data.lookbackDays} trading days.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {clusters.map((c, idx) => {
                  const highConc = (c.pctNav ?? 0) >= 20;
                  return (
                    <div
                      key={idx}
                      className={`rounded border p-3 space-y-2 ${
                        highConc
                          ? 'border-amber-500/40 bg-amber-950/15'
                          : 'border-gray-800 bg-gray-950/40'
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2 flex-wrap font-mono">
                        <span className={`text-xs font-semibold ${highConc ? 'text-amber-300' : 'text-gray-200'}`}>
                          {c.symbols.length} names &gt; {threshold.toFixed(2)} corr
                          {c.exposure > 0 && (
                            <>
                              {' = '}
                              <span className="text-gray-100">{formatCompact(c.exposure)}</span>
                              {c.pctNav != null && (
                                <span className={highConc ? 'text-amber-300' : 'text-gray-400'}>
                                  {' '}({c.pctNav.toFixed(1)}% NAV)
                                </span>
                              )}
                            </>
                          )}
                        </span>
                        <span className="text-[10px] text-gray-500">
                          avg {c.avgCorr.toFixed(2)} · max {c.maxCorr.toFixed(2)}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {c.symbols.map((sym) => {
                          const exp = exposureBySym.get(sym.toUpperCase());
                          return (
                            <button
                              key={sym}
                              type="button"
                              onClick={() => link.publish(sym, 'correlation')}
                              className={`px-2 py-0.5 rounded border text-xs font-mono transition-colors ${
                                link.symbol === sym
                                  ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                                  : 'border-gray-700 bg-gray-900 text-gray-200 hover:border-gray-500'
                              }`}
                              title={exp ? `${sym}: ${formatCompact(exp)} exposure · click to link` : `Click to link ${sym}`}
                            >
                              {sym}
                              {exp != null && exp > 0 && (
                                <span className="text-[10px] text-gray-500 ml-1">{formatCompact(exp)}</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center gap-4 text-[11px] font-mono text-gray-500">
            <span>{data.symbols.length} underlyings</span>
            <span>{data.lookbackDays} trading days</span>
            <span>as of {new Date(data.asOf).toLocaleTimeString()}</span>
          </div>
          <CorrelationHeatmap symbols={data.symbols} matrix={data.matrix} />
        </>
      ) : (
        <div className="text-center text-gray-600 font-mono text-sm py-4">
          Need 2+ portfolio holdings for position correlation heatmap
        </div>
      )}
    </div>
  );
}
