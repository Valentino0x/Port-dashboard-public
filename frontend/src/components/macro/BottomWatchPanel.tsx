import { Component, Fragment, useState, type ReactNode } from 'react';
import type { BottomHStats, BottomRecord, BottomRow, BottomStatus, BottomWatchData } from '../../types';

/**
 * Bottom Watch (Macro tab → Crash Risk, under the index): the capitulation /
 * bottoming checklist in the owner's reference layout — #, horizon, signal,
 * status, at the close — one row per signal, FIRED rows highlighted, near and
 * armed in dimmer accents. Each row carries its record's verdict; clicking a
 * row opens the record: SPY's next 5 / 20 sessions after each episode (the
 * first firing after 10+ quiet sessions) against every session in the same
 * window. Rows with a quote for a session that hasn't settled show their
 * provisional live status. Context, never orders.
 */

interface Props {
  data: BottomWatchData | null;
  loading: boolean;
  error: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ymd: string, withYear = false) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}${withYear ? ` ${y}` : ''}`;
};
const month = (ymd: string) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]} ${ymd.slice(0, 4)}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const pct = (v: number | null, d = 1) => (v === null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`);
const share = (v: number | null) => (v === null || !Number.isFinite(v) ? '—' : `${Math.round(v * 100)}%`);

const STATUS_TEXT: Record<BottomStatus['kind'], string> = {
  fired: 'text-sky-300 font-semibold',
  near: 'text-amber-300/80',
  armed: 'text-violet-300/80',
  no: 'text-gray-500',
  na: 'text-gray-600',
};

function statusLabel(s: BottomStatus): string {
  if (s.kind === 'fired') return `FIRED ${s.date ? s.date.slice(5) : ''}`.trim();
  return s.kind === 'na' ? 'no data' : s.kind;
}

const VERDICT: Record<BottomRecord['verdict'], { label: string; cls: string }> = {
  none: { label: 'never fired', cls: 'text-gray-600 border-gray-800' },
  'too-few': { label: 'too few to judge', cls: 'text-gray-500 border-gray-800' },
  'no-better': { label: 'no better than any day', cls: 'text-gray-500 border-gray-800' },
  better: { label: 'better than any day', cls: 'text-emerald-300/80 border-emerald-900/60' },
  worse: { label: 'worse than any day', cls: 'text-red-300/80 border-red-900/60' },
};

function StatsCells({ s }: { s: BottomHStats }) {
  return (
    <>
      <td className="pr-3 text-right">{pct(s.median)}</td>
      <td className="pr-3 text-right">{share(s.up)}</td>
      <td className="pr-3 text-right">{pct(s.dip)}</td>
      <td className="pr-4 text-right text-gray-600">{s.n.toLocaleString('en-US')}</td>
    </>
  );
}

function RecordView({ row }: { row: BottomRow }) {
  const r = row.record;
  return (
    <div className="px-3 py-3 bg-gray-950/60 border-t border-gray-800/70 text-[11px] font-mono text-gray-400 space-y-2">
      {!r && <div>No record yet: the signal's inputs don't reach far enough.</div>}
      {r && (
        <>
          <div className="text-gray-300">
            Record {month(r.from)} – {month(r.to)}: {r.episodes} episode{r.episodes === 1 ? '' : 's'}
            {r.pending ? `, ${r.pending} still inside their 20 sessions` : ''}
            {r.independent !== undefined && r.independent < r.episodes - r.pending ? `, ${r.independent} with 20-session windows that don't overlap (the verdict counts those)` : ''}
            {' · '}<span className={VERDICT[r.verdict].cls.split(' ')[0]}>{r.text}</span>
          </div>
          <table className="text-[11px] font-mono">
            <thead className="text-gray-600">
              <tr>
                <th className="pr-4 text-left font-normal">SPY next</th>
                <th className="pr-3 text-right font-normal" colSpan={4}>after an episode: median · up · median low · n</th>
                <th className="pr-3 text-right font-normal" colSpan={4}>any day: median · up · median low · n</th>
              </tr>
            </thead>
            <tbody>
              {r.horizons.map((h) => (
                <tr key={h.h} className="text-gray-300">
                  <td className="pr-4">{h.h} sessions</td>
                  <StatsCells s={h.ep} />
                  <StatsCells s={h.base} />
                </tr>
              ))}
            </tbody>
          </table>
          {r.recent.length > 0 && (
            <div className="text-gray-500">
              Latest episodes: {r.recent.map((e) => `${day(e.date, true)} ${e.r.map((x) => pct(x)).join(' / ')}${e.dip !== null ? ` (low ${pct(e.dip)})` : ''}`).join(' · ')}
            </div>
          )}
          {r.note && <div className="text-gray-500">{r.note}</div>}
        </>
      )}
      {row.note && (!r || r.note !== row.note) && <div className="text-gray-500">{row.note}</div>}
      <div className="text-gray-600">Source: {row.source}.</div>
    </div>
  );
}

function Row({ row, open, onToggle }: { row: BottomRow; open: boolean; onToggle: () => void }) {
  const shown = row.live ?? { status: row.status, line: row.line };
  const fired = shown.status.kind === 'fired';
  const v = row.record ? VERDICT[row.record.verdict] : null;
  const settledTip = row.live ? `settled ${statusLabel(row.status)}: ${row.line}` : undefined;
  return (
    <Fragment>
      <tr
        onClick={onToggle}
        className={`cursor-pointer border-t border-gray-800/70 ${fired ? 'bg-sky-500/10 hover:bg-sky-500/15' : 'hover:bg-gray-800/30'}`}
        title="Click for the record"
      >
        <td className="px-2 py-1.5 text-right text-gray-500">{row.num}</td>
        <td className="px-2 py-1.5 text-gray-400 capitalize">{row.horizon}</td>
        <td className={`px-2 py-1.5 whitespace-nowrap ${fired ? 'text-gray-100' : 'text-gray-300'}`}>
          <span className="text-gray-600 mr-1">{open ? '▾' : '▸'}</span>{row.signal}
        </td>
        <td className={`px-2 py-1.5 whitespace-nowrap ${STATUS_TEXT[shown.status.kind]}`} title={settledTip}>
          {statusLabel(shown.status)}
          {row.live && <span className="ml-1.5 text-[9px] uppercase tracking-wider text-gray-500">prov.</span>}
        </td>
        <td className={`px-2 py-1.5 ${fired ? 'text-gray-100' : 'text-gray-300'}`}>
          <div className="flex items-start justify-between gap-3">
            <span>
              {shown.line}
              {!row.live && row.asOf && <span className="text-gray-500"> ({row.asOf.slice(5)})</span>}
            </span>
            {v && <span className={`shrink-0 px-1.5 py-px rounded border text-[9px] uppercase tracking-wider ${v.cls}`}>{v.label}</span>}
          </div>
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5} className="p-0"><RecordView row={row} /></td>
        </tr>
      )}
    </Fragment>
  );
}

class PanelBoundary extends Component<Props & { children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[bottom-watch] panel crashed:', error);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.data !== this.props.data) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mb-4 text-[11px] font-mono text-amber-300/80 border border-gray-800 rounded p-3">
        Bottom watch could not be shown: {this.state.error.message}. It retries on the next refresh.
      </div>
    );
  }
}

export default function BottomWatchPanel(props: Props) {
  return (
    <PanelBoundary {...props}>
      <Panel {...props} />
    </PanelBoundary>
  );
}

function Panel({ data, loading, error }: Props) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  if (!data) {
    return (
      <div className="mb-4 text-[11px] font-mono text-gray-500 border border-gray-800 rounded p-3">
        {error ? `Bottom watch unavailable: ${error}` : loading ? 'Loading the bottom watch…' : 'Bottom watch not loaded.'}
      </div>
    );
  }
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const h = data.header;
  const src = data.sources;
  return (
    <div className="mb-4 bg-gray-900/80 border border-gray-800 rounded-lg">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 pt-3 pb-2">
        <div className="text-xs font-mono uppercase tracking-[0.2em] text-gray-300">Bottom watch</div>
        <div className="text-[11px] font-mono text-gray-500">
          capitulation / bottoming checklist{data.asOf ? ` · close ${day(data.asOf, true)}` : ''}
          {data.live && (
            <span className="text-sky-300/80">
              {' '}· provisional rows from quotes at {time(data.live.at)}
              {data.live.note ? ` (${data.live.note})` : data.live.closed ? ' (official close)' : ''}
            </span>
          )}
        </div>
        <div className="ml-auto text-[11px] font-mono text-gray-400">
          Short: <span className={h.short.fired ? 'text-sky-300 font-semibold' : ''}>{h.short.fired} fired</span> · <span className={h.short.near ? 'text-amber-300/80' : ''}>{h.short.near} near</span>
          <span className="mx-3 text-gray-700">|</span>
          Long: <span className={h.long.fired ? 'text-sky-300 font-semibold' : ''}>{h.long.fired} fired</span> · <span className={h.long.armed ? 'text-violet-300/80' : ''}>{h.long.armed} armed or near</span>
        </div>
      </div>
      {error && (
        <div className="px-4 pb-2 text-[11px] font-mono text-amber-300/80">
          Refresh failed ({error}): showing the snapshot from {time(data.computedAt)} ET{data.live ? ', provisional rows included, which may be stale' : ''}.
        </div>
      )}
      {data.loading && (
        <div className="px-4 pb-2 text-[11px] font-mono text-gray-500">Downloading history: {data.loading.done} / {data.loading.total} symbols…</div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-[12px] font-mono">
          <thead>
            <tr className="text-left text-[10px] uppercase tracking-wider text-gray-500 border-t border-gray-800">
              <th className="px-2 py-1.5 text-right font-normal">#</th>
              <th className="px-2 py-1.5 font-normal">Horizon</th>
              <th className="px-2 py-1.5 font-normal">Signal</th>
              <th className="px-2 py-1.5 font-normal">Status</th>
              <th className="px-2 py-1.5 font-normal">At the close</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => <Row key={r.id} row={r} open={open.has(r.id)} onToggle={() => toggle(r.id)} />)}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-3 border-t border-gray-800 text-[10px] font-mono text-gray-500 space-y-1">
        <div>
          Status: FIRED = fired in the last 5 sessions (date shown); near = close to firing; armed = its precondition holds, waiting for the trigger.
          Records: SPY's next 5 / 20 sessions after each episode (the first firing after 10+ sessions without one), point-in-time, against every session in the same window; a verdict needs 10 episodes whose 20-session windows don't overlap, and a share up among them 2 standard errors off the baseline's.
          Like JACK's event study (Nov 4), most of these say little about direction. Context, never orders.
        </div>
        <div>
          AAII: {src.aaii.weeks} weeks logged{src.aaii.from ? ` since ${day(src.aaii.from, true)}` : ''} (scraped weekly; the page shows 22).
          {' '}HY OAS: FRED{src.oas.from ? ` from ${day(src.oas.from, true)}` : ''}{src.oas.latest ? `, latest ${day(src.oas.latest)}` : ''}.
          {' '}Tracked-universe breadth{src.breadth.latest ? ` through ${day(src.breadth.latest)}` : ''}{src.breadth.building ? ' (rebuilding)' : ''}.
          {' '}Thresholds: {data.config.file}.
        </div>
        {data.problems.length > 0 && (
          <div className="text-amber-300/80">{data.problems.join(' · ')}</div>
        )}
      </div>
    </div>
  );
}
