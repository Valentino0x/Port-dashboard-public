import { useEffect, useState } from 'react';
import type { EdgeFilter, EdgeCell, EdgeBucket, SetupStats } from '../types';
import { fetchEdge } from '../hooks/useActionable';
import type { EdgeExits, EdgeReportWithExits, ExitDollars, ExitReading } from '../lib/ledger-types';
import { formatSignedCurrency, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';
import TripContextChips from './TripContextChips';

/**
 * Edge finder: this year's real-money round trips sliced by their automatic
 * context — when you entered, what you'd just done, the chart and market at
 * the prior close, and the signals on the name. Click any bucket (or a leak
 * or edge) to drill into it; filters stack. Nothing here needs journaling.
 * The Exit group and the Exits section are the exit review
 * (src/db/exit-review.ts): outcomes, never ranked.
 */
const GROUPS = ['Trade', 'Behavior', 'Chart', 'Market', 'Signals', 'Exit'] as const;
const EXIT_DIMS = new Set(['mfe', 'kept', 'afterExit']);

const pf = (s: SetupStats) => (s.profitFactor != null ? s.profitFactor.toFixed(2) : s.n && s.pnl > 0 ? '∞' : '—');
const win = (s: SetupStats) => (s.n ? `${s.winRate.toFixed(0)}%` : '—');

function CellRow({ c, onPick }: { c: EdgeCell; onPick: () => void }) {
  return (
    <button type="button" onClick={onPick} className="w-full text-left px-2 py-1 rounded hover:bg-gray-800/70 flex items-baseline gap-2 text-xs font-mono" title="Drill into this slice">
      <span className="text-gray-500 shrink-0 w-52 truncate" title={c.dimLabel}>{c.dimLabel}</span>
      <span className="text-gray-200 flex-1 truncate" title={c.value}>{c.value}</span>
      <span className="text-gray-500 w-10 text-right">{c.n}</span>
      <span className="text-gray-500 w-10 text-right">{win(c)}</span>
      <span className={`w-24 text-right font-semibold ${pnlColor(c.pnl)}`}>{formatSignedCurrency(c.pnl)}</span>
      <span className={`w-20 text-right ${pnlColor(c.avgPnl)}`}>{formatSignedCurrency(c.avgPnl)}</span>
    </button>
  );
}

function BucketTable({ buckets, minN, onPick }: { buckets: EdgeBucket[]; minN: number; onPick: (value: string) => void }) {
  const maxAbs = Math.max(1, ...buckets.map((b) => Math.abs(b.pnl)));
  return (
    <table className="w-full text-xs font-mono">
      <thead className="text-gray-500 uppercase">
        <tr className="border-b border-gray-800">
          <th className="text-left px-2 py-1 font-normal">Bucket</th>
          <th className="text-right px-2 py-1 font-normal">n</th>
          <th className="text-right px-2 py-1 font-normal">Win</th>
          <th className="text-right px-2 py-1 font-normal">P&L</th>
          <th className="px-2 py-1 font-normal w-48"></th>
          <th className="text-right px-2 py-1 font-normal">Avg</th>
          <th className="text-right px-2 py-1 font-normal">Avg win</th>
          <th className="text-right px-2 py-1 font-normal">Avg loss</th>
          <th className="text-right px-2 py-1 font-normal">PF</th>
          <th className="text-right px-2 py-1 font-normal">Days</th>
        </tr>
      </thead>
      <tbody>
        {buckets.map((b) => {
          const dim = b.na || b.n < minN;
          return (
            <tr key={b.value} onClick={() => onPick(b.value)} className={`border-b border-gray-800/60 cursor-pointer hover:bg-gray-800/40 ${dim ? 'text-gray-600' : 'text-gray-300'}`} title={b.n < minN ? `Fewer than ${minN} trips — treat as anecdote` : 'Drill into this bucket'}>
              <td className="px-2 py-1">{b.value}</td>
              <td className="px-2 py-1 text-right">{b.n}</td>
              <td className="px-2 py-1 text-right">{win(b)}</td>
              <td className={`px-2 py-1 text-right font-semibold ${dim ? '' : pnlColor(b.pnl)}`}>{formatSignedCurrency(b.pnl)}</td>
              <td className="px-2 py-1">
                <div className="h-2 bg-gray-800/60 rounded overflow-hidden">
                  <div className={`h-full ${b.pnl >= 0 ? 'bg-emerald-500/70' : 'bg-red-500/70'} ${dim ? 'opacity-40' : ''}`} style={{ width: `${(Math.abs(b.pnl) / maxAbs) * 100}%` }} />
                </div>
              </td>
              <td className={`px-2 py-1 text-right ${dim ? '' : pnlColor(b.avgPnl)}`}>{formatSignedCurrency(b.avgPnl)}</td>
              <td className="px-2 py-1 text-right text-gray-500">{b.avgWin ? formatSignedCurrency(b.avgWin) : '—'}</td>
              <td className="px-2 py-1 text-right text-gray-500">{b.avgLoss ? formatSignedCurrency(b.avgLoss) : '—'}</td>
              <td className="px-2 py-1 text-right">{pf(b)}</td>
              <td className="px-2 py-1 text-right text-gray-500">{b.avgDaysHeld.toFixed(1)}</td>
            </tr>
          );
        })}
        {buckets.length === 0 && <tr><td colSpan={10} className="px-2 py-4 text-center text-gray-600">No trips in this slice.</td></tr>}
      </tbody>
    </table>
  );
}

const kUsd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n) >= 1e6 ? `${(Math.abs(n) / 1e6).toFixed(2)}M` : `${(Math.abs(n) / 1000).toFixed(1)}k`}`;
const md = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;

function ExitRow({ x, mode }: { x: ExitReading; mode: 'giveback' | 'ran' }) {
  const title = `${x.accountTag} ${x.symbol} ${x.entrySession} → ${x.exitSession}, ${x.sessionsHeld ?? '?'} sessions. `
    + `Best ${x.mfePct?.toFixed(1)}% your way${x.assetType === 'option' ? ' (the underlying)' : ''}, worst ${x.maePct?.toFixed(1)}%. `
    + `${x.mfeDollars != null ? `MFE ${x.dollarsApprox ? '≈' : ''}${formatSignedCurrency(x.mfeDollars)}, ` : ''}realized ${formatSignedCurrency(x.realized)}. `
    + `20 sessions after the exit: ${x.after20.move != null ? `${x.after20.move.toFixed(1)}% your way` : 'not yet'}`
    + `${x.after20.peers?.pctile != null ? `, ${x.after20.peers.pctile.toFixed(0)}th percentile of ${x.after20.peers.n} same-volatility names` : ''}.`
    + `${x.split ? ` Bars snapped for a split (×${x.split.ratio.toFixed(3)}).` : ''}`;
  return (
    <div className="flex items-baseline gap-2 text-xs font-mono px-1 py-0.5" title={title}>
      <span className="text-gray-200 w-40 truncate">{x.symbol}</span>
      <span className="w-12 text-gray-500">{x.accountTag}</span>
      <span className="w-24 text-gray-500">{md(x.entrySession)}→{md(x.exitSession)}</span>
      {mode === 'giveback' ? (
        <>
          <span className="w-28 text-right text-gray-400">best {x.mfePct?.toFixed(1)}%{x.mfeDollars != null && <> ({x.dollarsApprox ? '≈' : ''}{kUsd(x.mfeDollars)})</>}</span>
          <span className={`w-20 text-right ${pnlColor(x.realized)}`}>{kUsd(x.realized)}</span>
          <span className="w-20 text-right text-amber-300">−{x.dollarsApprox ? '≈' : ''}{kUsd(x.giveback ?? 0)}</span>
        </>
      ) : (
        <>
          <span className="w-28 text-right text-emerald-300/90">+{x.after20.move?.toFixed(1)}% after</span>
          <span className="w-20 text-right text-gray-400">{x.after20.peers?.pctile?.toFixed(0)}th pct</span>
          <span className={`w-20 text-right ${pnlColor(x.realized)}`}>{kUsd(x.realized)}</span>
        </>
      )}
    </div>
  );
}

/**
 * One set of dollar readings: best open profit, what was kept, the profit given
 * back on trips that were up, and apart from it the losses of trips that went
 * red after being up or were never up.
 */
function DollarLine({ label, hint, d, approx }: { label: string; hint: string; d: ExitDollars; approx: boolean }) {
  if (!d.trips) return null;
  const a = approx ? '≈' : '';
  return (
    <div title={`${hint}. Given back = best open profit − max(realized, 0) on trips that were up. Best − realized = ${a}${kUsd(d.mfeLessRealized)}, which also counts the losses.`}>
      <span className="text-gray-500">{label} ({d.trips}):</span> best open profit {a}{kUsd(d.mfeDollars)} · realized <span className={pnlColor(d.realized)}>{kUsd(d.realized)}</span>
      {' '}· profit given back <span className="text-amber-300">{a}{kUsd(d.giveback)}</span>
      {d.upThenRed > 0 && <> · {d.upThenRed} up then closed red <span className={pnlColor(d.upThenRedPnl)}>{kUsd(d.upThenRedPnl)}</span></>}
      {d.neverUp > 0 && <> · {d.neverUp} never up <span className={pnlColor(d.neverUpPnl)}>{kUsd(d.neverUpPnl)}</span></>}
    </div>
  );
}

/** The exit review over the slice: best open profit vs what was kept, and what names did after you left. */
function ExitsSection({ exits }: { exits: EdgeExits }) {
  const s = exits.summary;
  if (!s.carried) return null;
  const share = s.after20.ranShare;
  return (
    <div className="bg-gray-900/50 rounded-lg p-3 mb-4">
      <div className="flex items-baseline justify-between gap-3 flex-wrap mb-1">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Exits · carried trips in this slice</div>
        <div className="text-[10px] font-mono text-gray-600">outcomes, not rules: no exit rule was tested out of sample</div>
      </div>
      <div className="text-xs font-mono text-gray-300 space-y-0.5 mb-2">
        <div className="text-gray-500">{s.reviewed} of {s.carried} carried trips reviewed, {s.withDollars} with dollars.</div>
        <DollarLine label="Exact" hint="fills and daily bars: stocks, futures, options with no session between their fills" d={s.exact} approx={false} />
        <DollarLine label="≈ Options" hint="repriced between sessions with Black-76 at the IV of each lot's entry fill: an estimate, kept apart" d={s.approx} approx />
        <div>
          Sold, then ran: <span className={share != null && share > 0.1 ? 'text-amber-300' : 'text-gray-200'}>{s.after20.ran} of {s.after20.ranked}</span>
          {share != null && <> ({(share * 100).toFixed(1)}%; chance is under 10%)</>} went on to the top decile of same-volatility names over 20 sessions; {s.after20.fell} fell to the bottom decile.
          {s.after20.pending > 0 && <span className="text-gray-600"> {s.after20.pending} exits under 20 sessions ago.</span>}
        </div>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
        <div>
          <div className="text-[10px] font-mono uppercase tracking-wider text-gray-600 mb-0.5">Most open profit given back · best · realized · given back</div>
          {exits.worstGivebacks.map((x) => <ExitRow key={x.key} x={x} mode="giveback" />)}
          {exits.worstGivebacks.length === 0 && <div className="text-xs text-gray-600 px-1">None.</div>}
        </div>
        <div>
          <div className="text-[10px] font-mono uppercase tracking-wider text-gray-600 mb-0.5">Sold, then ran · 20 sessions after · vs peers · realized</div>
          {exits.soldThenRan.map((x) => <ExitRow key={x.key} x={x} mode="ran" />)}
          {exits.soldThenRan.length === 0 && <div className="text-xs text-gray-600 px-1">None in this slice.</div>}
        </div>
      </div>
      <div className="text-[11px] text-gray-600 mt-2">
        MFE/MAE from the sessions strictly between entry and exit plus the fills, lot by lot over each lot's own holding window; a trip's % is its lots' dollars over
        what was entered (options: the underlying's %, weighted by premium, and ≈$ from a Black-76 IV inverted from the entry fill when it had more than 7 days left).
        Given back counts only open profit surrendered; losses after being up, and trips never up, are shown apart.
        {s.noBars > 0 && <> {s.noBars} carried trips have no daily bars.</>}
        {s.mismatch > 0 && <> {s.mismatch} left out: fills and bars disagree beyond any split ratio.</>}
        {s.splitFlagged > 0 && <> {s.splitFlagged} measured on split-snapped bars.</>}
      </div>
    </div>
  );
}

export default function EdgePanel() {
  const [dim, setDim] = useState('session');
  const [filters, setFilters] = useState<EdgeFilter[]>([]);
  const [minN, setMinN] = useState(15);
  const [data, setData] = useState<EdgeReportWithExits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    fetchEdge({ dim, filters, minN })
      .then((r) => { if (live) { setData(r as unknown as EdgeReportWithExits); setError(null); } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [dim, filters, minN]);

  const dimLabel = (key: string) => data?.dims.find((d) => d.key === key)?.label ?? key;

  /** Add a filter; if it pins the dimension on screen, move the table to the next unfiltered one. */
  const drill = (fDim: string, value: string) => {
    const next = [...filters.filter((f) => f.dim !== fDim), { dim: fDim, value }];
    setFilters(next);
    if (fDim === dim && data) {
      const taken = new Set(next.map((f) => f.dim));
      const alt = ['session', 'reentry', 'pattern', 'hold', 'entryOfDay'].find((k) => !taken.has(k))
        ?? data.dims.find((d) => !taken.has(d.key))?.key;
      if (alt) setDim(alt);
    }
  };

  const chipCls = (active: boolean) => `px-2 py-0.5 rounded text-[11px] font-mono ${active ? 'bg-gray-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-gray-200'}`;

  if (error && !data) return <div className="text-red-300 text-sm px-2 py-4">Edge finder failed: {error}</div>;
  if (!data) return <div className="text-gray-500 text-sm px-2 py-4">Building trip context…</div>;

  const s = data.slice;
  const t = data.total;
  return (
    <div className={loading ? 'opacity-70 transition-opacity' : ''}>
      <div className="flex items-baseline gap-4 flex-wrap mb-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Edge finder · real money · {data.year}</div>
        <div className="text-xs font-mono text-gray-400">
          {filters.length > 0 && <span className="text-gray-500">slice </span>}
          {formatNumber(s.n)} trips · <span className={pnlColor(s.pnl)}>{formatSignedCurrency(s.pnl)}</span> · {win(s)} win · PF {pf(s)} · avg <span className={pnlColor(s.avgPnl)}>{formatSignedCurrency(s.avgPnl)}</span>
          {filters.length > 0 && <span className="text-gray-600"> (of {formatNumber(t.n)} · {formatSignedCurrency(t.pnl)})</span>}
        </div>
        <label className="ml-auto text-[11px] text-gray-500 flex items-center gap-1" title="Leaks and edges need at least this many trips; smaller buckets are greyed">
          min trips
          <select value={minN} onChange={(e) => setMinN(Number(e.target.value))} className="bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs text-gray-200">
            {[5, 10, 15, 25, 50].map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
      </div>

      <div className="flex items-center gap-1.5 flex-wrap mb-3 min-h-6">
        {filters.length === 0 && <span className="text-[11px] text-gray-600">All trips. Click any bucket, leak or edge to drill in.</span>}
        {filters.map((f) => (
          <span key={f.dim} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-500/15 text-sky-200 text-[11px] font-mono">
            <span className="text-sky-400/80">{dimLabel(f.dim)}:</span> {f.value}
            <button type="button" onClick={() => setFilters(filters.filter((x) => x.dim !== f.dim))} className="ml-0.5 text-sky-400 hover:text-white" title="Remove this filter">✕</button>
          </span>
        ))}
        {filters.length > 1 && <button type="button" onClick={() => setFilters([])} className="text-[11px] text-gray-500 hover:text-gray-300">clear all</button>}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 mb-4">
        {([['Biggest leaks', data.leaks, 'Nothing losing in buckets this size.'], ['Biggest edges', data.edges, 'Nothing winning in buckets this size.']] as const).map(([title, cells, empty]) => (
          <div key={title} className="bg-gray-900/50 rounded-lg p-3">
            <div className="flex items-baseline justify-between mb-1">
              <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{title}</div>
              <div className="text-[10px] font-mono text-gray-600">n · win · P&L · avg</div>
            </div>
            {cells.length === 0 && <div className="text-xs text-gray-600 px-2 py-2">{empty}</div>}
            {cells.map((c) => <CellRow key={`${c.dim}|${c.value}`} c={c} onPick={() => drill(c.dim, c.value)} />)}
          </div>
        ))}
      </div>

      <div className="bg-gray-900/50 rounded-lg p-3 mb-4">
        <div className="flex flex-wrap gap-x-4 gap-y-1.5 mb-3">
          {GROUPS.map((g) => (
            <div key={g} className="flex items-center gap-1 flex-wrap">
              <span className="text-[10px] font-mono uppercase tracking-wider text-gray-600 mr-0.5">{g}</span>
              {data.dims.filter((d) => d.group === g).map((d) => {
                const filtered = filters.some((f) => f.dim === d.key);
                const title = [d.outcome ? 'Decided after entry — describes outcomes, never ranked as a leak or edge' : '', filtered ? 'Filtered on this' : ''].filter(Boolean).join(' · ');
                return (
                  <button key={d.key} type="button" onClick={() => setDim(d.key)} className={`${chipCls(dim === d.key)} ${filtered ? 'ring-1 ring-sky-600/60' : ''} ${d.outcome ? 'italic' : ''}`} title={title || undefined}>
                    {d.label}{d.outcome && <span className="not-italic text-gray-500">°</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">
          By {dimLabel(data.dim).toLowerCase()}
          {data.dims.find((d) => d.key === data.dim)?.multi && <span className="normal-case tracking-normal text-gray-600"> · a trip can sit in several buckets</span>}
        </div>
        {data.dim === 'hold' && (
          <div className="text-[11px] text-amber-300/80 bg-amber-500/5 border border-amber-500/20 rounded px-2 py-1 mb-2">
            Holding period is decided after entry, mostly by how the trade goes — winners get held, losers get cut. These buckets describe outcomes;
            they can't tell you that holding longer would have helped.
          </div>
        )}
        {EXIT_DIMS.has(data.dim) && (
          <div className="text-[11px] text-amber-300/80 bg-amber-500/5 border border-amber-500/20 rounded px-2 py-1 mb-2">
            Exit buckets describe how carried trips ended: the best move while held, how much of it was kept, what the name did in the 20 sessions after the exit
            against names of the same volatility. They are outcomes, never ranked as leaks or edges, and no exit rule was tested out of sample.
          </div>
        )}
        {data.dim === 'reentry' && (
          <div className="text-[11px] text-amber-300/80 bg-amber-500/5 border border-amber-500/20 rounded px-2 py-1 mb-2">
            A re-entry trip also holds the stop-out that came before it. The re-entries themselves:{' '}
            <span className="font-mono">{data.reentries.trips} trips · <span className={pnlColor(data.reentries.pnl)}>{formatSignedCurrency(data.reentries.pnl)}</span> · {data.reentries.trips ? Math.round((100 * data.reentries.wins) / data.reentries.trips) : 0}% made money</span>
            {' '}— that, against not re-entering ($0), is the cost of the habit.
          </div>
        )}
        <BucketTable buckets={data.buckets} minN={data.minN} onPick={(v) => drill(data.dim, v)} />
      </div>

      {data.exits && <ExitsSection exits={data.exits} />}

      <div className="bg-gray-900/50 rounded-lg p-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">Largest trips in this slice</div>
        <table className="w-full text-xs">
          <thead className="text-gray-500 uppercase font-mono">
            <tr className="border-b border-gray-800">
              <th className="text-left px-2 py-1 font-normal">Closed</th>
              <th className="text-left px-2 py-1 font-normal">Symbol · context</th>
              <th className="text-left px-2 py-1 font-normal">Type</th>
              <th className="text-left px-2 py-1 font-normal">Acct</th>
              <th className="text-right px-2 py-1 font-normal">Days</th>
              <th className="text-right px-2 py-1 font-normal">P&L</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {data.trips.map((tr) => (
              <tr key={tr.key} className="hover:bg-gray-800/30 align-top">
                <td className="px-2 py-1 font-mono text-gray-400 whitespace-nowrap">{tr.closeDate}{tr.openDate !== tr.closeDate && <div className="text-gray-600">from {tr.openDate}</div>}</td>
                <td className="px-2 py-1">
                  <span className="font-medium text-gray-200">{tr.symbol}</span>
                  <TripContextChips context={tr.context} />
                </td>
                <td className="px-2 py-1 text-gray-400 uppercase">{tr.assetType}</td>
                <td className="px-2 py-1"><AccountTag tag={tr.accountTag} /></td>
                <td className="px-2 py-1 text-right font-mono text-gray-400">{tr.daysHeld}</td>
                <td className={`px-2 py-1 text-right font-mono ${pnlColor(tr.pnl)}`}>{formatSignedCurrency(tr.pnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="text-[11px] text-gray-600 mt-2 leading-relaxed">
        Leaks and edges rank only what was known at entry; ° marks dimensions decided after it (holding period, re-entry, the Exit group).
        Chart and market readings come from the last daily close before the entry date (no look-ahead); "your way" flips for bearish trades.
        "After a losing close" is the first entry within 30 min of any losing close; "re-entered after a stop-out" is adding to the same name after its own loss that day.
        Signal history starts: ideas {data.coverage.ideasFrom ?? '—'}, screens {data.coverage.screensFrom ?? '—'}, flow {data.coverage.flowFrom?.slice(0, 10) ?? '—'}; earlier trips show as no data, not as "none".
      </div>
    </div>
  );
}
