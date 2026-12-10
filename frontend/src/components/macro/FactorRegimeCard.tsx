import { useState, type ReactNode } from 'react';
import type { FactorMonitorData, FactorRegime, FactorRegimeIndicator, FactorRegimeQuality, RegimeView, RegimeViewChoice } from '../../types';

interface Props {
  data: FactorMonitorData;
  onSaved: () => void;
}

export const fmtSigma = (z: number) => `${z >= 0 ? '+' : '−'}${Math.abs(z).toFixed(2)}σ`;
const fmtProb = (p: number | null) => (p === null ? '—' : `${(p * 100).toFixed(0)}%`);

const QUALITY_COLOR: Record<FactorRegimeQuality, string> = {
  High: 'text-emerald-400 border-emerald-700/60',
  Med: 'text-amber-400 border-amber-700/60',
  Low: 'text-red-400 border-red-700/60',
};

function Stat({ label, value, title }: { label: string; value: ReactNode; title?: string }) {
  return (
    <div className="bg-gray-950/60 border border-gray-800 rounded px-3 py-2 min-w-[92px]" title={title}>
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{label}</div>
      <div className="text-sm font-mono font-bold text-gray-200 mt-0.5">{value}</div>
    </div>
  );
}

/** Arrow = which way the factor moved; color = whether that confirms the regime. */
function IndicatorRow({ ind }: { ind: FactorRegimeIndicator }) {
  const tone = ind.aligned === null ? 'text-gray-600' : ind.aligned > 0 ? 'text-emerald-400' : 'text-red-400';
  const arrow = ind.z20 === null ? '–' : ind.z20 > 0 ? '▲' : ind.z20 < 0 ? '▼' : '■';
  const verdict = ind.aligned === null ? 'no data' : ind.aligned > 0 ? 'confirms' : ind.aligned < 0 ? 'diverges' : 'flat';
  return (
    <li
      className="flex items-center gap-3 px-2 py-1.5 border-b border-gray-800/50 last:border-b-0"
      title={`Regime wants ${ind.factor} ${ind.direction > 0 ? 'up' : 'down'} · ${verdict}${ind.aligned !== null ? ` (aligned ${fmtSigma(ind.aligned)})` : ''}`}
    >
      <span className={`w-4 text-center text-xs ${tone}`}>{arrow}</span>
      <span className="flex-1 text-[12px] text-gray-200 truncate">{ind.label}</span>
      <span className="text-[11px] font-mono text-gray-500 truncate hidden sm:inline">{ind.factor}</span>
      <span className={`w-16 text-right text-[12px] font-mono text-gray-200 ${ind.aligned !== null && ind.aligned > 1 ? 'font-bold' : ''}`}>
        {ind.z20 === null ? '—' : fmtSigma(ind.z20)}
      </span>
    </li>
  );
}

function ViewControl({ date, regime, view, onSaved }: { date: string; regime: string; view: RegimeView | null; onSaved: () => void }) {
  const [saving, setSaving] = useState<RegimeViewChoice | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(myView: RegimeViewChoice) {
    setSaving(myView);
    setError(null);
    try {
      const res = await fetch('/api/factors/view', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, regime, myView }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // A 409 means the session rolled; reload so the next click targets the new reading.
      onSaved();
    } finally {
      setSaving(null);
    }
  }

  const button = (choice: RegimeViewChoice, label: string, active: string) => (
    <button
      onClick={() => save(choice)}
      disabled={saving !== null}
      aria-pressed={view?.myView === choice}
      className={`px-3 py-1.5 text-[11px] font-mono uppercase tracking-wider transition-colors disabled:opacity-50 ${
        view?.myView === choice ? active : 'text-gray-500 hover:text-gray-300'
      }`}
    >
      {saving === choice ? '…' : label}
    </button>
  );

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
        {button('agree', 'Agree', 'bg-emerald-900/50 text-emerald-300')}
        {button('disagree', 'Disagree', 'bg-red-900/50 text-red-300')}
      </div>
      {error ? (
        <span className="text-[10px] font-mono text-red-400 max-w-[240px] text-right">{error}</span>
      ) : view ? (
        <span className="text-[10px] font-mono text-gray-500">
          You {view.myView === 'agree' ? 'agreed' : 'disagreed'} at {fmtProb(view.probability)}
        </span>
      ) : null}
    </div>
  );
}

function RegimeOdds({ regimes, headline }: { regimes: FactorRegime[]; headline: string }) {
  const ranked = [...regimes].sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1));
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">All Regimes</div>
      <ul className="space-y-2">
        {ranked.map((r) => (
          <li
            key={r.name}
            title={r.strength === null ? 'No factor data' : `Strength ${fmtSigma(r.strength)} · ${r.confirming}/${r.available} confirming · ${r.quality ?? '—'} quality`}
          >
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className={r.name === headline ? 'text-gray-100' : 'text-gray-400'}>
                {r.name === headline && <span className="text-amber-400 mr-1">▸</span>}
                {r.name}
              </span>
              <span className="text-gray-300">{fmtProb(r.probability)}</span>
            </div>
            <div className="h-1.5 bg-gray-800 rounded-sm mt-1 overflow-hidden">
              <div
                className={`h-full rounded-sm ${r.name === headline ? 'bg-amber-400/70' : 'bg-blue-500/40'}`}
                style={{ width: `${(r.probability ?? 0) * 100}%` }}
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function FactorRegimeCard({ data, onSaved }: Props) {
  const head = data.regimes.find((r) => r.name === data.headline) ?? null;
  if (!head || !data.asOf) {
    return (
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 text-[12px] font-mono text-gray-500">
        No regime scored yet — each basket needs about 13 months of daily bars for its z20. See the factor table below.
      </div>
    );
  }

  const view = data.views.find((v) => v.regime === head.name) ?? null;
  const core = head.indicators.filter((i) => i.core);
  const noData = head.indicators.length - head.available;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
      <div className="lg:col-span-2 bg-gray-900/80 border border-gray-800 rounded p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
              Factor Regime · {data.asOf}
            </div>
            <h2 className="text-xl font-semibold text-gray-100 mt-1">{head.name}</h2>
            {head.tagline && <p className="text-[13px] text-gray-400 mt-0.5">{head.tagline}</p>}
          </div>
          <ViewControl date={data.asOf} regime={head.name} view={view} onSaved={onSaved} />
        </div>

        <div className="flex flex-wrap gap-2 mt-4">
          <Stat label="Probability" value={fmtProb(head.probability)} title="Softmax of strength across regimes" />
          <Stat label="Strength" value={head.strength === null ? '—' : fmtSigma(head.strength)} title="Mean of direction × z20 over indicators" />
          <Stat
            label="Confirming"
            value={`${head.confirming}/${head.available}`}
            title={noData ? `${noData} indicator(s) have no z20 yet` : 'Indicators moving the way the regime expects'}
          />
          <Stat label="Diverging" value={head.diverging} />
          <Stat label="Strong" value={head.strong} title="Confirming by more than 1σ" />
          <Stat
            label="Quality"
            value={head.quality ? (
              <span className={`inline-block border rounded px-1.5 ${QUALITY_COLOR[head.quality]}`}>{head.quality}</span>
            ) : '—'}
            title="Confirming share: High > 80%, Med > 60%"
          />
        </div>

        <div className="mt-4">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">Core Indicators</div>
          {core.length === 0 ? (
            <div className="text-[12px] font-mono text-gray-600 px-2 py-1.5">No core indicators flagged in regimes.json.</div>
          ) : (
            <ul>
              {core.map((ind) => (
                <IndicatorRow key={`${ind.factor}:${ind.direction}`} ind={ind} />
              ))}
            </ul>
          )}
        </div>
      </div>

      <RegimeOdds regimes={data.regimes} headline={head.name} />
    </div>
  );
}
