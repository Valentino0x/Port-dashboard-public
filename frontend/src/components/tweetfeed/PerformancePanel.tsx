/**
 * Performance sub-tab — "is there alpha?" (Phase 6). What happened after each
 * flow line, sliced the way the spec asks: by source, side, right, direction,
 * premium bucket, days to expiry, ticker and cross-source confirmation. Every
 * cell shows its N and is greyed below MIN_N. The toggles pick the entry
 * basis (close of the post's session vs the next open), underlying excess
 * return vs the option's own return, and whether hedge-flagged put buys are
 * excluded. Best and worst flows link back to the post. The job line shows
 * when the nightly fill last ran and lets the owner run it now.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bar, BarChart, Cell as ChartCell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { RoundTrip } from '../../types';
import {
  DEFAULT_PERF_FILTERS, fetchPerformance, fetchTraded, HORIZON_KEYS, runOutcomes,
  type Cell, type FlowTradesSummary, type HorizonKey, type PerfFilters, type PerfRow, type Performance,
} from './api';
import { fmtAgo, fmtChicagoShort, fmtPct, fmtPremium, fmtSession } from './format';
import { CARD, DirectionBadge, LABEL } from './tables';
import { MIXED_TEXT, playbookCellOf } from '../playbook/loopText';

/** Cells with fewer rows than this are shown greyed: too few to mean anything. */
export const MIN_N = 10;

const INPUT = 'bg-gray-950 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-100 focus:outline-none focus:border-sky-500';
const BTN = 'text-xs font-mono px-2 py-1 rounded border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-40';
const TH = 'py-1.5 pr-3 whitespace-nowrap text-left text-xs text-gray-500 uppercase';
const TD = 'py-1.5 pr-3 whitespace-nowrap';
const H_LABEL: Record<HorizonKey, string> = { '1d': '1d', '5d': '5d', '20d': '20d', expiry: 'Expiry' };

function tone(v: number | null): string {
  if (v === null) return 'text-gray-500';
  return v > 0 ? 'text-emerald-400' : v < 0 ? 'text-red-400' : 'text-gray-300';
}

function Toggle<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string; title?: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="flex bg-gray-950 border border-gray-700 rounded overflow-hidden">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          onClick={() => onChange(o.value)}
          className={`px-2.5 py-1 text-[11px] font-mono ${value === o.value ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-gray-200'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ── Tiles ──────────────────────────────────────────────────────────────────

function Tile({ label, value, sub, cls }: { label: string; value: string; sub: string; cls?: string }) {
  return (
    <div className={`${CARD} p-3`}>
      <div className="text-[10px] font-mono uppercase tracking-wider text-gray-500">{label}</div>
      <div className={`text-xl font-mono font-bold ${cls ?? 'text-gray-100'}`}>{value}</div>
      <div className="text-[11px] font-mono text-gray-500">{sub}</div>
    </div>
  );
}

function Summary({ cell, metric }: { cell: Cell; metric: string }) {
  const thin = cell.n < MIN_N;
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2 mb-3">
      <Tile label="Flows tracked" value={cell.n.toLocaleString()} sub={thin ? `fewer than ${MIN_N}: nothing here means much yet` : 'with an entry price'} cls={thin ? 'text-amber-300' : undefined} />
      <Tile
        label="Hit rate (5d)"
        value={cell.hit.rate === null ? '—' : `${(cell.hit.rate * 100).toFixed(0)}%`}
        sub={`${metric} > 0 · n ${cell.hit.n}`}
        cls={cell.hit.rate === null ? 'text-gray-500' : cell.hit.rate > 0.5 ? 'text-emerald-400' : 'text-red-400'}
      />
      {HORIZON_KEYS.map((k) => (
        <Tile
          key={k}
          label={`Avg ${metric} ${H_LABEL[k]}`}
          value={fmtPct(cell.h[k].mean)}
          sub={`median ${fmtPct(cell.h[k].median)} · n ${cell.h[k].n}`}
          cls={tone(cell.h[k].mean)}
        />
      ))}
    </div>
  );
}

// ── Slices ─────────────────────────────────────────────────────────────────

function SliceTable({ title, cells, metric }: { title: string; cells: Cell[]; metric: string }) {
  return (
    <div className={`${CARD} p-3`}>
      <div className={`${LABEL} mb-2`}>{title}</div>
      {cells.length === 0 && <div className="text-xs font-mono text-gray-500">No rows.</div>}
      {cells.length > 0 && (
        <table className="w-full text-sm font-mono">
          <thead>
            <tr>
              <th className={TH}></th>
              <th className={`${TH} text-right`}>N</th>
              <th className={`${TH} text-right`} title={`share of rows with 5d ${metric} above zero`}>Hit</th>
              {HORIZON_KEYS.map((k) => <th key={k} className={`${TH} text-right`} title={`average ${metric}, ${H_LABEL[k]}`}>{H_LABEL[k]}</th>)}
            </tr>
          </thead>
          <tbody>
            {cells.map((c) => {
              const thin = c.n < MIN_N;
              return (
                <tr key={c.key} className={`border-t border-gray-800/60 ${thin ? 'opacity-50' : ''}`} title={thin ? `N < ${MIN_N}: too few to read` : undefined}>
                  <td className={`${TD} text-gray-200`}>{c.label}</td>
                  <td className={`${TD} text-right text-gray-400`}>{c.n}</td>
                  <td className={`${TD} text-right ${c.hit.rate === null ? 'text-gray-500' : c.hit.rate > 0.5 ? 'text-emerald-400' : 'text-gray-300'}`}>
                    {c.hit.rate === null ? '—' : `${(c.hit.rate * 100).toFixed(0)}%`}
                  </td>
                  {HORIZON_KEYS.map((k) => (
                    <td key={k} className={`${TD} text-right ${tone(c.h[k].mean)}`} title={`median ${fmtPct(c.h[k].median)} · n ${c.h[k].n}`}>
                      {fmtPct(c.h[k].mean)}{c.h[k].n > 0 && c.h[k].n < c.n ? <span className="text-gray-600 text-[10px]"> ·{c.h[k].n}</span> : null}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SliceChart({ title, cells, horizon, metric }: { title: string; cells: Cell[]; horizon: HorizonKey; metric: string }) {
  const data = cells.map((c) => ({ name: c.label, value: c.h[horizon].mean === null ? null : c.h[horizon].mean * 100, n: c.h[horizon].n, thin: c.n < MIN_N }));
  if (!data.some((d) => d.value !== null)) return null;
  return (
    <div className={`${CARD} p-3`}>
      <div className={`${LABEL} mb-2`}>{title} · avg {metric} {H_LABEL[horizon]}</div>
      <ResponsiveContainer width="100%" height={200}>
        <BarChart data={data} barGap={2} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#374151' }} interval={0} />
          <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} tickFormatter={(v: number) => `${v.toFixed(1)}%`} width={56} />
          <ReferenceLine y={0} stroke="#4b5563" />
          <Tooltip
            cursor={{ fill: 'rgba(255,255,255,0.04)' }}
            contentStyle={{ background: '#030712', border: '1px solid #374151', fontSize: 12, fontFamily: 'ui-monospace, monospace' }}
            formatter={(v, _name, item) => [`${Number(v).toFixed(2)}% · n ${(item as { payload?: { n?: number } }).payload?.n ?? 0}`, `avg ${metric}`]}
          />
          <Bar dataKey="value" radius={[2, 2, 0, 0]} isAnimationActive={false}>
            {data.map((d, i) => <ChartCell key={i} fill={d.value === null ? '#374151' : d.value >= 0 ? '#10b981' : '#ef4444'} fillOpacity={d.thin ? 0.35 : 0.9} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

// ── Best / worst ───────────────────────────────────────────────────────────

function RowsTable({ title, rows, rank, metric }: { title: string; rows: PerfRow[]; rank: HorizonKey; metric: string }) {
  return (
    <div className={`${CARD} p-3`}>
      <div className={`${LABEL} mb-2`}>{title} · by {H_LABEL[rank]} {metric}</div>
      {rows.length === 0 && <div className="text-xs font-mono text-gray-500">No flow has reached that horizon yet.</div>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm font-mono">
            <thead>
              <tr>
                <th className={TH}>Posted (CT)</th><th className={TH}>Source</th><th className={TH}>Flow</th><th className={TH}></th>
                <th className={`${TH} text-right`}>Premium</th><th className={`${TH} text-right`}>Entry</th>
                {HORIZON_KEYS.map((k) => <th key={k} className={`${TH} text-right ${k === rank ? 'text-gray-200' : ''}`}>{H_LABEL[k]}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-gray-800/60">
                  <td className={`${TD} text-gray-400`}><a href={r.url} target="_blank" rel="noreferrer" className="hover:text-sky-300 underline decoration-gray-700">{fmtChicagoShort(r.posted_at)}</a></td>
                  <td className={`${TD} text-gray-400`}>@{r.handle}</td>
                  <td className={`${TD} text-gray-100`}>
                    ${r.ticker} {r.strike}{r.right} {fmtSession(r.expiry_date)} {r.side}
                    {r.confirmed && <span className="ml-1 text-[9px] uppercase text-violet-300">confirmed</span>}
                    {r.hedge_flag === 1 && <span className="ml-1 text-[9px] uppercase text-gray-500">hedge?</span>}
                  </td>
                  <td className={TD}><DirectionBadge direction={r.direction} /></td>
                  <td className={`${TD} text-right text-gray-300`}>{fmtPremium(r.premium_usd)}</td>
                  <td className={`${TD} text-right text-gray-300`}>{r.entry === null ? '—' : r.entry.toFixed(2)}</td>
                  {HORIZON_KEYS.map((k) => <td key={k} className={`${TD} text-right ${tone(r.r[k])} ${k === rank ? 'font-bold' : ''}`}>{fmtPct(r.r[k])}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Trades taken on flows (Phase 7) ────────────────────────────────────────

const usd = (v: number) => `${v < 0 ? '−' : v > 0 ? '+' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

/**
 * The trip's symbol and its setup as every reader takes it (A1): a setup
 * typed in the journal before Phase 4 first, marked so, else the Playbook
 * review's; or what its Playbook trades disagree on.
 */
function TripSetup({ t }: { t: RoundTrip }) {
  const c = playbookCellOf(t);
  const label = c.setup
    ? `${c.setup}${c.setupFrom === 'journal' ? ' (journal)' : ''}`
    : c.mixedOn && c.mixedOn !== 'grades' ? MIXED_TEXT[c.mixedOn] : null;
  return (
    <>
      {t.symbol}
      {label && <span className="ml-1 text-[10px] text-gray-500" title={c.setupFrom === 'journal' ? 'Set in the trade journal before setups moved to the Playbook review' : "The Playbook review's setup"}>{label}</span>}
    </>
  );
}

/** Real-money P&L on the round trips the trade journal links to flow lines. */
function TradedCard() {
  const [data, setData] = useState<{ trades: RoundTrip[]; summary: FlowTradesSummary } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const load = async () => { try { setData(await fetchTraded()); setError(null); } catch (err) { setError(err instanceof Error ? err.message : String(err)); } };
    void load();
    const id = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 120_000);
    return () => clearInterval(id);
  }, []);
  const s = data?.summary;
  return (
    <div className={`${CARD} p-3`}>
      <div className={`${LABEL} mb-2`}>Flows I traded · real money</div>
      {error && <div className="text-xs font-mono text-red-300">{error}</div>}
      {data && data.trades.length === 0 && (
        <div className="text-xs font-mono text-gray-500">No round trip is linked to a flow yet. On the Portfolio tab's closed trades, use "link flow" on a trade you took because of a post.</div>
      )}
      {s && data && data.trades.length > 0 && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-3">
            <Tile label="Trades" value={String(s.n)} sub={`${s.wins} winner(s)`} />
            <Tile label="Realized P&L" value={usd(s.pnl)} sub={`avg ${s.avgPnl === null ? '—' : usd(s.avgPnl)}`} cls={tone(s.pnl)} />
            <Tile label="Win rate" value={s.winRate === null ? '—' : `${(s.winRate * 100).toFixed(0)}%`} sub={`of ${s.n}`} cls={s.winRate === null ? undefined : s.winRate > 0.5 ? 'text-emerald-400' : 'text-red-400'} />
            <Tile label="Avg R" value={s.avgR === null ? '—' : s.avgR.toFixed(2)} sub={`${s.rCount} with a risk entered`} cls={tone(s.avgR)} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr>
                  <th className={TH}>Closed</th><th className={TH}>Trade</th><th className={TH}>Acct</th>
                  <th className={`${TH} text-right`}>Days</th><th className={`${TH} text-right`}>P&L</th><th className={`${TH} text-right`}>R</th><th className={TH}>Flow</th>
                </tr>
              </thead>
              <tbody>
                {data.trades.map((t) => (
                  <tr key={t.key} className="border-t border-gray-800/60">
                    <td className={`${TD} text-gray-400`}>{t.closeDate}{t.openDate !== t.closeDate ? <span className="text-gray-600"> from {t.openDate}</span> : null}</td>
                    <td className={`${TD} text-gray-100`}><TripSetup t={t} /></td>
                    <td className={`${TD} text-gray-400`}>{t.accountTag}</td>
                    <td className={`${TD} text-right text-gray-400`}>{t.daysHeld}</td>
                    <td className={`${TD} text-right ${tone(t.pnl)}`}>{usd(t.pnl)}</td>
                    <td className={`${TD} text-right ${tone(t.rMultiple)}`}>{t.rMultiple === null ? '—' : t.rMultiple.toFixed(2)}</td>
                    <td className={TD}>
                      {t.flow && (
                        <a href={t.flow.url} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline" title={`${fmtChicagoShort(t.flow.postedAt)} · ${t.flow.direction}`}>
                          @{t.flow.handle} ${t.flow.ticker} {t.flow.strike}{t.flow.right} {t.flow.side} {fmtPremium(t.flow.premiumUsd)}
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// ── Job line ───────────────────────────────────────────────────────────────

function JobLine({ perf, onRun, busy }: { perf: Performance; onRun: () => void; busy: boolean }) {
  const j = perf.job;
  const cov = perf.coverage;
  const last = j.lastRun;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono text-gray-500 mb-3">
      <span>
        Nightly fill {last ? <>last ran <span className="text-gray-300">{fmtAgo(last.at)} ago</span> ({last.trigger}) through <span className="text-gray-300">{fmtSession(last.lastSession)}</span></> : <span className="text-amber-300">has not run yet</span>}
        {j.nextRunAt && <> · next {fmtChicagoShort(j.nextRunAt)} CT</>}
      </span>
      <span title="flow lines in the current filters / with an outcome row / with an entry price">
        {cov.flows} flows · {cov.withOutcome} evaluated · {cov.tracked} priced
      </span>
      <span title="rows still waiting on a future session">{cov.pending} pending</span>
      {cov.errored > 0 && <span className="text-amber-300" title={last?.failures.map((f) => `${f.symbol}: ${f.error}`).join('\n')}>{cov.errored} with data gaps</span>}
      <span title="rows with an option entry mark and a 1d mark — the Option view's reach">{cov.optionTracked} with option marks</span>
      <span title={`put buys on ${j.hedge.indexTickers.length} index/ETF tickers or ≥ ${fmtPremium(j.hedge.premiumUsd)} · ${j.hedge.file}`}>{cov.hedgeFlagged} hedge-flagged</span>
      <button type="button" className={`${BTN} ml-auto`} onClick={onRun} disabled={busy || j.running} title="Fill outcomes for every flow whose next session has completed">
        {j.running || busy ? 'Running…' : 'Run now'}
      </button>
    </div>
  );
}

// ── Panel ──────────────────────────────────────────────────────────────────

export default function PerformancePanel({ sources }: { sources: string[] }) {
  const [filters, setFilters] = useState<PerfFilters>(DEFAULT_PERF_FILTERS);
  const [perf, setPerf] = useState<Performance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const effective = useMemo(() => ({ ...filters, sources }), [filters, sources]);

  const load = useCallback(async () => {
    try { setPerf(await fetchPerformance(effective)); setError(null); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }, [effective]);
  useEffect(() => {
    void load();
    const id = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 60_000);
    return () => clearInterval(id);
  }, [load]);

  const set = <K extends keyof PerfFilters>(k: K, v: PerfFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));
  const run = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const s = await runOutcomes();
      setNotice(`Filled ${s.updated} of ${s.considered} rows through ${fmtSession(s.lastSession)}${s.failures.length ? ` · ${s.failures.length} symbol failure(s)` : ''}`);
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setTimeout(() => setNotice(null), 8_000);
    }
  };

  const metric = filters.returns === 'option' ? 'option return' : 'excess return';
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Toggle<PerfFilters['basis']>
          value={filters.basis}
          onChange={(v) => set('basis', v)}
          options={[
            { value: 'at_post', label: 'At post', title: "entry at the close of the post's session (the posted fill price for options)" },
            { value: 'next_open', label: 'Next open', title: 'entry at the next session\'s open' },
          ]}
        />
        <Toggle<PerfFilters['returns']>
          value={filters.returns}
          onChange={(v) => set('returns', v)}
          options={[
            { value: 'underlying', label: 'Underlying vs SPY', title: 'direction-adjusted underlying return minus SPY over the same sessions' },
            { value: 'option', label: 'Option', title: "the contract's own return from the buyer's side, sign-flipped for sellers" },
          ]}
        />
        <label className="flex items-center gap-1.5 text-[11px] font-mono text-gray-400 px-1" title={perf ? `put buys on ${perf.job.hedge.indexTickers.join(', ')} or ≥ ${fmtPremium(perf.job.hedge.premiumUsd)} (${perf.job.hedge.file})` : undefined}>
          <input type="checkbox" checked={filters.excludeHedge} onChange={(e) => set('excludeHedge', e.target.checked)} />
          exclude hedge-flagged
        </label>
        <label className="text-[10px] font-mono uppercase text-gray-500 flex items-center gap-1">Rank<select className={INPUT} value={filters.rank} onChange={(e) => set('rank', e.target.value as HorizonKey)}>
          {HORIZON_KEYS.map((k) => <option key={k} value={k}>{H_LABEL[k]}</option>)}
        </select></label>
        <label className="text-[10px] font-mono uppercase text-gray-500 flex items-center gap-1">From<input type="date" className={INPUT} value={filters.from} onChange={(e) => set('from', e.target.value)} /></label>
        <label className="text-[10px] font-mono uppercase text-gray-500 flex items-center gap-1">To<input type="date" className={INPUT} value={filters.to} onChange={(e) => set('to', e.target.value)} /></label>
        {sources.length > 0 && <span className="text-[11px] font-mono text-sky-300">sources: {sources.map((h) => `@${h}`).join(', ')}</span>}
        <button type="button" className={BTN} onClick={() => setFilters(DEFAULT_PERF_FILTERS)}>Reset</button>
      </div>

      {error && <div className="mb-3 text-xs font-mono text-red-300">{error}</div>}
      {notice && <div className="mb-3 text-xs font-mono text-sky-300">{notice}</div>}
      {!perf && !error && <div className="text-sm font-mono text-gray-500">Loading…</div>}

      {perf && (
        <>
          <JobLine perf={perf} onRun={() => void run()} busy={busy} />
          <Summary cell={perf.summary} metric={metric} />
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 mb-3">
            <SliceTable title="By source" cells={perf.slices.source} metric={metric} />
            <SliceTable title="Confirmed by a second source" cells={perf.slices.confirmed} metric={metric} />
            <SliceTable title="By side" cells={perf.slices.side} metric={metric} />
            <SliceTable title="By right" cells={perf.slices.right} metric={metric} />
            <SliceTable title="By direction" cells={perf.slices.direction} metric={metric} />
            <SliceTable title="By premium" cells={perf.slices.premium} metric={metric} />
            <SliceTable title="By days to expiry" cells={perf.slices.dte} metric={metric} />
            <SliceTable title="By ticker (top 20 by count)" cells={perf.slices.ticker} metric={metric} />
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 mb-3">
            <SliceChart title="By source" cells={perf.slices.source} horizon={perf.summary.h['5d'].n > 0 ? '5d' : '1d'} metric={metric} />
            <SliceChart title="By premium" cells={perf.slices.premium} horizon={perf.summary.h['5d'].n > 0 ? '5d' : '1d'} metric={metric} />
          </div>
          <div className="grid grid-cols-1 gap-3">
            <RowsTable title="Best flows" rows={perf.best} rank={filters.rank} metric={metric} />
            <RowsTable title="Worst flows" rows={perf.worst} rank={filters.rank} metric={metric} />
            <TradedCard />
          </div>
          <div className="mt-3 text-[10px] font-mono text-gray-600">
            Horizons are sessions after the entry session; excess = direction-adjusted return − SPY's over the same sessions. Option marks: the posted fill (at post) or the next session's open; horizon marks are the last print at or before the horizon; expiry = intrinsic at the expiry close.
            Cells with N &lt; {MIN_N} are greyed.
          </div>
        </>
      )}
    </div>
  );
}
