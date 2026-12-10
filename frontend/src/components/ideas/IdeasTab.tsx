/**
 * Idea Engine tab: universe manager + latest scan results + memo viewer.
 * Nightly scan runs server-side at 8 PM ET; this page can also trigger one
 * manually and watch its progress.
 */
import { useMemo, useState } from 'react';
import { useIdeas, IdeaHit } from '../../hooks/useIdeas';
import UniverseManager from './UniverseManager';
import IdeaMemoView from './IdeaMemoView';
import DailyFivePanel from './DailyFivePanel';
import { EmpiricalBadge, empiricalTier, hitDirection, MarketRegimePill, scoreColor, SetupBadge } from './shared';
import { useLinkedSymbol } from '../../lib/groups';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const BTN = 'text-sm font-mono px-4 py-2 bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 rounded disabled:opacity-40 disabled:cursor-not-allowed';

type View = 'scan' | 'five';
type TierFilter = 'all' | 'core' | 'a-plus' | 'turnaround' | 'filtered';
const VIEW_KEY = 'ideas.view';
function savedView(): View {
  try { return localStorage.getItem(VIEW_KEY) === 'five' ? 'five' : 'scan'; } catch { return 'scan'; }
}

const PHASE_LABEL: Record<string, string> = {
  bars: 'fetching daily bars',
  scanning: 'running setups',
  memos: 'writing memos',
};

function fmtStat(v: string | number | boolean | null | undefined, suffix = ''): string {
  if (v == null || v === '') return '—';
  if (typeof v === 'number') return `${v}${suffix}`;
  const s = String(v);
  return suffix && !s.endsWith(suffix) ? `${s}${suffix}` : s;
}

export default function IdeasTab() {
  const ideas = useIdeas();
  const link = useLinkedSymbol();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busy, setBusy] = useState<{ id: number; kind: 'memo' | 'workup' } | null>(null);
  const [view, setViewState] = useState<View>(savedView);
  const [universeOpen, setUniverseOpen] = useState(false);
  const [tierFilter, setTierFilter] = useState<TierFilter>('all');
  const [tagsOnly, setTagsOnly] = useState(false);
  const [longsOnly, setLongsOnly] = useState(false);
  const [takenOnly, setTakenOnly] = useState(false);
  const [query, setQuery] = useState('');

  const setView = (v: View) => {
    setViewState(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* storage blocked */ }
  };

  const selected: IdeaHit | null = ideas.hits.find((h) => h.id === selectedId) ?? null;
  const running = ideas.progress?.running ?? false;
  const activeCount = ideas.universe.filter((u) => u.active === 1).length;
  const showUniverse = universeOpen || (ideas.universe.length > 0 && activeCount === 0);

  const marketRegime = useMemo(() => {
    for (const h of ideas.hits) {
      const r = h.stats['market regime'];
      if (typeof r === 'string' && r.trim()) return r;
    }
    return null;
  }, [ideas.hits]);

  const tierCounts = useMemo(() => {
    let aPlus = 0;
    let core = 0;
    let turnaround = 0;
    let filtered = 0;
    for (const h of ideas.hits) {
      const t = empiricalTier(h);
      if (t === 'a-plus') { aPlus++; core++; }
      else if (t === 'core') core++;
      else if (t === 'turnaround') turnaround++;
      else if (t === 'filtered') filtered++;
    }
    return { all: ideas.hits.length, core, aPlus, turnaround, filtered };
  }, [ideas.hits]);

  const filteredHits = useMemo(() => {
    const q = query.trim().toUpperCase();
    return ideas.hits.filter((h) => {
      if (q && !h.ticker.toUpperCase().includes(q)) return false;
      if (tagsOnly && !h.setup_key.includes('tag')) return false;
      if (longsOnly && hitDirection(h) !== 'long') return false;
      if (takenOnly && !h.taken) return false;
      if (tierFilter !== 'all') {
        const t = empiricalTier(h);
        if (tierFilter === 'core' && t !== 'a-plus' && t !== 'core') return false;
        if (tierFilter === 'a-plus' && t !== 'a-plus') return false;
        if (tierFilter === 'turnaround' && t !== 'turnaround') return false;
        if (tierFilter === 'filtered' && t !== 'filtered') return false;
      }
      return true;
    });
  }, [ideas.hits, query, tagsOnly, longsOnly, takenOnly, tierFilter]);

  const withBusy = async (id: number, kind: 'memo' | 'workup', fn: () => Promise<unknown>) => {
    setBusy({ id, kind });
    try {
      await fn();
    } catch (e) {
      ideas.setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const pillCls = (active: boolean) =>
    `px-2.5 py-1 rounded text-xs font-mono border transition-colors ${
      active
        ? 'bg-gray-700 text-gray-100 border-gray-500'
        : 'bg-gray-900/60 text-gray-400 border-gray-800 hover:text-gray-200 hover:border-gray-700'
    }`;

  return (
    <div className="p-4 max-w-[1400px] mx-auto space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">Idea Engine</h1>
            <MarketRegimePill regime={marketRegime} />
          </div>
          <div className="text-xs text-gray-500 font-mono mt-1">
            {ideas.latestScan
              ? `last scan ${ideas.latestScan.scan_date} · ${ideas.latestScan.hit_count} hits from ${ideas.latestScan.universe_count} symbols` +
                ` · cost $${(ideas.latestScan.cost_usd ?? 0).toFixed(2)}`
              : 'no scans yet'}
            {' · nightly at 8:00 PM ET'}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {view === 'scan' && (
            <button
              className={`text-xs font-mono px-3 py-2 rounded border transition-colors ${
                showUniverse
                  ? 'bg-gray-700 text-gray-100 border-gray-500'
                  : 'bg-gray-900 text-gray-300 border-gray-700 hover:bg-gray-800'
              }`}
              onClick={() => setUniverseOpen((o) => !o)}
              title="Toggle scan universe manager"
            >
              Universe ({activeCount}) {showUniverse ? '▴' : '▾'}
            </button>
          )}
          <div className="flex rounded border border-gray-700 overflow-hidden text-sm font-mono">
            {(['scan', 'five'] as const).map((v) => (
              <button
                key={v}
                className={`px-3 py-2 ${view === v ? 'bg-gray-700 text-gray-100' : 'text-gray-400 hover:bg-gray-800'}`}
                onClick={() => setView(v)}
              >
                {v === 'scan' ? 'Scan' : 'Daily Five'}
              </button>
            ))}
          </div>
          <button
            className={BTN}
            disabled={running || activeCount === 0}
            onClick={() => void ideas.runScan().catch((e) => ideas.setError((e as Error).message))}
            title={activeCount === 0 ? 'Add tickers to the universe first' : 'Run a scan now'}
          >
            {running ? 'Scanning…' : 'Run scan now'}
          </button>
        </div>
      </div>

      {/* Error banner */}
      {ideas.error && (
        <div className="flex items-center justify-between bg-red-500/10 border border-red-500/40 rounded px-3 py-2 text-sm text-red-300 font-mono">
          <span>{ideas.error}</span>
          <button className="text-red-400 hover:text-red-200 ml-4" onClick={() => ideas.setError(null)}>✕</button>
        </div>
      )}

      {/* Progress strip */}
      {running && ideas.progress && (
        <div className={`${CARD} p-3`}>
          <div className="flex items-center justify-between text-xs font-mono text-gray-400 mb-2">
            <span>{PHASE_LABEL[ideas.progress.phase] ?? ideas.progress.phase} — {ideas.progress.detail}</span>
            <span>{ideas.progress.done}/{ideas.progress.total || '…'}</span>
          </div>
          <div className="h-1.5 bg-gray-800 rounded overflow-hidden">
            <div
              className="h-full bg-blue-500/60 transition-all"
              style={{ width: ideas.progress.total > 0 ? `${(100 * ideas.progress.done) / ideas.progress.total}%` : '5%' }}
            />
          </div>
        </div>
      )}

      {view === 'five' && <DailyFivePanel />}

      {view === 'scan' && (<>
      {/* Collapsible Universe Drawer */}
      {showUniverse && (
        <UniverseManager
          universe={ideas.universe}
          importText={ideas.importText}
          uploadFile={ideas.uploadFile}
          removeTicker={ideas.removeTicker}
          toggleActive={ideas.toggleActive}
          onError={(m) => ideas.setError(m)}
        />
      )}

      {/* Full-width Results */}
      <div className={`${CARD} p-4`}>
        <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div className={LABEL}>
            Latest scan {ideas.latestScan ? `· ${ideas.latestScan.scan_date}` : ''}
            {ideas.hits.length > 0 && (
              <span className="text-gray-500 ml-2 normal-case tracking-normal">
                ({filteredHits.length} of {ideas.hits.length})
              </span>
            )}
          </div>

          {ideas.hits.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button className={pillCls(tierFilter === 'all')} onClick={() => setTierFilter('all')}>
                All ({tierCounts.all})
              </button>
              <button className={pillCls(tierFilter === 'core')} onClick={() => setTierFilter('core')}>
                A+ &amp; Core ({tierCounts.core})
              </button>
              <button className={pillCls(tierFilter === 'a-plus')} onClick={() => setTierFilter('a-plus')}>
                A+ Only ({tierCounts.aPlus})
              </button>
              <button className={pillCls(tierFilter === 'turnaround')} onClick={() => setTierFilter('turnaround')}>
                Turnaround ({tierCounts.turnaround})
              </button>
              {tierCounts.filtered > 0 && (
                <button className={pillCls(tierFilter === 'filtered')} onClick={() => setTierFilter('filtered')}>
                  Filtered ({tierCounts.filtered})
                </button>
              )}
              <span className="w-px h-4 bg-gray-800 mx-1" />
              <button className={pillCls(tagsOnly)} onClick={() => setTagsOnly((v) => !v)}>Tags</button>
              <button className={pillCls(longsOnly)} onClick={() => setLongsOnly((v) => !v)}>Longs</button>
              <button className={pillCls(takenOnly)} onClick={() => setTakenOnly((v) => !v)}>Taken</button>
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Ticker…"
                className="w-24 px-2 py-1 text-xs font-mono bg-gray-950 border border-gray-800 rounded text-gray-200 placeholder-gray-600 focus:outline-none focus:border-gray-600"
              />
            </div>
          )}
        </div>

        {ideas.hits.length === 0 ? (
          <div className="text-sm text-gray-500 font-mono py-8 text-center">
            {activeCount === 0
              ? 'Add tickers to the universe, then run a scan.'
              : 'No setups fired in the latest scan.'}
          </div>
        ) : filteredHits.length === 0 ? (
          <div className="text-sm text-gray-500 font-mono py-8 text-center">
            No hits match the active filters.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr className="text-left text-xs text-gray-500 uppercase">
                  <th className="py-1.5 pr-3">#</th>
                  <th className="py-1.5 pr-3">Ticker</th>
                  <th className="py-1.5 pr-3">Setup</th>
                  <th className="py-1.5 pr-3">Tier</th>
                  <th className="py-1.5 pr-3 text-right">Score</th>
                  <th className="py-1.5 pr-3">Dir</th>
                  <th className="py-1.5 pr-3 text-right">D</th>
                  <th className="py-1.5 pr-3 text-right">W</th>
                  <th className="py-1.5 pr-3 text-right">Mo</th>
                  <th className="py-1.5 pr-3 text-right" title="14-day ATR as % of price">ATR%</th>
                  <th className="py-1.5 pr-3 text-right" title="Streak thrust in multiples of ATR14">Thrust</th>
                  <th className="py-1.5 pr-3 text-right">Close</th>
                  <th className="py-1.5 pr-3 text-right">R:R</th>
                  <th className="py-1.5 pr-3 text-center">Memo</th>
                  <th className="py-1.5 pr-3 text-center" title="You marked this idea as taken">Took</th>
                  <th className="py-1.5 text-center">Pub</th>
                </tr>
              </thead>
              <tbody>
                {filteredHits.map((h, i) => {
                  const isFiltered = empiricalTier(h) === 'filtered';
                  return (
                    <tr
                      key={h.id}
                      onClick={() => { setSelectedId(h.id === selectedId ? null : h.id); link.publish(h.ticker, 'ideas'); }}
                      className={`border-t border-gray-800/70 cursor-pointer transition-colors ${
                        h.id === selectedId ? 'bg-gray-800/70' : 'hover:bg-gray-800/40'
                      } ${isFiltered ? 'opacity-60' : ''}`}
                    >
                      <td className="py-1.5 pr-3 text-gray-600">{i + 1}</td>
                      <td className="py-1.5 pr-3 text-gray-100 font-semibold">${h.ticker}</td>
                      <td className="py-1.5 pr-3"><SetupBadge setupKey={h.setup_key} /></td>
                      <td className="py-1.5 pr-3"><EmpiricalBadge hit={h} /></td>
                      <td className={`py-1.5 pr-3 text-right ${scoreColor(h.score)}`}>{h.score}</td>
                      <td className={`py-1.5 pr-3 uppercase ${hitDirection(h) === 'long' ? 'text-emerald-400' : 'text-red-400'}`}>
                        {hitDirection(h)}
                      </td>
                      <td className="py-1.5 pr-3 text-right text-gray-300">{String(h.stats['streak (days since last touch)'] ?? '—')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-400">{String(h.stats['weekly streak'] ?? '—')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-400">{String(h.stats['monthly streak'] ?? '—')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-300">{fmtStat(h.stats['ATR14 %'], '%')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-400">{fmtStat(h.stats['streak thrust (ATR)'], '×')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-300">{String(h.stats['close'] ?? '—')}</td>
                      <td className="py-1.5 pr-3 text-right text-gray-400">{h.levels?.riskReward != null ? `${h.levels.riskReward}R` : '—'}</td>
                      <td className="py-1.5 pr-3 text-center">{h.memo_md ? <span className="text-emerald-400">✓</span> : <span className="text-gray-700">—</span>}</td>
                      <td className="py-1.5 pr-3 text-center">{h.taken ? <span className="text-amber-300">✓</span> : <span className="text-gray-700">—</span>}</td>
                      <td className="py-1.5 text-center">{h.published ? <span className="text-blue-300">✓</span> : <span className="text-gray-700">—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Memo viewer */}
      {selected && (
        <IdeaMemoView
          hit={selected}
          busy={busy && busy.id === selected.id ? busy.kind : null}
          onGenerateMemo={() => void withBusy(selected.id, 'memo', () => ideas.generateMemo(selected.id))}
          onRunWorkup={() => void withBusy(selected.id, 'workup', () => ideas.runWorkup(selected.id))}
          onTogglePublished={() =>
            void ideas.togglePublished(selected.id, !selected.published).catch((e) => ideas.setError((e as Error).message))
          }
          onToggleTaken={() =>
            void ideas.toggleTaken(selected.id, !selected.taken).catch((e) => ideas.setError((e as Error).message))
          }
        />
      )}
      </>)}
    </div>
  );
}
