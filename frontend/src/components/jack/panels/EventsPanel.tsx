/**
 * Events, four ways:
 *  - sym: every detector hit for the linked symbol.
 *  - top: the session digest — one scored row per symbol (rarity-weighted,
 *    whipsaw crosses discounted), your positions first. The default way to
 *    read the universe; the raw feed is ~140 events a session.
 *  - all: the raw feed across every tracked ticker.
 *  - study: what each event type did next, measured over the bar history.
 * Clicking a row in top/all publishes its symbol.
 */
import { createPortal } from 'react-dom';
import { jackApi, jackPost, type Digest, type DigestItem, type DigestRow, type JackEvent } from '../api';
import { refreshJack, usePoll } from '../hooks';
import { dirColor, mmdd, sevColor } from '../format';
import { selectFiling } from '../filingBus';
import EventStudyView from './EventStudyView';
import type { PanelProps } from './types';

type Mode = 'symbol' | 'top' | 'all' | 'study';
const SEVS = [0, 1, 2, 3];
const STUDY_HORIZONS = [5, 10, 20];

const SHORT: Record<string, string> = {
  new_high_52w: '52wH', new_low_52w: '52wL',
  reclaim_sma50: '>50d', lose_sma50: '<50d', reclaim_sma200: '>200d', lose_sma200: '<200d',
  golden_cross: 'golden×', death_cross: 'death×',
  volume_surge: 'vol', gap_up: 'gap↑', gap_down: 'gap↓', big_up: 'big↑', big_down: 'big↓',
  at_flip_up: 'AT↑', at_flip_down: 'AT↓', rsi_overbought: 'rsi>70', rsi_oversold: 'rsi<30',
  screen_exit: '−screen',
  filing_8k: '8-K', filing_offering: 'offer↓', filing_13d: '13D', filing_late: 'late↓',
};
const chip = (it: DigestItem) => (it.type === 'screen_enter' ? `+${it.key || 'screen'}` : SHORT[it.type] ?? it.type);

/** Score → color, on the same ramp as severity but scaled for summed rows. */
function scoreColor(s: number): string {
  if (s >= 4.5) return 'text-amber-300';
  if (s >= 3) return 'text-orange-300';
  if (s >= 1.8) return 'text-zinc-200';
  return 'text-zinc-500';
}

function DigestRows({ rows, selected, publish }: { rows: DigestRow[]; selected: string | null; publish: (s: string) => void }) {
  return (
    <table className="w-full border-collapse">
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.symbol}
            onMouseDown={() => publish(r.symbol)}
            title={r.items.map((i) => `${i.chop ? '[chop] ' : ''}${i.title}`).join('\n')}
            className={`align-top cursor-pointer hover:bg-zinc-800/50 ${r.symbol === selected ? 'bg-zinc-800/60' : ''}`}
          >
            <td className="pl-1.5 pr-1 py-[3px] whitespace-nowrap text-zinc-100 font-semibold">{r.symbol}</td>
            <td className={`pr-1.5 py-[3px] text-right whitespace-nowrap ${scoreColor(r.score)}`}>{r.score.toFixed(1)}</td>
            <td className={`pr-1.5 py-[3px] whitespace-nowrap ${dirColor(r.dir || undefined)}`}>{r.dir > 0 ? '▲' : r.dir < 0 ? '▼' : '•'}</td>
            <td className="pr-1.5 py-[3px]">
              {r.items.map((it, i) => (
                <span
                  key={i}
                  className={`mr-1.5 whitespace-nowrap ${it.chop ? 'text-zinc-600 line-through decoration-zinc-700' : dirColor(it.dir || undefined)}`}
                >{chip(it)}</span>
              ))}
              {r.news24h > 0 && <span className="text-sky-300/80 whitespace-nowrap" title="headlines in the last 24h">{r.news24h}n</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DigestView({ symbol, publish }: { symbol: string | null; publish: (s: string) => void }) {
  const d = usePoll<Digest>('digest', () => jackApi<Digest>('/digest?limit=20'), 5 * 60_000);
  const data = d.data;
  if (d.error && !data) return <div className="p-2 text-red-300">{d.error}</div>;
  if (!data) return <div className="p-2 text-zinc-600">loading…</div>;
  if (!data.date) return <div className="p-2 text-zinc-500">no events yet — the pipeline hasn't run</div>;

  const track = async () => {
    await jackPost('/tickers', { text: data.untrackedHeld.join(' ') });
    refreshJack();
  };

  return (
    <>
      <div className="px-1.5 py-1 text-[10.5px] text-zinc-500 border-b border-zinc-900">
        session {mmdd(data.date)} · {data.totalEvents} events on {data.totalSymbols} names · chop struck through
      </div>
      {data.positions.length > 0 && (
        <>
          <div className="px-1.5 pt-1.5 pb-0.5 text-[10px] tracking-[0.15em] text-amber-400/80">POSITIONS</div>
          <DigestRows rows={data.positions} selected={symbol} publish={publish} />
        </>
      )}
      {data.untrackedHeld.length > 0 && (
        <div className="px-1.5 py-1 text-[11px] text-zinc-500">
          held, joining the tracked list automatically: <span className="text-zinc-400">{data.untrackedHeld.join(' ')}</span>
          <button onClick={() => { void track(); }} className="ml-2 text-sky-300 hover:text-sky-200" title="Add now instead of waiting for the next check (up to 10 min) — fetches bars and backfills events">track now</button>
        </div>
      )}
      {data.pausedHeld.length > 0 && (
        <div className="px-1.5 py-1 text-[11px] text-zinc-600" title="Paused in the Idea Engine universe, so JACK runs no event detectors on them. Un-pause there to track.">
          held but paused in the universe (no events): {data.pausedHeld.join(' ')}
        </div>
      )}
      <div className="px-1.5 pt-1.5 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500">TOP OF UNIVERSE</div>
      {data.top.length === 0
        ? <div className="px-1.5 text-zinc-600">nothing scored this session</div>
        : <DigestRows rows={data.top} selected={symbol} publish={publish} />}
    </>
  );
}

export default function EventsPanel({ node, symbol, group, publish, setState, toolbarEl }: PanelProps) {
  // Layouts saved before modes existed carry `all`; respect what they showed.
  const mode: Mode = (node.state.mode as Mode) ?? ((node.state.all as boolean) ? 'all' : 'symbol');
  const all = mode === 'all';
  const feed = mode === 'symbol' || all;
  const minSev = (node.state.minSev as number) ?? (all ? 2 : 0);
  const studyHorizon = (node.state.studyHorizon as number) ?? STUDY_HORIZONS[0];
  const target = mode === 'symbol' ? symbol : null;
  const q = new URLSearchParams({ minSev: String(minSev), limit: all ? '400' : '200' });
  if (target) q.set('symbol', target);
  const events = usePoll<JackEvent[]>(
    feed && (all || target) ? `events:${q.toString()}` : null,
    () => jackApi<JackEvent[]>(`/events?${q.toString()}`),
    60_000,
  );

  const modeBtn = (m: Mode, label: string, title: string) => (
    <button
      key={m}
      onClick={() => setState({ mode: m, all: m === 'all', minSev: m === 'all' ? Math.max(minSev, 2) : minSev })}
      title={title}
      className={`h-[20px] px-1.5 text-[11px] rounded-sm border ${mode === m ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
    >{label}</button>
  );

  const controls = (
    <>
      {modeBtn('symbol', 'sym', 'Every event for the linked symbol')}
      {modeBtn('top', 'top', 'Session digest: one scored row per symbol, positions first')}
      {modeBtn('all', 'all', 'Raw feed across every tracked ticker')}
      {modeBtn('study', 'study', 'What each event type did next, against the same day\'s stocks of similar volatility')}
      {mode === 'study' && (
        <>
          <span className="text-[11px] text-zinc-500 ml-1 whitespace-nowrap">sessions</span>
          {STUDY_HORIZONS.map((h) => (
            <button
              key={h}
              onClick={() => setState({ studyHorizon: h })}
              className={`h-[20px] px-1 text-[11px] rounded-sm border ${studyHorizon === h ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
            >{h}</button>
          ))}
        </>
      )}
      {feed && (
        <>
          <span className="text-[11px] text-zinc-500 ml-1 whitespace-nowrap">min sev</span>
          {SEVS.map((s) => (
            <button
              key={s}
              onClick={() => setState({ minSev: s })}
              className={`h-[20px] w-[20px] text-[11px] rounded-sm border ${minSev === s ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
            >{s}</button>
          ))}
        </>
      )}
    </>
  );

  const rows = events.data ?? [];
  return (
    <div className="h-full min-h-0 overflow-auto font-mono text-[11.5px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {mode === 'top' && <DigestView symbol={symbol} publish={publish} />}
      {mode === 'study' && <EventStudyView horizon={studyHorizon} />}
      {mode === 'symbol' && !symbol && <div className="p-2 text-zinc-500">pick a symbol, or switch to top / all</div>}
      {feed && rows.length === 0 && events.data && <div className="p-2 text-zinc-500">no events{target ? ` for ${target}` : ''} at severity ≥ {minSev}</div>}
      {feed && (
        <table className="w-full border-collapse">
          <tbody>
            {rows.map((e) => (
              <tr
                key={e.id}
                onMouseDown={() => { if (all) publish(e.symbol); }}
                className={`align-top ${all ? 'cursor-pointer hover:bg-zinc-800/50' : ''} ${all && e.symbol === symbol ? 'bg-zinc-800/60' : ''}`}
              >
                <td className="pl-1.5 pr-2 py-[3px] text-zinc-400 whitespace-nowrap">{mmdd(e.date)}</td>
                {all && <td className="pr-2 py-[3px] text-zinc-100 font-semibold whitespace-nowrap">{e.symbol}</td>}
                <td className={`pr-2 py-[3px] text-right whitespace-nowrap ${sevColor(e.severity)}`}>{e.severity.toFixed(1)}</td>
                <td className={`pr-2 py-[3px] whitespace-nowrap ${dirColor(e.data?.dir)}`}>{e.type}</td>
                <td className="pr-1.5 py-[3px] text-zinc-300 font-sans text-[12px]">
                  {e.title}
                  {e.type.startsWith('filing_') && typeof e.data?.cik === 'number' && typeof e.data?.accession === 'string' && (
                    <button
                      className="ml-1.5 text-[11px] text-sky-400 hover:text-sky-200"
                      title="Open in the Filing viewer (same link group)"
                      onMouseDown={(ev) => ev.stopPropagation()}
                      onClick={() => {
                        publish(e.symbol);
                        selectFiling(group ?? 'none', {
                          symbol: e.symbol, cik: e.data!.cik as number, accession: e.data!.accession as string, form: String(e.data!.form ?? ''),
                          filingDate: String(e.data!.filingDate ?? e.date), document: String(e.data!.document ?? ''), description: null,
                        });
                      }}
                    >open ↗</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
