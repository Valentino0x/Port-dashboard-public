/**
 * Shadow Book tab: the Shadow Trade Engine's simulated bracket blotter.
 * Expectancy KPIs up top, then open positions, armed brackets, and the
 * closed-trade history. Everything here is hypothetical — no real orders.
 */
import { useState } from 'react';
import { useShadowBook, useShadowExcursions, ShadowStatsRow, ShadowTrade, ExcursionBucket, ExcursionStats } from '../../hooks/useShadowBook';
import { SetupBadge, scoreColor } from '../ideas/shared';
import { useLinkedSymbol } from '../../lib/groups';
import { sendToSizer } from '../../lib/handoff';
import ShadowPnlCurve from './ShadowPnlCurve';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const TH = 'py-1.5 pr-3';
const BTN_SM = 'text-xs font-mono px-2 py-1 bg-red-500/20 text-red-200 hover:bg-red-500/30 rounded disabled:opacity-40';
const BTN_SIZER = 'text-[11px] font-mono px-2 py-0.5 bg-gray-700/60 text-gray-200 hover:bg-gray-600/60 rounded whitespace-nowrap';

function fmt(v: number | null | undefined, decimals = 2): string {
  return v === null || v === undefined ? '—' : v.toFixed(decimals);
}

/** SQLite UTC 'YYYY-MM-DD HH:MM:SS' → local time. The space-separated form
 *  is non-ISO (Safari rejects it), hence the explicit 'T' + 'Z'. */
function fmtTs(ts: string): string {
  const d = new Date(ts.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime())
    ? ts.slice(0, 16)
    : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

function fmtR(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}R`;
}

function rColor(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'text-gray-500';
  if (v > 0) return 'text-emerald-400';
  if (v < 0) return 'text-red-400';
  return 'text-gray-300';
}

function DirCell({ side }: { side: 'long' | 'short' }) {
  return (
    <td className={`py-1.5 pr-3 uppercase ${side === 'long' ? 'text-emerald-400' : 'text-red-400'}`}>
      {side}
    </td>
  );
}

function KpiCard({ label, value, sub, hue = 'text-gray-100' }: {
  label: string; value: string; sub?: string; hue?: string;
}) {
  return (
    <div className={`${CARD} p-3`}>
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
      <div className={`text-xl font-mono font-bold ${hue}`}>{value}</div>
      {sub && <div className="text-[11px] font-mono text-gray-500">{sub}</div>}
    </div>
  );
}

function SetupStatsTable({ rows }: { rows: ShadowStatsRow[] }) {
  const bySetup = rows.filter((r) => r.setup_key !== null);
  if (bySetup.length === 0) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm font-mono">
        <thead>
          <tr className="text-left text-xs text-gray-500 uppercase">
            <th className={TH}>Setup</th>
            <th className={`${TH} text-right`}>Trades</th>
            <th className={`${TH} text-right`}>Win %</th>
            <th className={`${TH} text-right`}>Avg R</th>
            <th className={`${TH} text-right`}>Total R</th>
            <th className={`${TH} text-right`}>P&L $</th>
            <th className={`${TH} text-right`}>Live-fill %</th>
          </tr>
        </thead>
        <tbody>
          {bySetup.map((r) => (
            <tr key={r.setup_key} className="border-t border-gray-800/70">
              <td className={TH}><SetupBadge setupKey={r.setup_key!} /></td>
              <td className={`${TH} text-right text-gray-300`}>{r.trades}</td>
              <td className={`${TH} text-right text-gray-300`}>{r.win_rate !== null ? `${(r.win_rate * 100).toFixed(0)}%` : '—'}</td>
              <td className={`${TH} text-right ${rColor(r.avg_r)}`}>{fmtR(r.avg_r)}</td>
              <td className={`${TH} text-right ${rColor(r.total_r)}`}>{fmtR(r.total_r)}</td>
              <td className={`${TH} text-right ${rColor(r.total_pnl)}`}>{r.total_pnl !== null ? `$${r.total_pnl.toFixed(0)}` : '—'}</td>
              <td className={`${TH} text-right text-gray-500`}>{r.trades > 0 ? `${((100 * r.quote_resolved) / r.trades).toFixed(0)}%` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}


/** R distance of the recorded MFE/MAE extremes from the fill, for one row. */
function excursionR(t: ShadowTrade): { mfe: number | null; mae: number | null } {
  if (t.fill_price == null || t.risk_usd <= 0 || t.quantity <= 0) return { mfe: null, mae: null };
  const perShare = t.risk_usd / t.quantity;
  const fav = (p: number) => (t.side === 'long' ? p - t.fill_price! : t.fill_price! - p) / perShare;
  return {
    mfe: t.mfe_price != null ? Math.max(0, fav(t.mfe_price)) : null,
    mae: t.mae_price != null ? Math.max(0, -fav(t.mae_price)) : null,
  };
}

/**
 * Exit what-if: the targets sit at 2.4–5.9R and most trades never get there,
 * but many reach +1R first. This re-scores every closed trade under
 * alternate exit rules using the stored MFE/MAE, so the question "is it the
 * entry or the exit?" has a number. The best column per row is highlighted.
 */
function ExcursionPanel({ data }: { data: ExcursionStats }) {
  const rows: { label: React.ReactNode; b: ExcursionBucket }[] = [
    { label: <span className="text-gray-100 font-semibold">All closed</span>, b: data.overall },
    ...data.bySide.map((b) => ({ label: <span className={`uppercase ${b.key === 'long' ? 'text-emerald-400' : 'text-red-400'}`}>{b.key}</span>, b })),
    ...data.byScore.map((b) => ({ label: <span className="text-gray-400">{b.key}</span>, b })),
    ...data.bySetup.filter((b) => b.n >= 8).map((b) => {
      const [setup, side] = b.key.split('|');
      return { label: <span className="flex items-center gap-1"><SetupBadge setupKey={setup} /><span className={`text-[10px] uppercase ${side === 'long' ? 'text-emerald-400' : 'text-red-400'}`}>{side}</span></span>, b };
    }),
  ];
  const targetRs = data.targetR.map((t) => t.avgTargetR);
  const avgTargetR = targetRs.length ? targetRs.reduce((a, b) => a + b, 0) / targetRs.length : null;
  const o = data.overall;
  const bestLabel = o.best ? data.strategies.find((s) => s.key === o.best!.strategy)?.label : null;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
        <KpiCard label="Avg MFE" value={o.avgMfeR != null ? `+${o.avgMfeR.toFixed(2)}R` : '—'} sub="best point while open" hue="text-emerald-300" />
        <KpiCard label="Avg MAE" value={o.avgMaeR != null ? `-${o.avgMaeR.toFixed(2)}R` : '—'} sub="worst point while open" hue="text-red-300" />
        <KpiCard label="Reached +1R" value={o.hit1R != null ? `${(o.hit1R * 100).toFixed(0)}%` : '—'} sub={`${o.stoppedAfter1R} of those still stopped out`} />
        <KpiCard label="Reached +2R" value={o.hit2R != null ? `${(o.hit2R * 100).toFixed(0)}%` : '—'} sub={avgTargetR != null ? `targets avg ${avgTargetR.toFixed(1)}R away` : undefined} />
        <KpiCard
          label="Best exit rule"
          value={o.best ? fmtR(o.best.avgR) : '—'}
          sub={bestLabel ? `${bestLabel} · vs ${fmtR(o.avgR)} actual` : undefined}
          hue={rColor(o.best?.avgR)}
        />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm font-mono">
          <thead>
            <tr className="text-left text-xs text-gray-500 uppercase">
              <th className={TH}>Slice</th>
              <th className={`${TH} text-right`}>n</th>
              <th className={`${TH} text-right`} title="Average MFE in R">MFE</th>
              <th className={`${TH} text-right`} title="Average MAE in R">MAE</th>
              <th className={`${TH} text-right`}>+1R</th>
              {data.strategies.map((s) => <th key={s.key} className={`${TH} text-right`}>{s.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ label, b }) => (
              <tr key={b.key} className="border-t border-gray-800/70">
                <td className={TH}>{label}</td>
                <td className={`${TH} text-right text-gray-400`}>{b.n}{b.withExcursion < b.n && <span className="text-gray-600"> ({b.withExcursion})</span>}</td>
                <td className={`${TH} text-right text-emerald-300/80`}>{b.avgMfeR != null ? `+${b.avgMfeR.toFixed(2)}` : '—'}</td>
                <td className={`${TH} text-right text-red-300/80`}>{b.avgMaeR != null ? `-${b.avgMaeR.toFixed(2)}` : '—'}</td>
                <td className={`${TH} text-right text-gray-400`}>{b.hit1R != null ? `${(b.hit1R * 100).toFixed(0)}%` : '—'}</td>
                {data.strategies.map((s) => {
                  const v = b.whatIf[s.key];
                  const isBest = b.best?.strategy === s.key;
                  return (
                    <td key={s.key} className={`${TH} text-right ${rColor(v)} ${isBest ? 'bg-gray-800/80 rounded font-bold' : ''}`}>{fmtR(v)}</td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-[11px] text-gray-600 font-mono">
        Conservative rules: a fixed target pays exactly that R when the MFE reached it, else the actual result; a breakeven stop armed at +1R pays 0R on a later stop-out. Path inside a bar is unknown, so treat these as upper bounds on the exit's contribution. If even the best column is negative, the entry is the problem, not the exit. Setup rows need at least 8 trades.
      </div>
    </div>
  );
}

export default function ShadowBookTab() {
  const { book, error, setError, closeTrade } = useShadowBook();
  const excursions = useShadowExcursions();
  const link = useLinkedSymbol();
  // Set of in-flight close ids — a scalar would re-enable other rows'
  // buttons mid-flight and allow duplicate close POSTs.
  const [closing, setClosing] = useState<ReadonlySet<number>>(new Set());
  const [curveMode, setCurveMode] = useState<'usd' | 'r'>('usd');
  const [expiredOpen, setExpiredOpen] = useState(false);

  const overall = book?.stats.find((s) => s.setup_key === null) ?? null;
  const status = book?.status ?? null;

  const toSizer = (t: ShadowTrade) => {
    sendToSizer({
      symbol: t.ticker,
      entry: t.fill_price ?? t.entry_price,
      stop: t.stop_price,
      target: t.target_price,
      direction: t.side,
      instrument: t.ticker.startsWith('/') ? 'future' : 'equity',
      source: `shadow · ${t.setup_name || t.setup_key}`,
    });
  };

  const rowCls = (ticker: string, extra = '') =>
    `border-t border-gray-800/70 cursor-pointer transition-colors ${
      link.symbol === ticker ? 'bg-gray-800/60' : 'hover:bg-gray-800/40'
    } ${extra}`;

  const doClose = async (id: number) => {
    setClosing((prev) => new Set(prev).add(id));
    try {
      await closeTrade(id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setClosing((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <div className="p-4 max-w-[1400px] mx-auto space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">Shadow Book</h1>
            <span
              className="px-2 py-0.5 rounded border border-emerald-500/30 bg-emerald-500/15 text-emerald-300 text-[11px] font-mono whitespace-nowrap"
              title="10 EMA daily hits arm only on A+ Core / Core setups when SPY is above its 50-day SMA"
            >
              Gate: A+ Core / Core · SPY &gt; 50d
            </span>
          </div>
          <div className="text-xs text-gray-500 font-mono mt-1">
            simulated brackets from nightly scan hits · no real orders ·{' '}
            {status
              ? status.inSession
                ? status.authenticated
                  ? status.heldForReconcile
                    ? `held — ${status.heldForReconcile}`
                    : `live — watching ${status.watchingArmed} armed + ${status.watchingOpen} open` +
                      (status.staleArmed > 0 ? ` (+${status.staleArmed} awaiting reconcile)` : '')
                  : 'in session, but TradeStation is not authenticated'
                : 'market closed — watching resumes 9:30 AM ET'
              : 'connecting…'}
            {status?.lastError ? ` · last error: ${status.lastError}` : ''}
          </div>
          {book?.voided?.map((v) => (
            <div key={v.reason} className="text-xs text-amber-500/80 font-mono mt-1">
              {v.count} trade{v.count === 1 ? '' : 's'} voided and left out of every number here
              {v.closed || v.open ? ` (${v.closed} closed, ${v.open} open at the time)` : ''}: {v.reason}
            </div>
          ))}
        </div>
        <div className="text-xs text-gray-600 font-mono">
          ${status?.riskUsd ?? '—'} risk/trade · top {status?.topN ?? '—'} hits/night
          {status?.longOnly ? ' · long-only' : ''}
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div className="flex items-center justify-between bg-red-500/10 border border-red-500/40 rounded px-3 py-2 text-sm text-red-300 font-mono">
          <span>{error}</span>
          <button className="text-red-400 hover:text-red-200 ml-4" onClick={() => setError(null)}>✕</button>
        </div>
      )}

      {/* Expectancy KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
        <KpiCard label="Closed trades" value={String(overall?.trades ?? 0)} sub={overall ? `${overall.wins}W / ${overall.losses}L` : undefined} />
        <KpiCard
          label="Win rate"
          value={overall?.win_rate !== null && overall !== null ? `${((overall.win_rate ?? 0) * 100).toFixed(0)}%` : '—'}
          hue="text-gray-100"
        />
        <KpiCard label="Avg R (expectancy)" value={fmtR(overall?.avg_r)} hue={rColor(overall?.avg_r)} />
        <KpiCard label="Total R" value={fmtR(overall?.total_r)} hue={rColor(overall?.total_r)} />
        <KpiCard
          label="Total P&L"
          value={overall?.total_pnl != null ? `${overall.total_pnl >= 0 ? '+' : ''}$${overall.total_pnl.toFixed(0)}` : '—'}
          sub="hypothetical"
          hue={rColor(overall?.total_pnl)}
        />
      </div>

      {/* Open positions */}
      <div className={`${CARD} p-4`}>
        <div className={`${LABEL} mb-3`}>Open — simulated positions ({book?.open.length ?? 0})</div>
        {!book || book.open.length === 0 ? (
          <div className="text-sm text-gray-500 font-mono py-4 text-center">No open shadow positions.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr className="text-left text-xs text-gray-500 uppercase">
                  <th className={TH}>Ticker</th>
                  <th className={TH}>Setup</th>
                  <th className={TH}>Dir</th>
                  <th className={`${TH} text-right`}>Qty</th>
                  <th className={`${TH} text-right`}>Fill</th>
                  <th className={`${TH} text-right`}>Stop</th>
                  <th className={`${TH} text-right`}>Target</th>
                  <th className={`${TH} text-right`}>Last</th>
                  <th className={`${TH} text-right`}>Live R</th>
                  <th className={`${TH} text-center`}>Filled</th>
                  <th className="py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {book.open.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => link.publish(t.ticker, 'shadow')}
                    className={rowCls(t.ticker)}
                  >
                    <td className={`${TH} text-gray-100 font-semibold`}>${t.ticker}</td>
                    <td className={TH}><SetupBadge setupKey={t.setup_key} /></td>
                    <DirCell side={t.side} />
                    <td className={`${TH} text-right text-gray-400`}>{t.quantity}</td>
                    <td className={`${TH} text-right text-gray-300`}>{fmt(t.fill_price)}</td>
                    <td className={`${TH} text-right text-red-400/80`}>{fmt(t.stop_price)}</td>
                    <td className={`${TH} text-right text-emerald-400/80`}>{fmt(t.target_price)}</td>
                    <td className={`${TH} text-right text-gray-300`}>{fmt(t.last)}</td>
                    <td className={`${TH} text-right ${rColor(t.unrealizedR)}`}>{fmtR(t.unrealizedR)}</td>
                    <td className={`${TH} text-center text-gray-500 text-xs`}>{t.filled_at ? fmtTs(t.filled_at) : '—'}{t.resolved_by === 'bar' ? ' ·bar' : ''}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          className={BTN_SIZER}
                          onClick={(e) => { e.stopPropagation(); toSizer(t); }}
                          title="Prefill Position Sizer with fill and stop levels"
                        >
                          Sizer →
                        </button>
                        <button
                          className={BTN_SM}
                          disabled={closing.has(t.id)}
                          onClick={(e) => { e.stopPropagation(); void doClose(t.id); }}
                        >
                          {closing.has(t.id) ? '…' : 'flatten'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Armed brackets */}
      <div className={`${CARD} p-4`}>
        <div className={`${LABEL} mb-3`}>Armed — waiting for entry ({book?.armed.length ?? 0})</div>
        {!book || book.armed.length === 0 ? (
          <div className="text-sm text-gray-500 font-mono py-4 text-center">
            Nothing armed. Brackets arm automatically after each nightly scan.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr className="text-left text-xs text-gray-500 uppercase">
                  <th className={TH}>Ticker</th>
                  <th className={TH}>Setup</th>
                  <th className={`${TH} text-right`}>Score</th>
                  <th className={TH}>Dir</th>
                  <th className={TH}>Entry type</th>
                  <th className={`${TH} text-right`}>Entry</th>
                  <th className={`${TH} text-right`}>Stop</th>
                  <th className={`${TH} text-right`}>Target</th>
                  <th className={`${TH} text-right`}>Qty</th>
                  <th className={`${TH} text-right`}>Last</th>
                  <th className={`${TH} text-right`} title="Distance from last to entry">Dist</th>
                  <th className={`${TH} text-right`}>Expires</th>
                  <th className="py-1.5 text-right">Sizer</th>
                </tr>
              </thead>
              <tbody>
                {[...book.armed].sort((a, b) => Number(Boolean(b.triggered)) - Number(Boolean(a.triggered)) || Math.abs(a.distancePct ?? 99) - Math.abs(b.distancePct ?? 99)).map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => link.publish(t.ticker, 'shadow')}
                    className={rowCls(t.ticker, t.triggered ? 'bg-emerald-950/30' : '')}
                  >
                    <td className={`${TH} text-gray-100 font-semibold`}>
                      ${t.ticker}
                      {t.triggered && <span className="ml-2 px-1.5 py-0.5 rounded bg-emerald-500/30 text-emerald-200 text-[10px] uppercase animate-pulse">triggered</span>}
                    </td>
                    <td className={TH}><SetupBadge setupKey={t.setup_key} /></td>
                    <td className={`${TH} text-right ${scoreColor(t.score)}`}>{t.score}</td>
                    <DirCell side={t.side} />
                    <td className={`${TH} text-gray-400 uppercase text-xs`}>{t.entry_kind}</td>
                    <td className={`${TH} text-right text-gray-200`}>{fmt(t.entry_price)}</td>
                    <td className={`${TH} text-right text-red-400/80`}>{fmt(t.stop_price)}</td>
                    <td className={`${TH} text-right text-emerald-400/80`}>{fmt(t.target_price)}</td>
                    <td className={`${TH} text-right text-gray-400`}>{t.quantity}</td>
                    <td className={`${TH} text-right text-gray-300`}>{fmt(t.last)}</td>
                    <td className={`${TH} text-right text-xs ${t.triggered ? 'text-emerald-300' : Math.abs(t.distancePct ?? 99) < 1 ? 'text-amber-300' : 'text-gray-500'}`}>
                      {t.distancePct != null ? `${t.distancePct >= 0 ? '+' : ''}${t.distancePct.toFixed(2)}%` : '—'}
                    </td>
                    <td className={`${TH} text-right text-gray-500`}>{t.expires_on}</td>
                    <td className="py-1.5 text-right">
                      <button
                        className={BTN_SIZER}
                        onClick={(e) => { e.stopPropagation(); toSizer(t); }}
                        title="Prefill Position Sizer with entry, stop, and target"
                      >
                        Sizer →
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Per-setup expectancy */}
      {book && book.stats.length > 1 && (
        <div className={`${CARD} p-4`}>
          <div className={`${LABEL} mb-3`}>Expectancy by setup</div>
          <SetupStatsTable rows={book.stats} />
        </div>
      )}

      {/* Exit what-if from MFE/MAE */}
      {excursions.data && excursions.data.overall.n > 0 && (
        <div className={`${CARD} p-4`}>
          <div className={`${LABEL} mb-3`}>Exit what-if — MFE / MAE on closed trades</div>
          <ExcursionPanel data={excursions.data} />
        </div>
      )}

      {/* Closed trades */}
      <div className={`${CARD} p-4`}>
        <div className={`${LABEL} mb-3`}>Closed ({book?.closed.length ?? 0})</div>
        {!book || book.closed.length === 0 ? (
          <div className="text-sm text-gray-500 font-mono py-4 text-center">
            No closed shadow trades yet — expectancy stats build here as brackets resolve.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr className="text-left text-xs text-gray-500 uppercase">
                  <th className={TH}>Ticker</th>
                  <th className={TH}>Setup</th>
                  <th className={TH}>Dir</th>
                  <th className={`${TH} text-right`}>Fill</th>
                  <th className={`${TH} text-right`}>Exit</th>
                  <th className={TH}>Reason</th>
                  <th className={`${TH} text-right`}>P&L $</th>
                  <th className={`${TH} text-right`}>R</th>
                  <th className={`${TH} text-right`} title="Max favorable excursion, in R">MFE</th>
                  <th className={`${TH} text-right`} title="Max adverse excursion, in R">MAE</th>
                  <th className={`${TH} text-right`} title="A real round trip on this ticker opened between the scan night and the shadow exit">Real</th>
                  <th className={TH}>Via</th>
                  <th className="py-1.5 text-right">Exited</th>
                </tr>
              </thead>
              <tbody>
                {book.closed.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => link.publish(t.ticker, 'shadow')}
                    className={rowCls(t.ticker)}
                  >
                    <td className={`${TH} text-gray-100 font-semibold`}>${t.ticker}</td>
                    <td className={TH}><SetupBadge setupKey={t.setup_key} /></td>
                    <DirCell side={t.side} />
                    <td className={`${TH} text-right text-gray-300`}>{fmt(t.fill_price)}</td>
                    <td className={`${TH} text-right text-gray-300`}>{fmt(t.exit_price)}</td>
                    <td className={`${TH} text-xs uppercase ${t.exit_reason === 'target' ? 'text-emerald-400' : t.exit_reason === 'stop' ? 'text-red-400' : 'text-gray-400'}`}>
                      {t.exit_reason ?? '—'}
                    </td>
                    <td className={`${TH} text-right ${rColor(t.pnl_usd)}`}>
                      {t.pnl_usd != null ? `${t.pnl_usd >= 0 ? '+' : ''}$${t.pnl_usd.toFixed(0)}` : '—'}
                    </td>
                    <td className={`${TH} text-right ${rColor(t.r_multiple)}`}>{fmtR(t.r_multiple)}</td>
                    {(() => { const e = excursionR(t); return (<>
                      <td className={`${TH} text-right text-emerald-300/70 text-xs`}>{e.mfe != null ? `+${e.mfe.toFixed(2)}` : '—'}</td>
                      <td className={`${TH} text-right text-red-300/70 text-xs`}>{e.mae != null ? `-${e.mae.toFixed(2)}` : '—'}</td>
                    </>); })()}
                    <td className={`${TH} text-right text-xs ${t.real ? rColor(t.real.pnl) : 'text-gray-700'}`} title={t.real ? `${t.real.openDate} → ${t.real.closeDate} (${t.real.daysHeld}d)` : undefined}>
                      {t.real ? `${t.real.pnl >= 0 ? '+' : ''}$${t.real.pnl.toFixed(0)}` : '—'}
                    </td>
                    <td className={`${TH} text-gray-600 text-xs`}>{t.resolved_by ?? '—'}</td>
                    <td className="py-1.5 text-right text-gray-500 text-xs">{t.exited_at ? fmtTs(t.exited_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Cumulative P&L curve */}
      {book && book.closed.length > 0 && (
        <div className={`${CARD} p-4`}>
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className={LABEL}>
              {curveMode === 'usd' ? 'P&L curve — closed trades, cumulative ($)' : 'R curve — closed trades, cumulative (R)'}
            </div>
            <div className="flex rounded border border-gray-700 overflow-hidden text-xs font-mono">
              {(['usd', 'r'] as const).map((m) => (
                <button
                  key={m}
                  className={`px-2.5 py-1 ${curveMode === m ? 'bg-gray-700 text-gray-100' : 'text-gray-400 hover:bg-gray-800'}`}
                  onClick={() => setCurveMode(m)}
                >
                  {m === 'usd' ? '$' : 'R'}
                </button>
              ))}
            </div>
          </div>
          <ShadowPnlCurve closed={book.closed} mode={curveMode} />
        </div>
      )}

      {/* Expired brackets (collapsible) */}
      {book && book.expired.length > 0 && (
        <div className={`${CARD} p-4`}>
          <button
            className="w-full flex items-center justify-between text-left"
            onClick={() => setExpiredOpen((o) => !o)}
          >
            <span className={LABEL}>Expired — never triggered ({book.expired.length})</span>
            <span className="text-xs font-mono text-gray-500">{expiredOpen ? 'hide ▴' : 'show ▾'}</span>
          </button>
          {expiredOpen && (
            <div className="overflow-x-auto mt-3">
              <table className="w-full text-sm font-mono">
                <thead>
                  <tr className="text-left text-xs text-gray-500 uppercase">
                    <th className={TH}>Ticker</th>
                    <th className={TH}>Setup</th>
                    <th className={`${TH} text-right`}>Score</th>
                    <th className={TH}>Dir</th>
                    <th className={TH}>Entry type</th>
                    <th className={`${TH} text-right`}>Entry</th>
                    <th className={`${TH} text-right`}>Stop</th>
                    <th className={`${TH} text-right`}>Target</th>
                    <th className={`${TH} text-right`}>Scan date</th>
                    <th className="py-1.5 text-right">Expired</th>
                  </tr>
                </thead>
                <tbody>
                  {book.expired.map((t) => (
                    <tr
                      key={t.id}
                      onClick={() => link.publish(t.ticker, 'shadow')}
                      className={rowCls(t.ticker, 'opacity-80')}
                    >
                      <td className={`${TH} text-gray-200 font-semibold`}>${t.ticker}</td>
                      <td className={TH}><SetupBadge setupKey={t.setup_key} /></td>
                      <td className={`${TH} text-right ${scoreColor(t.score)}`}>{t.score}</td>
                      <DirCell side={t.side} />
                      <td className={`${TH} text-gray-400 uppercase text-xs`}>{t.entry_kind}</td>
                      <td className={`${TH} text-right text-gray-300`}>{fmt(t.entry_price)}</td>
                      <td className={`${TH} text-right text-red-400/70`}>{fmt(t.stop_price)}</td>
                      <td className={`${TH} text-right text-emerald-400/70`}>{fmt(t.target_price)}</td>
                      <td className={`${TH} text-right text-gray-500 text-xs`}>{t.scan_date}</td>
                      <td className="py-1.5 text-right text-gray-500 text-xs">{t.expires_on}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
