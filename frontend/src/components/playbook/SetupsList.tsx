/**
 * The trader's own setups: named patterns, each grouping the entries that
 * show it. Phase 4 adds each setup's numbers beside it (closed trades whose
 * review names it, unlinked entries' typed P&L and R): trades, win rate,
 * expectancy in R, net, a sparkline of the cumulative R (or $) and the decay
 * badge. In name order, never ranked: context, not a test.
 */
import { useEffect, useMemo, useState } from 'react';
import type { PlaybookSetup } from './types';
import { SETUP_TIMEFRAME_LABEL } from './types';
import type { SetupStatsSummary } from './statsTypes';
import { getStats, listSetups } from './api';
import { retiredWorthListing } from './lists';
import { rCoverageText, signedR, signedWhole, sparkSeries, sparkTitle, sparkUnitText, winRateText } from './loopText';
import Sparkline from './Sparkline';
import DecayBadge from './DecayBadge';
import { BTN_N, BTN_P, CARD, ErrorLine, etStamp } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  onOpen: (id: number) => void;
  onNew: () => void;
  /** Given: a "Ranking →" button to Playbook → Analytics (Phase 5), where the setups are ranked. */
  onOpenAnalytics?: () => void;
}

function firstLine(md: string | null): string {
  if (!md) return '';
  const line = md.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '';
  return line.length > 140 ? `${line.slice(0, 140)}…` : line;
}

export default function SetupsList({ onOpen, onNew, onOpenAnalytics }: Props) {
  const [setups, setSetups] = useState<PlaybookSetup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [stats, setStats] = useState<SetupStatsSummary[] | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listSetups(true).then((s) => { if (!cancelled) setSetups(s); }).catch((e) => { if (!cancelled) setError((e as Error).message); });
    getStats().then((o) => { if (!cancelled) setStats(o.setups ?? []); }).catch((e) => { if (!cancelled) setStatsError((e as Error).message); });
    return () => { cancelled = true; };
  }, []);

  const statsOf = useMemo(() => new Map((stats ?? []).map((s) => [s.setup_id, s])), [stats]);

  const active = (setups ?? []).filter((s) => s.active === 1);
  const retired = retiredWorthListing(setups ?? []);
  const shown = showRetired ? [...active, ...retired] : active;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="text-sm font-mono text-gray-400">
          {setups ? `${active.length} setup${active.length === 1 ? '' : 's'}` : ''}
        </div>
        {retired.length > 0 && (
          <button type="button" onClick={() => setShowRetired((v) => !v)} className={BTN_N}>
            {showRetired ? 'Hide retired' : `Show retired (${retired.length})`}
          </button>
        )}
        {onOpenAnalytics && (
          <button
            type="button"
            onClick={onOpenAnalytics}
            className={BTN_N}
            title="Playbook → Analytics: the setups ranked by expectancy × trades per month, with the breakdowns · context, not a test"
          >
            Ranking →
          </button>
        )}
        <button type="button" onClick={onNew} className={`${BTN_P} ml-auto py-2`}>+ New setup</button>
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      {setups === null && !error && <div className="text-gray-500 text-sm font-mono">Loading…</div>}

      {setups !== null && active.length === 0 && (
        <div className={`${CARD} px-6 py-12 text-center space-y-3`}>
          <p className="text-lg text-gray-100">No setups yet. A setup is a name for a pattern you keep trading. Create one when you see it repeat.</p>
          <p className="text-sm text-gray-400">Tick a few entries under Entries to group them, or start one here.</p>
          <button type="button" onClick={onNew} className={`${BTN_P} mt-2`}>+ New setup</button>
        </div>
      )}

      {shown.length > 0 && (
        <>
          <div className="text-xs font-mono text-gray-500">
            Trades, win rate, expectancy and net: closed trades whose review names the setup, plus unlinked entries' typed numbers.
            In name order, not ranked{onOpenAnalytics ? ' · the ranking is under Analytics' : ''} · context, not a test.
            {statsError && <span className="text-gray-400"> Stats not loaded: {statsError}</span>}
          </div>
          <div className={`${CARD} overflow-x-auto`}>
            <table className="w-full text-left">
              <thead className="bg-gray-900/80 border-b border-gray-800">
                <tr className="text-xs font-mono uppercase tracking-[0.15em] text-gray-400 whitespace-nowrap">
                  <th className="px-4 py-2.5">Setup</th>
                  <th className="px-4 py-2.5">Timeframe</th>
                  <th className="px-3 py-2.5 text-right">Trades</th>
                  <th className="px-3 py-2.5 text-right">Win %</th>
                  <th className="px-3 py-2.5 text-right">Exp R</th>
                  <th className="px-3 py-2.5 text-right">Net</th>
                  <th className="px-3 py-2.5">Curve</th>
                  <th className="px-3 py-2.5">Decay</th>
                  <th className="px-3 py-2.5 text-right">Entries</th>
                  <th className="px-3 py-2.5 text-right">Images</th>
                  <th className="px-4 py-2.5 text-right">Updated</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => {
                  const st = statsOf.get(s.id) ?? null;
                  return (
                    <tr
                      key={s.id}
                      onClick={() => onOpen(s.id)}
                      className={`border-b border-gray-800/70 last:border-0 cursor-pointer hover:bg-gray-800/40 ${s.active ? '' : 'opacity-60'}`}
                    >
                      <td className="px-4 py-3">
                        <div className="text-base text-gray-50 font-semibold">
                          {/* The row takes clicks; this button is its keyboard way in. */}
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); onOpen(s.id); }}
                            className="text-left rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                          >
                            {s.name}
                          </button>
                          {!s.active && <span className="ml-2 text-xs font-mono uppercase tracking-wider text-gray-500">retired</span>}
                        </div>
                        {s.description && <div className="text-sm text-gray-400 mt-0.5">{firstLine(s.description)}</div>}
                      </td>
                      <td className="px-4 py-3 text-sm font-mono text-gray-300">{s.timeframe ? SETUP_TIMEFRAME_LABEL[s.timeframe] : '—'}</td>
                      <StatsCells s={st} tradeCount={s.trade_count} />
                      <td className="px-3 py-3 text-right font-mono text-gray-200">{s.entry_count}</td>
                      <td className="px-3 py-3 text-right font-mono text-gray-200">{s.image_count}</td>
                      <td className="px-4 py-3 text-right text-sm font-mono text-gray-400">{etStamp(s.updated_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

/** A setup's numbers; '—' where stats aren't loaded or it has no closed trade (its reviewed trades still show as the count). */
function StatsCells({ s, tradeCount }: { s: SetupStatsSummary | null; tradeCount: number }) {
  if (!s) {
    return (
      <>
        <td className="px-3 py-3 text-right font-mono text-gray-400" title="Trades whose review names it">{tradeCount}</td>
        <td className="px-3 py-3 text-right font-mono text-gray-600">—</td>
        <td className="px-3 py-3 text-right font-mono text-gray-600">—</td>
        <td className="px-3 py-3 text-right font-mono text-gray-600">—</td>
        <td className="px-3 py-3" />
        <td className="px-3 py-3" />
      </>
    );
  }
  const st = s.stats;
  const spark = sparkSeries(s);
  const coverage = rCoverageText(st);
  return (
    <>
      <td className="px-3 py-3 text-right font-mono text-gray-200 whitespace-nowrap">
        {st.n}
        {s.open > 0 && <span className="ml-1 text-xs text-gray-500" title="Open trades count once closed">+{s.open} open</span>}
      </td>
      <td className="px-3 py-3 text-right font-mono text-gray-200">{winRateText(st.win_rate)}</td>
      <td
        className={`px-3 py-3 text-right font-mono whitespace-nowrap ${st.expectancy_r != null ? pnlColor(st.expectancy_r) : 'text-gray-500'}`}
        title={`R on ${st.r_count} of ${st.n} trades (a trade has an R once it has a stop or a risk $)`}
      >
        {signedR(st.expectancy_r)}
        {coverage && <span className="ml-1 text-xs text-gray-500">{coverage}</span>}
      </td>
      <td className={`px-3 py-3 text-right font-mono whitespace-nowrap ${st.usd_count ? pnlColor(st.net) : 'text-gray-500'}`}>
        {st.usd_count ? signedWhole(st.net) : '—'}
      </td>
      <td className="px-3 py-3">
        <span className="inline-flex items-center gap-1.5">
          <Sparkline values={spark.values} unit={spark.unit} title={sparkTitle(s, spark.unit)} />
          <span className="text-xs font-mono text-gray-500 whitespace-nowrap">{sparkUnitText(s, spark.unit)}</span>
        </span>
      </td>
      <td className="px-3 py-3"><DecayBadge decay={s.decay} /></td>
    </>
  );
}
