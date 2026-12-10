/**
 * Market monitor: universe breadth (with 30 sessions of % above the 50d /
 * 200d), index ETFs, futures, vol / rates / dollar, and sectors ranked by
 * the day's move. Click an ETF row to follow it; futures and cash indexes
 * aren't chartable here, so they don't publish. A sector row also opens its
 * top holdings (issuer file, src/jack/holdings.ts) with each name's move and
 * contribution; click a holding to follow it.
 */
import { Fragment, useState } from 'react';
import { jackApi, type BreadthPoint, type EtfHoldings, type MacroStrip, type MarketData, type MonitorQuote } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtPct, fmtPrice, signedVol, skewColor, stressColor } from '../format';
import type { PanelProps } from './types';

const PHASE: Record<MarketData['phase'], string> = { pre: 'pre-market', rth: 'regular session', post: 'after hours', closed: 'closed' };

function Spark({ points }: { points: BreadthPoint[] }) {
  const W = 220, H = 34;
  const line = (get: (p: BreadthPoint) => number | null) => {
    const pts = points.map((p, i) => [i, get(p)] as const).filter((x): x is readonly [number, number] => x[1] !== null);
    if (pts.length < 2) return '';
    const step = W / Math.max(points.length - 1, 1);
    return pts.map(([i, v]) => `${(i * step).toFixed(1)},${(H - (v / 100) * H).toFixed(1)}`).join(' ');
  };
  const last = points[points.length - 1];
  return (
    <div className="flex items-center gap-2">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-[220px] h-[34px] shrink-0" preserveAspectRatio="none">
        <line x1="0" x2={W} y1={H / 2} y2={H / 2} className="stroke-zinc-800" strokeDasharray="3 3" />
        <polyline points={line((p) => p.above200)} fill="none" className="stroke-sky-400/80" strokeWidth="1.4" />
        <polyline points={line((p) => p.above50)} fill="none" className="stroke-amber-300" strokeWidth="1.4" />
      </svg>
      <div className="text-[10.5px] leading-[14px] text-zinc-500 whitespace-nowrap">
        <div><span className="text-amber-300">━</span> &gt;50d {last?.above50 ?? DASH}%</div>
        <div><span className="text-sky-400/80">━</span> &gt;200d {last?.above200 ?? DASH}%</div>
        <div className="text-zinc-600">{points.length} sessions · 50% dashed</div>
      </div>
    </div>
  );
}

function pctColor(v: number | null, good = 50): string {
  if (v === null) return 'text-zinc-500';
  return v >= good + 10 ? 'text-emerald-400' : v <= good - 10 ? 'text-red-400' : 'text-zinc-200';
}

function QuoteRow({ q, publish, bar, expanded, onToggle }: {
  q: MonitorQuote;
  publish: (s: string) => void;
  bar?: number;
  /** Sector rows: whether its holdings are showing (undefined = not expandable). */
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const clickable = q.kind === 'equity';
  const isYield = q.kind === 'yield';
  // VIX up is risk-off: invert its color.
  const chg = isYield ? q.changeBp : q.changePct;
  const color = q.symbol === '$VIX.X' ? chgColor(chg === null ? null : -chg) : chgColor(chg);
  return (
    <tr
      onMouseDown={() => { if (clickable) publish(q.symbol); onToggle?.(); }}
      className={`${clickable ? 'cursor-pointer hover:bg-zinc-800/50' : ''} ${expanded ? 'bg-zinc-800/40' : ''}`}
      title={q.prevClose !== null ? `prev ${isYield ? `${q.prevClose.toFixed(3)}%` : fmtPrice(q.prevClose)}` : 'no quote'}
    >
      <td className="pl-1.5 pr-1 py-[2px] text-zinc-100 font-semibold whitespace-nowrap">
        {expanded !== undefined && <span className="text-zinc-500 font-normal mr-1">{expanded ? '▾' : '▸'}</span>}
        {q.symbol.replace(/^[$@]/, '').replace(/\.X$/, '')}
      </td>
      <td className="pr-2 py-[2px] text-zinc-500 font-sans text-[11px] whitespace-nowrap overflow-hidden text-ellipsis max-w-[110px]">{q.label}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-200 whitespace-nowrap">{q.last === null ? DASH : isYield ? `${q.last.toFixed(2)}%` : fmtPrice(q.last)}</td>
      <td className={`pr-1.5 py-[2px] text-right whitespace-nowrap ${color}`}>
        {isYield ? (q.changeBp === null ? DASH : `${q.changeBp > 0 ? '+' : ''}${q.changeBp.toFixed(1)}bp`) : fmtPct(q.changePct, 2)}
      </td>
      {bar !== undefined && (
        <td className="pr-1.5 py-[2px] w-[60px]">
          <div className="relative h-[8px] bg-zinc-900">
            {q.changePct !== null && (
              <div
                className={`absolute top-0 h-full ${q.changePct >= 0 ? 'bg-emerald-500/60 left-1/2' : 'bg-red-500/60 right-1/2'}`}
                style={{ width: `${Math.min(50, (Math.abs(q.changePct) / (bar || 1)) * 50)}%` }}
              />
            )}
          </div>
        </td>
      )}
    </tr>
  );
}

/** A sector ETF's top holdings: weight, today's move, and the points each adds to the fund's move. */
function SectorHoldings({ etf, etfChg, publish }: { etf: string; etfChg: number | null; publish: (s: string) => void }) {
  const h = usePoll<EtfHoldings>(`holdings:${etf}`, () => jackApi<EtfHoldings>(`/holdings/${etf}`), 30_000);
  const d = h.data;
  const box = 'px-1.5 py-1 text-[10.5px] bg-zinc-950/60 border-l-2 border-zinc-700';
  if (!d) return <div className={`${box} text-zinc-600`}>{h.error ?? 'loading holdings…'}</div>;
  if (!d.available) return <div className={`${box} text-zinc-500`}>no holdings: {d.error}</div>;
  const topContrib = d.holdings.reduce((s, r) => s + (r.contrib ?? 0), 0);
  const haveMoves = d.holdings.some((r) => r.contrib !== null);
  const maxContrib = Math.max(0.01, ...d.holdings.map((r) => Math.abs(r.contrib ?? 0)));
  const asOf = d.asOf ? new Date(`${d.asOf}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : null;
  return (
    <div className="bg-zinc-950/60 border-l-2 border-zinc-700">
      <div className="px-1.5 pt-1 text-[10px] text-zinc-500 flex justify-between gap-2">
        <span title={`${d.count} names in the fund. Points: weight × today's move, summed over the names shown, against the fund's move.`}>
          TOP {d.holdings.length} · {d.shownWeight.toFixed(0)}% OF {etf}
          {haveMoves && <> · <span className={chgColor(topContrib)}>{topContrib > 0 ? '+' : ''}{topContrib.toFixed(2)}</span> pts of its {fmtPct(etfChg, 2)}</>}
        </span>
        <span className="whitespace-nowrap">{d.source}{asOf ? ` · ${asOf}` : ''}</span>
      </div>
      <table className="w-full border-collapse"><tbody>
        {d.holdings.map((r) => (
          <tr
            key={r.symbol}
            onMouseDown={() => publish(r.symbol)}
            className="cursor-pointer hover:bg-zinc-800/50"
            title={`${r.name} · ${fmtPrice(r.last)}${r.contrib !== null ? ` · ${r.contrib > 0 ? '+' : ''}${r.contrib.toFixed(3)} pts of the fund's move` : ''}`}
          >
            <td className="pl-3 pr-1 py-[1px] text-zinc-200 whitespace-nowrap">{r.symbol}</td>
            <td className="pr-2 py-[1px] text-zinc-500 font-sans text-[10.5px] whitespace-nowrap overflow-hidden text-ellipsis max-w-[110px]">{r.name}</td>
            <td className="pr-2 py-[1px] text-right text-zinc-400 whitespace-nowrap">{r.weight.toFixed(1)}%</td>
            <td className={`pr-2 py-[1px] text-right whitespace-nowrap ${chgColor(r.changePct)}`}>{fmtPct(r.changePct, 2)}</td>
            <td className="pr-1.5 py-[1px] w-[60px]">
              <div className="relative h-[6px] bg-zinc-900">
                {r.contrib !== null && (
                  <div
                    className={`absolute top-0 h-full ${r.contrib >= 0 ? 'bg-emerald-500/50 left-1/2' : 'bg-red-500/50 right-1/2'}`}
                    style={{ width: `${Math.min(50, (Math.abs(r.contrib) / maxContrib) * 50)}%` }}
                  />
                )}
              </div>
            </td>
          </tr>
        ))}
      </tbody></table>
      {d.error && <div className="px-1.5 pb-1 text-[10px] text-amber-300/80">{d.error}</div>}
    </div>
  );
}

/** The Factor Monitor's headline regime and the Vol monitor's readings. The Macro tab has the detail. */
function MacroBlock({ m }: { m: MacroStrip }) {
  const r = m.regime, v = m.vol;
  if (!r && !v) return null;
  return (
    <>
      <div className="px-1.5 pt-1.5 text-[10px] tracking-[0.15em] text-zinc-500">MACRO</div>
      <div className="px-1.5 pb-1 leading-[18px] text-zinc-500">
        {r && (
          <div title={r.tagline}>
            <span className="text-zinc-100">{r.name}</span> {Math.round(r.probability * 100)}%
            {r.quality && <span> · {r.quality} ({r.confirming}/{r.available})</span>}
            {r.next && <span className="text-zinc-600"> · next {r.next.name} {Math.round(r.next.probability * 100)}%</span>}
          </div>
        )}
        {v && (
          <div>
            VIX <span className="text-zinc-200">{v.vix?.toFixed(2) ?? DASH}</span>
            {v.vixPct1y !== null && <span className="text-zinc-600" title="Where VIX sits in the trailing year of closes"> ({Math.round(v.vixPct1y * 100)}th pctile)</span>}
            {' '}· <span title="At or over 1 = backwardated, acute stress">/VIX3M <span className={stressColor(v.vixVix3m)}>{v.vixVix3m?.toFixed(2) ?? DASH}</span></span>
            {' '}· VVIX <span className="text-zinc-300">{v.vvix?.toFixed(0) ?? DASH}</span>
            {' '}· <span title="VIX 25-delta risk reversal at 30 days. At or under 0 = puts over calls, the market betting fear has peaked.">skew <span className={skewColor(v.rr25)}>{signedVol(v.rr25)}</span></span>
          </div>
        )}
      </div>
    </>
  );
}

export default function MarketPanel({ publish }: PanelProps) {
  const m = usePoll<MarketData>('market', () => jackApi<MarketData>('/market'), 30_000);
  const macro = usePoll<MacroStrip>('macro', () => jackApi<MacroStrip>('/macro'), 60_000);
  const [openSector, setOpenSector] = useState<string | null>(null);
  const d = m.data;
  if (m.error && !d) return <div className="p-2 text-red-300">{m.error}</div>;
  if (!d) return <div className="p-2 text-zinc-600">loading…</div>;
  const b = d.breadth;
  const sectors = d.groups.find((g) => g.id === 'sectors');
  const sortedSectors = sectors ? [...sectors.quotes].sort((x, y) => (y.changePct ?? -1e9) - (x.changePct ?? -1e9)) : [];
  const maxMove = Math.max(0.5, ...sortedSectors.map((q) => Math.abs(q.changePct ?? 0)));

  return (
    <div className="h-full min-h-0 overflow-auto font-mono text-[11.5px] leading-[16px]">
      <div className="px-1.5 py-1 text-[10.5px] text-zinc-500 border-b border-zinc-900 flex gap-2">
        <span className={d.phase === 'rth' ? 'text-emerald-400' : d.phase === 'closed' ? 'text-zinc-500' : 'text-amber-300'}>{PHASE[d.phase]}</span>
        {d.quotesAt && <span>quotes {new Date(d.quotesAt).toLocaleTimeString('en-US', { hour12: false })}</span>}
        {d.error && <span className="text-red-300">{d.error}</span>}
      </div>

      {macro.data && <MacroBlock m={macro.data} />}

      <div className="px-1.5 pt-1.5 text-[10px] tracking-[0.15em] text-zinc-500">BREADTH · {b.names} NAMES</div>
      <div className="px-1.5 pb-1 leading-[18px]">
        <div>
          <span className="text-emerald-400">▲{b.advancers}</span> <span className="text-red-400">▼{b.decliners}</span>
          <span className="text-zinc-500 ml-2">median</span> <span className={chgColor(b.medianChg)}>{fmtPct(b.medianChg, 2)}</span>
        </div>
        <div className="text-zinc-500">
          &gt;20d <span className={pctColor(b.above20)}>{b.above20 ?? DASH}%</span>
          {'  '}&gt;50d <span className={pctColor(b.above50)}>{b.above50 ?? DASH}%</span>
          {'  '}&gt;200d <span className={pctColor(b.above200)}>{b.above200 ?? DASH}%</span>
          {'  '}AT↑ <span className={pctColor(b.atUp)}>{b.atUp ?? DASH}%</span>
        </div>
        <div className="text-zinc-500" title="within 1% of the 52-week high / low">
          near 52w high <span className="text-emerald-400">{b.nearHighs}</span> · low <span className="text-red-400">{b.nearLows}</span>
        </div>
        {d.history.length > 1 && <div className="pt-1"><Spark points={d.history} /></div>}
      </div>

      {d.groups.filter((g) => g.id !== 'sectors').map((g) => (
        <div key={g.id}>
          <div className="px-1.5 pt-1.5 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500 border-t border-zinc-900">{g.label.toUpperCase()}</div>
          <table className="w-full border-collapse"><tbody>
            {g.quotes.map((q) => <QuoteRow key={q.symbol} q={q} publish={publish} />)}
          </tbody></table>
        </div>
      ))}

      {sectors && (
        <div>
          <div className="px-1.5 pt-1.5 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500 border-t border-zinc-900">SECTORS · BY MOVE</div>
          <table className="w-full border-collapse"><tbody>
            {sortedSectors.map((q) => (
              <Fragment key={q.symbol}>
                <QuoteRow
                  q={q}
                  publish={publish}
                  bar={maxMove}
                  expanded={openSector === q.symbol}
                  onToggle={() => setOpenSector((s) => (s === q.symbol ? null : q.symbol))}
                />
                {openSector === q.symbol && (
                  <tr><td colSpan={5} className="p-0"><SectorHoldings etf={q.symbol} etfChg={q.changePct} publish={publish} /></td></tr>
                )}
              </Fragment>
            ))}
          </tbody></table>
        </div>
      )}
      {d.errors.length > 0 && <div className="px-1.5 py-1 text-[10.5px] text-zinc-600">unavailable: {d.errors.join(' · ')}</div>}
    </div>
  );
}
