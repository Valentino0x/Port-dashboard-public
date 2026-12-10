/**
 * Profile: everything JACK knows about the linked symbol on one screen —
 * identity, the next earnings report and past reactions, returns, trend and
 * volatility stats, relative strength, the screens and lists it belongs to.
 * Offers to track an untracked symbol.
 */
import { useState } from 'react';
import { jackApi, jackPost, type EarningsView, type ListInfo, type SymbolHeader } from '../api';
import { refreshJack, usePoll } from '../hooks';
import { chgColor, DASH, fmtCompact, fmtNum, fmtPct, fmtPrice, heatColor, rsiColor } from '../format';
import type { PanelProps } from './types';

function Stat({ label, value, cls, title }: { label: string; value: string; cls?: string; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 py-[1px]" title={title}>
      <span className="text-zinc-500">{label}</span>
      <span className={`tabular-nums ${cls ?? 'text-zinc-200'}`}>{value}</span>
    </div>
  );
}

const TIME_TEXT: Record<string, string> = { bmo: 'before the open', amc: 'after the close' };
const wd = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', timeZone: 'UTC' });

/** Next report, the average reaction, and the last few reactions (gap + day move vs the prior close). */
function EarningsBlock({ symbol }: { symbol: string }) {
  const er = usePoll<EarningsView>(`earnings:${symbol}`, () => jackApi<EarningsView>(`/earnings/${encodeURIComponent(symbol)}`), 300_000);
  const v = er.data && er.data.symbol === symbol ? er.data : null;
  if (!v) return er.error ? <div className="mt-2 text-[11px] text-red-300">earnings: {er.error}</div> : null;
  const n = v.next;
  return (
    <div className="mt-2">
      <div className="text-[10.5px] uppercase tracking-wider text-zinc-600 mb-0.5">Earnings</div>
      {n ? (
        <div className="font-sans text-[12px] leading-[16px]">
          <span className={n.days <= 3 ? 'text-amber-300 font-semibold' : n.days <= 7 ? 'text-amber-400/90' : 'text-zinc-200'}>
            {wd(n.date)} {n.time ? TIME_TEXT[n.time] : '(time not supplied)'}
          </span>
          <span className="text-zinc-500"> · {n.days === 0 ? 'today' : `${n.days}d`}</span>
          {n.epsForecast !== null && <span className="text-zinc-500"> · EPS est {n.epsForecast}</span>}
          {n.fiscalQuarter && <span className="text-zinc-600"> · FQ {n.fiscalQuarter}</span>}
          {n.source === 'manual' && <span className="text-zinc-600" title="From data/earnings.json"> · manual</span>}
        </div>
      ) : (
        <div className="font-sans text-[11.5px] text-zinc-500">
          {v.coverage.days ? 'no upcoming report on the calendar' : 'the earnings calendar has not been fetched yet (the backend pulls it in the background)'}
        </div>
      )}
      {v.avgMove.mean !== null && (
        <div className="font-sans text-[11.5px] text-zinc-400" title="Mean absolute close-to-close move on the session that reacted to each report">
          avg reaction <span className="text-zinc-200 tabular-nums">±{v.avgMove.mean.toFixed(1)}%</span> over the last {v.avgMove.n}
        </div>
      )}
      {v.reactions.length > 0 && (
        <table className="mt-1 w-full border-collapse text-[11px] tabular-nums">
          <thead>
            <tr className="text-zinc-600 text-[10px]">
              <th className="text-left font-normal">report</th>
              <th className="text-right font-normal" title="Actual EPS vs consensus">EPS</th>
              <th className="text-right font-normal">surp</th>
              <th className="text-right font-normal" title="Open vs the prior close">gap</th>
              <th className="text-right font-normal" title="Close vs the prior close">day</th>
            </tr>
          </thead>
          <tbody>
            {v.reactions.slice(0, 6).map((x) => (
              <tr key={x.date} title={`reaction session ${x.session}${x.inferred ? ' (report time not supplied — picked the session that gapped more)' : ''}`}>
                <td className="text-zinc-400 whitespace-nowrap">{x.date.slice(2)} <span className="text-zinc-600">{x.time ?? '?'}</span></td>
                <td className="text-right text-zinc-300">{x.epsActual !== null ? `${x.epsActual}` : DASH}<span className="text-zinc-600">{x.epsForecast !== null ? `/${x.epsForecast}` : ''}</span></td>
                <td className={`text-right ${chgColor(x.surprisePct)}`}>{x.surprisePct !== null ? fmtPct(x.surprisePct, 0) : DASH}</td>
                <td className={`text-right ${chgColor(x.gapPct)}`}>{fmtPct(x.gapPct)}</td>
                <td className={`text-right ${chgColor(x.movePct)}`}>{fmtPct(x.movePct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function ProfilePanel({ symbol }: PanelProps) {
  const head = usePoll<SymbolHeader>(symbol ? `symbol:${symbol}` : null, () => jackApi<SymbolHeader>(`/symbol/${encodeURIComponent(symbol!)}`), 30_000);
  const lists = usePoll('lists', () => jackApi<ListInfo[]>('/lists'), 120_000);
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  if (!symbol) return <div className="p-3 text-zinc-500 text-sm">pick a symbol</div>;
  const h = head.data && head.data.symbol === symbol ? head.data : null;
  if (!h) return <div className="p-3 text-zinc-600 text-sm">{head.error ?? `loading ${symbol}…`}</div>;
  const r = h.row;
  const desc = new Map((lists.data ?? []).map((l) => [l.label, l.description]));

  const track = async () => {
    setAdding(true);
    setMsg(null);
    try {
      const res = await jackPost<{ added: string[]; failed: string[] }>('/tickers', { text: symbol });
      setMsg(res.failed.length ? `added, but bars failed for ${res.failed.join(', ')}` : res.added.length ? 'tracking' : 'already tracked');
      refreshJack();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="h-full min-h-0 overflow-auto px-2.5 py-2 text-[12px] font-mono">
      <div className="flex items-baseline gap-2">
        <span className="text-[15px] font-bold text-zinc-100">{h.symbol}</span>
        <span className="text-zinc-100 tabular-nums">{fmtPrice(h.last)}</span>
        <span className={`tabular-nums ${chgColor(h.changePct)}`}>{fmtPct(h.changePct, 2)}</span>
        {!h.tracked && (
          <button disabled={adding} onClick={() => void track()} className="ml-auto text-[11px] px-1.5 h-[20px] border border-amber-500/50 text-amber-300 rounded-sm hover:bg-amber-500/10 disabled:opacity-50">
            {adding ? 'adding…' : '+ track'}
          </button>
        )}
      </div>
      <div className="font-sans text-zinc-300 text-[12.5px] mt-0.5">{h.name ?? DASH}</div>
      <div className="font-sans text-zinc-500 text-[12px]">
        {[h.sector, h.industry].filter(Boolean).join(' · ') || DASH}
        {h.mcap ? ` · ${fmtCompact(h.mcap, '$')} mkt cap` : ''}
      </div>
      {msg && <div className="text-[11px] text-amber-300 mt-1">{msg}</div>}

      {(h.setups ?? []).length > 0 && (
        <div className="mt-2 space-y-0.5">
          <div className="text-[10.5px] uppercase tracking-wider text-zinc-600">Your setups</div>
          {h.setups.map((s) => (
            <div key={s.tag} className="flex gap-1.5 font-sans text-[11.5px] leading-[15px]">
              <span className={`shrink-0 px-1 rounded-sm font-mono text-[10.5px] ${s.source === 'shadow' ? 'bg-violet-500/20 text-violet-300' : s.source === 'doji' ? 'bg-sky-500/15 text-sky-300' : 'bg-amber-500/15 text-amber-300'}`}>{s.tag}</span>
              <span className="text-zinc-400">{s.detail}</span>
            </div>
          ))}
        </div>
      )}

      {(h.screens.length > 0 || h.lists.length > 0) && (
        <div className="flex flex-wrap gap-1 mt-2">
          {h.screens.map((s) => (
            <span key={s} title={desc.get(s)} className="px-1.5 py-[1px] rounded-sm bg-emerald-500/15 text-emerald-300 text-[11px]">{s}</span>
          ))}
          {h.lists.map((l) => (
            <span key={l} className="px-1.5 py-[1px] rounded-sm bg-sky-500/15 text-sky-300 text-[11px]">{l}</span>
          ))}
        </div>
      )}

      <EarningsBlock symbol={symbol} />

      {r && (
        <div className="grid grid-cols-2 gap-x-5 mt-2.5">
          <div>
            <div className="text-[10.5px] uppercase tracking-wider text-zinc-600 mb-0.5">Returns</div>
            <Stat label="1D" value={fmtPct(r.chg1d, 2)} cls={chgColor(r.chg1d)} />
            <Stat label="1W" value={fmtPct(r.chg1w)} cls={chgColor(r.chg1w)} />
            <Stat label="1M" value={fmtPct(r.chg1m)} cls={chgColor(r.chg1m)} />
            <Stat label="3M" value={fmtPct(r.chg3m)} cls={chgColor(r.chg3m)} />
            <Stat label="6M" value={fmtPct(r.chg6m)} cls={chgColor(r.chg6m)} />
            <Stat label="YTD" value={fmtPct(r.ytd)} cls={chgColor(r.ytd)} />
            <div className="text-[10.5px] uppercase tracking-wider text-zinc-600 mt-2 mb-0.5">vs SPY</div>
            <Stat label="RS 1M" value={fmtPct(r.rs1m)} cls={chgColor(r.rs1m)} />
            <Stat label="RS 3M" value={fmtPct(r.rs3m)} cls={chgColor(r.rs3m)} />
            <Stat label="RS 6M" value={fmtPct(r.rs6m)} cls={chgColor(r.rs6m)} />
            <Stat label="RS rank 1M/3M/6M" value={`${r.rsRank1m ?? DASH}/${r.rsRank3m ?? DASH}/${r.rsRank ?? DASH}`} title="Percentile across the tracked universe" />
          </div>
          <div>
            <div className="text-[10.5px] uppercase tracking-wider text-zinc-600 mb-0.5">Trend</div>
            <Stat label="vs SMA 20" value={fmtPct(r.distSma20)} cls={chgColor(r.distSma20)} />
            <Stat label="vs SMA 50" value={fmtPct(r.distSma50)} cls={chgColor(r.distSma50)} />
            <Stat label="vs SMA 200" value={fmtPct(r.distSma200)} cls={chgColor(r.distSma200)} />
            <Stat label="52w high" value={fmtPct(r.distHigh52)} cls={chgColor(r.distHigh52)} />
            <Stat label="52w low" value={fmtPct(r.distLow52)} cls={chgColor(r.distLow52)} />
            <Stat label="AlphaTrend" value={r.atRegime === 1 ? `up ${fmtPrice(r.atLine)}` : r.atRegime === -1 ? `down ${fmtPrice(r.atLine)}` : DASH} cls={r.atRegime === 1 ? 'text-emerald-300' : r.atRegime === -1 ? 'text-red-300' : 'text-zinc-400'} />
            <div className="text-[10.5px] uppercase tracking-wider text-zinc-600 mt-2 mb-0.5">Activity</div>
            <Stat label="RSI 14" value={fmtNum(r.rsi14, 1)} cls={rsiColor(r.rsi14)} />
            <Stat label="ATR %" value={fmtNum(r.atrPct, 2)} />
            <Stat label="RVol" value={fmtNum(r.rvol, 2)} cls={(r.rvol ?? 0) >= 2 ? 'text-amber-300' : 'text-zinc-200'} />
            <Stat label="Avg $ vol" value={fmtCompact(r.dollarVol, '$')} />
            <Stat label="Heat" value={r.heat ? r.heat.toFixed(1) : '0'} cls={heatColor(r.heat)} />
          </div>
        </div>
      )}
      {r && <div className="mt-2 text-[10.5px] text-zinc-600">bars through {r.barDate}{r.live ? ' (live)' : ''} · {r.bars} sessions loaded</div>}
    </div>
  );
}
