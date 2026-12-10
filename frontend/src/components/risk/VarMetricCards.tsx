import type { VarData } from '../../types';

export type VarHorizon = 1 | 5 | 10;

interface Props {
  data: VarData;
  horizon?: VarHorizon;
}

function formatDollar(value: number | null): string {
  if (value == null) return '—';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(1)}k`;
  return `$${value.toFixed(0)}`;
}

function formatPct(value: number | null): string {
  if (value == null) return '—';
  return `${value.toFixed(2)}%`;
}

/**
 * Estimate 1-day CVaR (Expected Shortfall at 95%) as a positive % of NAV:
 * prefers the empirical left-5% tail of `returnDistribution` when populated,
 * falling back to Normal Expected Shortfall (2.0627 * dailyVol).
 */
function computeCvar95Pct(data: VarData): { pct: number; method: 'Empirical' | 'Parametric' } {
  const var95 = data.historicalVaR.confidence95Pct;
  const dist = data.returnDistribution ?? [];
  const totalCount = dist.reduce((s, b) => s + b.count, 0);
  if (var95 != null && totalCount >= 20) {
    // Buckets are in % return (negative = loss). Take buckets at/below -var95.
    const cutoff = -Math.abs(var95);
    const tail = dist.filter((b) => b.bucket <= cutoff && b.count > 0);
    const tailCount = tail.reduce((s, b) => s + b.count, 0);
    if (tailCount > 0) {
      const avgLossPct = tail.reduce((s, b) => s + Math.abs(b.bucket) * b.count, 0) / tailCount;
      if (avgLossPct >= Math.abs(var95)) {
        return { pct: avgLossPct, method: 'Empirical' };
      }
    }
  }
  // Normal 95% Expected Shortfall: phi(1.64485) / 0.05 = 2.06271
  return { pct: data.parametricVaR.dailyVolatility * 2.06271, method: 'Parametric' };
}

function RiskCard({ label, dollarValue, pctValue, method, accent = 'text-red-400', title }: {
  label: string;
  dollarValue: number | null;
  pctValue: number | null;
  method?: string;
  accent?: string;
  title?: string;
}) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3" title={title}>
      <div className="flex items-baseline justify-between mb-1">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{label}</div>
        {method && <div className="text-[9px] font-mono text-gray-600">{method}</div>}
      </div>
      <div className={`text-xl font-mono font-bold ${accent}`}>
        {formatDollar(dollarValue)}
      </div>
      <div className={`text-[11px] font-mono opacity-75 ${accent}`}>
        {formatPct(pctValue)}
      </div>
    </div>
  );
}

export default function VarMetricCards({ data, horizon = 1 }: Props) {
  const scale = Math.sqrt(horizon);
  const scaleOpt = (v: number | null) => (v == null ? null : v * scale);
  const cvar1d = computeCvar95Pct(data);
  const cvarPct = cvar1d.pct * scale;
  const cvarDollar = (cvarPct / 100) * data.portfolioValue;
  const horizonVol = data.parametricVaR.dailyVolatility * scale;

  return (
    <div className="grid grid-cols-2 lg:grid-cols-6 gap-2">
      <RiskCard
        label={`${horizon}D VaR 95%`}
        dollarValue={scaleOpt(data.historicalVaR.confidence95)}
        pctValue={scaleOpt(data.historicalVaR.confidence95Pct)}
        method="Historical"
      />
      <RiskCard
        label={`${horizon}D VaR 99%`}
        dollarValue={scaleOpt(data.historicalVaR.confidence99)}
        pctValue={scaleOpt(data.historicalVaR.confidence99Pct)}
        method="Historical"
      />
      <RiskCard
        label={`${horizon}D CVaR 95%`}
        dollarValue={cvarDollar}
        pctValue={cvarPct}
        method={cvar1d.method}
        accent="text-rose-300"
        title="Expected Shortfall (CVaR 95%): average loss in the worst 5% of outcomes"
      />
      <RiskCard
        label={`${horizon}D VaR 95%`}
        dollarValue={data.parametricVaR.confidence95 * scale}
        pctValue={data.parametricVaR.confidence95Pct * scale}
        method="Parametric"
      />
      <RiskCard
        label={`${horizon}D VaR 99%`}
        dollarValue={data.parametricVaR.confidence99 * scale}
        pctValue={data.parametricVaR.confidence99Pct * scale}
        method="Parametric"
      />
      <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">
          {horizon === 1 ? 'Daily Vol' : `${horizon}D Vol`}
        </div>
        <div className="text-xl font-mono font-bold text-amber-400">
          {horizonVol.toFixed(2)}%
        </div>
        <div className="text-[11px] font-mono text-amber-400/70">
          Ann: {(data.parametricVaR.dailyVolatility * Math.sqrt(252)).toFixed(1)}%
        </div>
      </div>
    </div>
  );
}
