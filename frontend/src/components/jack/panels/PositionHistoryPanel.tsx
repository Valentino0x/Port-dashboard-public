/**
 * Your position in the linked symbol and your real record trading it.
 *  - Now: each live position (equity or options on it) with stop, risk if
 *    stopped, R now, days held and target — straight from the risk engine.
 *  - History: every closed round trip in the name (options included) over
 *    three years — win rate, dollar expectancy, R where a journal risk was
 *    set, the current run, best / worst — and the most recent trips with
 *    setup, grade and journal note.
 * The question it answers: "what is my edge in this name, and am I sized
 * and stopped the way I mean to be?"
 */
import type { ReactNode } from 'react';
import { jackApi, type PositionHeat, type PositionView, type RecentTrip } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtPct, fmtPrice } from '../format';
import type { PanelProps } from './types';

const usd = (v: number | null | undefined, signed = true) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return DASH;
  const s = `$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
  return v < 0 ? `−${s}` : signed && v > 0 ? `+${s}` : s;
};
const r1 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? DASH : `${v >= 0 ? '+' : ''}${v.toFixed(1)}R`);
const H = ({ children }: { children: ReactNode }) => (
  <div className="text-[10px] tracking-[0.15em] text-zinc-500 pt-2 pb-0.5">{children}</div>
);

function PositionBlock({ p }: { p: PositionHeat }) {
  const desc = p.assetType === 'option' ? p.symbol : `${p.side} ${p.quantity.toLocaleString('en-US')}`;
  return (
    <div className="py-1 border-b border-zinc-900 last:border-0">
      <div className="flex flex-wrap gap-x-2 items-baseline">
        <span className="text-zinc-500">{p.accountTag}</span>
        <span className="text-zinc-100">{desc}</span>
        <span className="text-zinc-500">@ {fmtPrice(p.averageCost)}</span>
        <span className="text-zinc-300">last {fmtPrice(p.currentPrice)}</span>
        <span className={chgColor(p.openPnL)}>{usd(p.openPnL)}</span>
        {p.rNow !== null && <span className={chgColor(p.rNow)}>{r1(p.rNow)}</span>}
      </div>
      <div className="text-zinc-400 font-sans text-[11.5px] leading-[15px]">
        {p.stop !== null
          ? <>stop <span className="text-zinc-200 font-mono">{fmtPrice(p.stop)}</span> <span className="text-zinc-600">({p.stopSource})</span> · risk if stopped <span className={p.riskIfStopped !== null && p.riskIfStopped > 0 ? 'text-red-300' : 'text-emerald-300'}>{usd(p.riskIfStopped ? -p.riskIfStopped : p.riskIfStopped)}</span>{p.riskPct !== null && <span className="text-zinc-600"> ({p.riskPct.toFixed(2)}% NAV)</span>}</>
          : <span className="text-amber-300">no stop — risk unbounded until one is set</span>}
        {p.daysHeld !== null && <> · {p.daysHeld}{p.daysHeldApprox ? '+' : ''}d held</>}
        {p.target !== null && <> · target {fmtPrice(p.target)}{p.rToTarget !== null && <span className="text-zinc-500"> ({p.rToTarget.toFixed(1)}R to go)</span>}</>}
        {p.breaches.length > 0 && <span className="text-red-300"> · breach: {p.breaches.join(', ')}</span>}
      </div>
    </div>
  );
}

function TripRow({ t }: { t: RecentTrip }) {
  return (
    <tr className="align-top" title={t.note ?? undefined}>
      <td className="pr-2 py-[2px] text-zinc-500 whitespace-nowrap">{t.closeDate.slice(2)}</td>
      <td className="pr-2 py-[2px] text-zinc-500 whitespace-nowrap">{t.accountTag}</td>
      <td className="pr-2 py-[2px] text-zinc-400 whitespace-nowrap">{t.assetType === 'option' ? 'opt' : t.assetType === 'equity' ? 'eq' : t.assetType}</td>
      <td className={`pr-2 py-[2px] text-right whitespace-nowrap ${chgColor(t.pnl)}`}>{usd(t.pnl)}</td>
      <td className={`pr-2 py-[2px] text-right whitespace-nowrap ${chgColor(t.rMultiple ?? t.pnlPct)}`}>{t.rMultiple !== null ? r1(t.rMultiple) : fmtPct(t.pnlPct, 1)}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-500 whitespace-nowrap">{t.daysHeld}d</td>
      <td className="py-[2px] text-zinc-400 font-sans text-[11px] truncate max-w-[180px]">
        {[t.setup, t.grade].filter(Boolean).join(' · ')}{t.note ? <span className="text-zinc-600"> — {t.note}</span> : null}
      </td>
    </tr>
  );
}

export default function PositionHistoryPanel({ symbol }: PanelProps) {
  const v = usePoll<PositionView>(
    symbol ? `position:${symbol}` : null,
    () => jackApi<PositionView>(`/position/${encodeURIComponent(symbol!)}`),
    30_000,
  );
  if (!symbol) return <div className="p-3 text-zinc-500 text-sm">pick a symbol</div>;
  const d = v.data && v.data.symbol === symbol ? v.data : null;
  if (v.error && !d) return <div className="p-2 text-red-300">{v.error}</div>;
  if (!d) return <div className="p-2 text-zinc-600">loading {symbol}…</div>;
  const s = d.history;
  const streak = s.streak === 0 ? null : s.streak > 0
    ? <span className="text-emerald-400">{s.streak} winner{s.streak > 1 ? 's' : ''} in a row</span>
    : <span className="text-red-400">{-s.streak} loser{s.streak < -1 ? 's' : ''} in a row</span>;

  return (
    <div className="h-full min-h-0 overflow-auto px-2 py-1 font-mono text-[11.5px] leading-[16px]">
      <H>NOW · {d.symbol}</H>
      {d.positions.length === 0
        ? <div className="text-zinc-500">flat — no open position</div>
        : d.positions.map((p) => <PositionBlock key={p.id} p={p} />)}

      <H>YOUR RECORD IN {d.symbol} · {s.trips} ROUND TRIP{s.trips === 1 ? '' : 'S'} (3Y, OPTIONS INCLUDED)</H>
      {s.trips === 0 ? <div className="text-zinc-500">never traded</div> : (
        <div className="font-sans text-[12px] text-zinc-300 leading-[17px]">
          <div>
            win <span className="font-mono text-zinc-100">{s.winRate !== null ? `${Math.round(s.winRate * 100)}%` : DASH}</span>
            <span className="text-zinc-500"> ({s.wins}W / {s.losses}L)</span>
            {' · '}expectancy <span className={`font-mono ${chgColor(s.avgPnl)}`}>{usd(s.avgPnl)}</span>/trip
            {' · '}total <span className={`font-mono ${chgColor(s.totalPnl)}`}>{usd(s.totalPnl)}</span>
          </div>
          <div className="text-zinc-400">
            avg win <span className="font-mono text-emerald-300">{usd(s.avgWin)}</span>
            {' · '}avg loss <span className="font-mono text-red-300">{usd(s.avgLoss)}</span>
            {' · '}best {usd(s.best)} · worst {usd(s.worst)}
          </div>
          <div className="text-zinc-400">
            {s.rTrips > 0 ? <>avg <span className={`font-mono ${chgColor(s.avgR)}`}>{r1(s.avgR)}</span> over {s.rTrips} journaled</> : <span className="text-zinc-600">no journaled risk yet — log initial risk in Trades to get R</span>}
            {s.avgDaysHeld !== null && <> · avg hold {s.avgDaysHeld.toFixed(1)}d</>}
            {streak && <> · {streak}</>}
          </div>
        </div>
      )}

      {d.recent.length > 0 && (
        <>
          <H>RECENT</H>
          <table className="w-full border-collapse"><tbody>
            {d.recent.map((t, i) => <TripRow key={`${t.closeDate}-${t.symbol}-${i}`} t={t} />)}
          </tbody></table>
        </>
      )}

      {d.note && (
        <>
          <H>YOUR NOTE</H>
          <div className="font-sans text-[12px] text-zinc-300 whitespace-pre-wrap">{d.note.note}</div>
        </>
      )}
    </div>
  );
}
