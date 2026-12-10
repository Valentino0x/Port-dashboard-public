/**
 * Events panel, study mode: what each event type did next, against the same
 * day's stocks of similar volatility (src/jack/event-study.ts). 50% beat and 10%
 * tails mean the event told you nothing, which is the usual reading, so only
 * rows with a reliable direction get color.
 */
import { useEffect, useState } from 'react';
import { jackApi, type EventStudyResponse, type StudyRow, type StudyStat } from '../api';
import { usePoll } from '../hooks';
import { dirColor, fmtPct } from '../format';

const LABEL: Record<string, string> = {
  new_high_52w: '52-week high', new_low_52w: '52-week low',
  reclaim_sma50: 'back above 50d', lose_sma50: 'below 50d',
  reclaim_sma200: 'back above 200d', lose_sma200: 'below 200d',
  golden_cross: 'golden cross', death_cross: 'death cross',
  volume_surge_up: 'volume surge, up day', volume_surge_dn: 'volume surge, down day',
  gap_up: 'gap up', gap_down: 'gap down', big_up: 'big up day', big_down: 'big down day',
  at_flip_up: 'AlphaTrend up', at_flip_down: 'AlphaTrend down',
  rsi_overbought: 'RSI above 70', rsi_oversold: 'RSI below 30',
  screen_enter: 'joined a screen', screen_exit: 'left a screen',
};

const nameOf = (r: StudyRow) => (r.screen ? `${r.type === 'screen_enter' ? '+' : '−'}${r.screen}` : LABEL[r.key] ?? r.key);

const COLUMNS: [string, string][] = [
  ['n', 'Events measured'],
  ['beat', 'How often it beat the median of the same day\'s stocks of similar volatility. 50% = nothing.'],
  ['mean', 'Mean return minus those peers\' mean, with extremes clipped'],
  ['top 10', 'How often it landed in the peers\' top decile. 10% = nothing.'],
  ['bot 10', 'How often it landed in the peers\' bottom decile. 10% = nothing.'],
  ['>200d', 'Beat rate when SPY closed over its 200-day that day'],
  ['<200d', 'Beat rate when SPY closed under its 200-day that day'],
  ['read', 'Reliable = beat rate and mean both clear 2.5 standard errors (clustered by month) and at least two-thirds of the years agree'],
];

function regimeCell(r: StudyStat['spyUp']) {
  if (!r) return <span className="text-zinc-700">—</span>;
  const notable = r.z !== null && Math.abs(r.z) >= 2.5;
  return <span className={notable ? 'text-amber-300' : 'text-zinc-500'}>{r.beatPct.toFixed(1)}</span>;
}

function Row({ row, stat }: { row: StudyRow; stat: StudyStat }) {
  const tint = stat.signal > 0 ? 'text-emerald-400' : stat.signal < 0 ? 'text-red-400' : 'text-zinc-400';
  const years = stat.byYear.map((y) => `${y.year} ${y.beatPct.toFixed(0)}%`).join(' · ');
  const errors = stat.zBeat === null ? 'history too short for error bars' : `beat z ${stat.zBeat.toFixed(1)}, mean t ${stat.tMean?.toFixed(1) ?? '—'}`;
  return (
    <tr className="hover:bg-zinc-800/50" title={`${row.first} to ${row.last} · ${stat.sessions} sessions\nBeat rate by year: ${years || 'n/a'}\n${errors}`}>
      <td className="pl-1.5 pr-2 py-[3px] whitespace-nowrap">
        <span className={`mr-1 ${dirColor(row.dir || undefined)}`}>{row.dir > 0 ? '▲' : row.dir < 0 ? '▼' : '•'}</span>
        <span className="text-zinc-200">{nameOf(row)}</span>
      </td>
      <td className="pr-2 py-[3px] text-right text-zinc-500">{stat.n.toLocaleString()}</td>
      <td className={`pr-2 py-[3px] text-right ${tint}`}>{stat.beatPct.toFixed(1)}</td>
      <td className={`pr-2 py-[3px] text-right ${tint}`}>{fmtPct(stat.meanExcess, 2)}</td>
      <td className="pr-2 py-[3px] text-right text-zinc-500">{stat.top10.toFixed(1)}</td>
      <td className="pr-2 py-[3px] text-right text-zinc-500">{stat.bot10.toFixed(1)}</td>
      <td className="pr-2 py-[3px] text-right">{regimeCell(stat.spyUp)}</td>
      <td className="pr-2 py-[3px] text-right">{regimeCell(stat.spyDown)}</td>
      <td className={`pr-1.5 py-[3px] whitespace-nowrap ${tint}`}>
        {stat.signal > 0 ? 'beats peers' : stat.signal < 0 ? 'lags peers' : <span className="text-zinc-600">{stat.zBeat === null ? 'too short' : 'no edge'}</span>}
      </td>
    </tr>
  );
}

export default function EventStudyView({ horizon }: { horizon: number }) {
  const [waiting, setWaiting] = useState(true);
  const q = usePoll<EventStudyResponse>('event-study', () => jackApi<EventStudyResponse>('/event-study'), waiting ? 5_000 : 10 * 60_000);
  const data = q.data;
  useEffect(() => { if (data) setWaiting(!data.study); }, [data]);

  if (q.error && !data) return <div className="p-2 text-red-300">{q.error}</div>;
  if (!data) return <div className="p-2 text-zinc-600">loading…</div>;
  const study = data.study;
  if (!study) {
    return <div className="p-2 text-zinc-500">{data.running ? 'replaying the detectors over the bar history…' : 'not measured yet: it runs after the next JACK pipeline'}</div>;
  }

  const h = String(horizon);
  const rows = study.rows
    .map((row) => ({ row, stat: row.byHorizon[h] }))
    .filter((x): x is { row: StudyRow; stat: StudyStat } => !!x.stat);
  const judged = rows.filter((x) => x.stat.zBeat !== null).sort((a, b) => b.stat.beatPct - a.stat.beatPct);
  const short = rows.filter((x) => x.stat.zBeat === null).sort((a, b) => b.stat.n - a.stat.n);
  const reliable = judged.filter((x) => x.stat.signal !== 0);
  const control = study.control[h];

  return (
    <>
      <div className="px-1.5 py-1 text-[11px] text-zinc-300 border-b border-zinc-900">
        At {horizon} sessions, {reliable.length} of {judged.length} event types {reliable.length === 1 ? 'has' : 'have'} a reliable direction
        {reliable.length > 0 && <span className="text-zinc-500"> ({reliable.map((x) => nameOf(x.row)).join(', ')})</span>}
      </div>
      <table className="w-full border-collapse">
        <thead className="sticky top-0 bg-zinc-950">
          <tr className="text-[10px] tracking-wide text-zinc-500">
            <th className="pl-1.5 pr-2 py-1 text-left font-normal">event</th>
            {COLUMNS.map(([name, help]) => (
              <th key={name} title={help} className={`pr-2 py-1 font-normal cursor-help ${name === 'read' ? 'text-left' : 'text-right'}`}>{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {judged.map((x) => <Row key={x.row.key} row={x.row} stat={x.stat} />)}
          {control && (
            <tr className="border-t border-zinc-800 text-zinc-600" title="Every stock on every session: the check that the baseline reads as nothing">
              <td className="pl-1.5 pr-2 py-[3px]">every stock</td>
              <td className="pr-2 py-[3px] text-right">{control.n.toLocaleString()}</td>
              <td className="pr-2 py-[3px] text-right">{control.beatPct.toFixed(1)}</td>
              <td className="pr-2 py-[3px] text-right">{fmtPct(control.meanExcess, 2)}</td>
              <td className="pr-2 py-[3px] text-right">{control.top10.toFixed(1)}</td>
              <td className="pr-2 py-[3px] text-right">{control.bot10.toFixed(1)}</td>
              <td colSpan={3} />
            </tr>
          )}
          {short.length > 0 && (
            <tr>
              <td colSpan={9} className="px-1.5 pt-2.5 pb-0.5 text-[10px] tracking-[0.15em] text-zinc-500">TOO SHORT TO JUDGE · SCREENS ARE ONLY RECORDED LIVE</td>
            </tr>
          )}
          {short.map((x) => <Row key={x.row.key} row={x.row} stat={x.stat} />)}
        </tbody>
      </table>
      <div className="px-1.5 py-2 text-[10.5px] leading-[15px] text-zinc-500 font-sans">
        Each event against the same day's stocks of similar volatility, entered at the next open and held {horizon} sessions.
        {' '}▲▼ is the detector's label for the day, not a forecast. {study.events.toLocaleString()} events on {study.symbols.toLocaleString()} names, {study.from} to {study.asOf}.
        {' '}Today's names only, so failed companies are missing, which flatters bearish events. Splits adjusted, dividends not.
      </div>
    </>
  );
}
