/** JACK's bottom status line: the macro strip, data freshness, coverage, pipeline, broker link. */
import type { ReactNode } from 'react';
import { jackApi, type JackStatus, type MacroStrip } from './api';
import { signedVol, skewColor, stressColor } from './format';
import { usePoll } from './hooks';

const hms = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('en-US', { hour12: false }) : '—');

function Macro({ m, sep }: { m: MacroStrip; sep: ReactNode }) {
  const r = m.regime, v = m.vol;
  return (
    <>
      {r && (
        <>
          {sep}
          <span title={`${r.tagline}\n${r.confirming} of ${r.available} indicators confirm · readings through ${r.asOf ?? '—'}${r.next ? `\nNext: ${r.next.name} ${Math.round(r.next.probability * 100)}%` : ''}`}>
            <span className="text-zinc-200">{r.name}</span> {Math.round(r.probability * 100)}%{r.quality ? ` ${r.quality}` : ''}
          </span>
        </>
      )}
      {v && (
        <>
          {sep}
          <span title="VIX, its ratio to VIX3M (at or over 1 = backwardated), VVIX, and the VIX 25-delta risk reversal at 30 days (at or under 0 = puts over calls). From the Vol monitor, refreshed every 5 minutes in session.">
            VIX <span className="text-zinc-200">{v.vix?.toFixed(1) ?? '—'}</span>
            {' '}· /3M <span className={stressColor(v.vixVix3m)}>{v.vixVix3m?.toFixed(2) ?? '—'}</span>
            {' '}· VVIX <span className="text-zinc-300">{v.vvix?.toFixed(0) ?? '—'}</span>
            {' '}· skew <span className={skewColor(v.rr25)}>{signedVol(v.rr25)}</span>
          </span>
        </>
      )}
    </>
  );
}

export default function StatusBar({ status, error }: { status: JackStatus | null; error: string | null }) {
  const macro = usePoll<MacroStrip>('macro', () => jackApi<MacroStrip>('/macro'), 60_000);
  const s = status;
  const p = s?.pipeline;
  const sep = <span className="text-zinc-700 mx-1.5">·</span>;
  return (
    <div className="h-[20px] shrink-0 flex items-center px-2 border-t border-zinc-800 bg-zinc-950 text-[11px] font-mono text-zinc-500 whitespace-nowrap overflow-hidden">
      <span className="text-zinc-300">JACK</span>
      {macro.data && <Macro m={macro.data} sep={sep} />}
      {error && <>{sep}<span className="text-red-400">{error}</span></>}
      {s && (
        <>
          {sep}<span title="Universe quote poller">quotes {s.quotes.count} · {hms(s.quotes.lastPollAt)} ({s.quotes.polling ? s.quotes.phase : 'idle'})</span>
          {s.quotes.error && <span className="text-red-400 ml-1">{s.quotes.error}</span>}
          {sep}<span>{s.tracked} tracked</span>
          {sep}<span>{s.withBars} with bars (through {s.barLatest ?? '—'})</span>
          {sep}<span>{s.events.toLocaleString()} events</span>
          {sep}<span title={s.lastRun?.detail ?? ''}>last detect {s.lastDetect ?? '—'}</span>
          {p?.running && <>{sep}<span className="text-amber-300">pipeline {p.phase}{p.total ? ` ${p.done}/${p.total}` : ''} {p.detail}</span></>}
          {!p?.running && s.lastRun?.status === 'error' && <>{sep}<span className="text-red-400" title={s.lastRun.detail ?? ''}>last run failed</span></>}
          {sep}<span title="AI brief spend vs caps (type `spend` / `cap` in the console)">spend ${s.spend.todayUsd.toFixed(3)}/{s.spend.dailyCap === null ? '∞' : s.spend.dailyCap.toFixed(2)} today · ${s.spend.monthUsd.toFixed(2)}/{s.spend.monthlyCap === null ? '∞' : s.spend.monthlyCap.toFixed(2)} month · {s.spend.callsToday} calls</span>
          {sep}<span>LLM: <span className={s.spend.apiKey ? 'text-emerald-400' : 'text-red-400'}>{s.spend.apiKey ? 'on' : 'off'}</span></span>
          {!s.secDocuments && <>{sep}<span className="text-amber-400/80" title={'Add SEC_USER_AGENT="Your Name you@example.com" to .env so the filing viewer can download documents'}>SEC docs: set SEC_USER_AGENT</span></>}
          <span className="ml-auto pl-3">
            TradeStation <span className={s.tsAuthed ? 'text-emerald-400' : 'text-red-400'}>● {s.tsAuthed ? 'live' : 'not authorized'}</span>
          </span>
        </>
      )}
    </div>
  );
}
