/**
 * Doji & Coil tab: multi-timeframe doji / range-contraction candidates over
 * the Idea Engine universe (or an ad-hoc list), with the Watch → Trigger →
 * Pullback state per timeframe, EMA crosses, RS vs QQQ, distance from the
 * 50-day high, next earnings, and an options note. Read-only research —
 * "Send to Sizer" hands the strongest signal's levels to the Position Sizer.
 */
import { useMemo, useState } from 'react';
import { useDojiCoil, DcRow, DcSignal, SignalState, Timeframe } from '../../hooks/useDojiCoil';
import { sendToSizer } from '../../lib/handoff';
import { useLinkedSymbol } from '../../lib/groups';

const CARD = 'bg-gray-900/80 border border-gray-800 rounded';
const LABEL = 'text-xs font-mono uppercase tracking-[0.2em] text-gray-300';
const BTN = 'text-sm font-mono px-4 py-2 bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 rounded disabled:opacity-40 disabled:cursor-not-allowed';
const BTN_SM = 'text-[11px] font-mono px-2 py-0.5 bg-gray-700/60 text-gray-200 hover:bg-gray-600/60 rounded';
const TH = 'py-2 pr-3 text-left text-[10px] font-mono uppercase tracking-wider text-gray-500 whitespace-nowrap';
const TD = 'py-2 pr-3 align-middle';

const STATE_RANK: Record<SignalState, number> = { Trigger: 3, Pullback: 2, Watch: 1 };
const STATE_CLASS: Record<SignalState, string> = {
  Trigger: 'bg-emerald-500/20 text-emerald-300',
  Pullback: 'bg-sky-500/20 text-sky-300',
  Watch: 'bg-amber-500/20 text-amber-300',
};
const COIL_CLASS: Record<SignalState, string> = {
  Trigger: 'bg-purple-500/25 text-purple-200',
  Pullback: 'bg-purple-500/20 text-purple-300',
  Watch: 'bg-purple-500/10 text-purple-300/80',
};

const fmtMoney = (n: number | null) => (n === null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmtPct = (n: number | null) => (n === null ? '—' : `${n.toFixed(1)}%`);
const fmtDate = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

function strongest(row: DcRow, timeframes: Timeframe[]): DcSignal | null {
  let best: DcSignal | null = null;
  let bestV = 0;
  for (const s of [...row.doji, ...row.coil]) {
    const v = STATE_RANK[s.state] * 10 + (timeframes.length - timeframes.indexOf(s.tf));
    if (v > bestV) { bestV = v; best = s; }
  }
  return best;
}

function SignalChips({ list, coil }: { list: DcSignal[]; coil: boolean }) {
  if (!list.length) return <span className="text-gray-600">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {list.map((s) => (
        <span
          key={`${s.tf}-${s.state}`}
          title={`trigger above ${s.hi.toFixed(2)} · invalid below ${s.lo.toFixed(2)}`}
          className={`px-1.5 py-0.5 rounded text-[10px] font-mono uppercase whitespace-nowrap ${coil ? COIL_CLASS[s.state] : STATE_CLASS[s.state]}`}
        >
          {s.tf} {s.state}
        </span>
      ))}
    </div>
  );
}

function RsCell({ rs }: { rs: DcRow['rs'] }) {
  if (rs.wk === null || rs.d2 === null) return <span className="text-gray-600">—</span>;
  const sign = (s: '+' | '-') => (s === '+' ? <span className="text-emerald-400">+</span> : <span className="text-red-400">−</span>);
  return (
    <span className="font-mono text-xs text-gray-300 whitespace-nowrap">
      WK {sign(rs.wk)} / 2D {sign(rs.d2)}
      {rs.aligned && <span className={`ml-1 text-[10px] uppercase ${rs.wk === '+' ? 'text-emerald-400' : 'text-gray-500'}`}>aligned</span>}
    </span>
  );
}

function SmaCell({ last, sma }: { last: number; sma: number | null }) {
  if (sma === null) return <td className={`${TD} text-right text-gray-600 font-mono`}>—</td>;
  return <td className={`${TD} text-right font-mono ${last > sma ? 'text-emerald-300' : 'text-red-300'}`}>{fmtMoney(sma)}</td>;
}

function EmaCell({ notes }: { notes: string[] }) {
  if (!notes.length) return <span className="text-gray-600">—</span>;
  return (
    <div className="flex flex-col gap-0.5">
      {notes.map((n) => (
        <span key={n} className={`font-mono text-xs whitespace-nowrap ${n.endsWith('reclaim') ? 'text-emerald-300' : 'text-red-300'}`}>{n}</span>
      ))}
    </div>
  );
}

type Filter = 'all' | 'trigger' | 'pullback' | 'watch';

export default function DojiCoilTab() {
  const dc = useDojiCoil();
  const link = useLinkedSymbol();
  const [symbols, setSymbols] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [tfFilter, setTfFilter] = useState<Timeframe | 'all'>('all');

  const status = dc.status;
  const result = status?.result ?? null;
  const running = status?.running ?? false;
  const timeframes = result?.config.timeframes ?? ['QTR', 'MO', 'WK', '2D', '4H'];

  const rows = useMemo(() => {
    if (!result) return [];
    return result.rows.filter((r) => {
      const sigs = [...r.doji, ...r.coil].filter((s) => tfFilter === 'all' || s.tf === tfFilter);
      if (!sigs.length) return false;
      if (filter === 'all') return true;
      const want: SignalState = filter === 'trigger' ? 'Trigger' : filter === 'pullback' ? 'Pullback' : 'Watch';
      return sigs.some((s) => s.state === want);
    });
  }, [result, filter, tfFilter]);

  const counts = useMemo(() => {
    const c = { trigger: 0, pullback: 0, watch: 0 };
    for (const r of result?.rows ?? []) {
      const states = new Set([...r.doji, ...r.coil].map((s) => s.state));
      if (states.has('Trigger')) c.trigger++;
      if (states.has('Pullback')) c.pullback++;
      if (states.has('Watch')) c.watch++;
    }
    return c;
  }, [result]);

  const progressText = status?.running
    ? `${status.phase === 'bars' ? 'refreshing bars' : 'scanning'} ${status.done}/${status.total}${status.detail ? ` · ${status.detail}` : ''}`
    : null;

  const onRun = () => {
    void dc.runScan(symbols).catch((e) => dc.setError((e as Error).message));
  };

  const toSizer = (r: DcRow) => {
    const s = strongest(r, timeframes);
    if (!s) return;
    sendToSizer({
      symbol: r.symbol,
      entry: s.state === 'Watch' ? s.hi : r.last,
      stop: s.lo,
      direction: 'long',
      instrument: 'equity',
      source: `doji/coil · ${s.tf} ${s.state}`,
    });
  };

  return (
    <div className="p-4 max-w-[1500px] mx-auto space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">Doji &amp; Coil Candidates</h1>
          <div className="text-xs text-gray-500 font-mono mt-1">
            {result
              ? `as of ${result.asOf ?? '—'} · ${result.rows.length} candidates from ${result.scanned} symbols` +
                (status?.source === 'custom' ? ' · custom list' : ' · idea universe') +
                (status?.finishedAt ? ` · ran ${new Date(status.finishedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}` : '')
              : 'no scan yet'}
            {status && !status.authenticated && <span className="text-amber-400"> · TradeStation not authenticated</span>}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            value={symbols}
            onChange={(e) => setSymbols(e.target.value)}
            placeholder="symbols (blank = idea universe)"
            className="w-64 bg-gray-950 border border-gray-800 rounded px-2 py-1.5 text-sm font-mono text-gray-200 placeholder:text-gray-600"
          />
          <button className={BTN} disabled={running || !(status?.authenticated ?? false)} onClick={onRun} title="Run the scan now">
            {running ? 'Scanning…' : 'Run scan'}
          </button>
          <a href="/doji-coil" target="_blank" rel="noreferrer" className={`${BTN_SM} px-3 py-2`} title="Printable light-theme report">
            Report ↗
          </a>
        </div>
      </div>

      {(dc.error || status?.error) && (
        <div className="text-xs font-mono text-red-300 bg-red-500/10 border border-red-500/30 rounded px-3 py-2">
          {dc.error ?? status?.error}
        </div>
      )}

      {progressText && (
        <div className={`${CARD} p-3`}>
          <div className="flex items-center justify-between text-xs font-mono text-gray-400">
            <span>{progressText}</span>
            <span>{status && status.total > 0 ? `${Math.round((100 * status.done) / status.total)}%` : ''}</span>
          </div>
          <div className="mt-2 h-1 bg-gray-800 rounded overflow-hidden">
            <div className="h-full bg-blue-400/70 transition-all" style={{ width: status && status.total > 0 ? `${(100 * status.done) / status.total}%` : '0%' }} />
          </div>
        </div>
      )}

      {/* Summary + filters */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        {([
          ['all', 'Candidates', result?.rows.length ?? 0, 'text-gray-100'],
          ['trigger', 'Trigger', counts.trigger, 'text-emerald-300'],
          ['pullback', 'Pullback', counts.pullback, 'text-sky-300'],
          ['watch', 'Watch', counts.watch, 'text-amber-300'],
        ] as [Filter, string, number, string][]).map(([key, label, n, hue]) => (
          <button
            key={key}
            onClick={() => setFilter(key)}
            className={`${CARD} p-3 text-left transition-colors ${filter === key ? 'border-gray-600' : 'hover:border-gray-700'}`}
          >
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
            <div className={`text-xl font-mono font-bold ${hue}`}>{n}</div>
          </button>
        ))}
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <span className={LABEL}>Timeframe</span>
        {(['all', ...timeframes] as (Timeframe | 'all')[]).map((tf) => (
          <button
            key={tf}
            onClick={() => setTfFilter(tf)}
            className={`text-[11px] font-mono px-2 py-0.5 rounded ${tfFilter === tf ? 'bg-gray-700 text-gray-100' : 'bg-gray-800/60 text-gray-400 hover:text-gray-200'}`}
          >
            {tf === 'all' ? 'All' : tf}
          </button>
        ))}
        <span className="ml-auto text-[11px] font-mono text-gray-500">
          Doji: green Trigger · blue Pullback · amber Watch. Coil in purple. Hover a chip for its trigger / invalidation levels.
        </span>
      </div>

      {/* Table */}
      <div className={`${CARD} p-3 overflow-x-auto`}>
        {!result ? (
          <div className="text-sm font-mono text-gray-500 py-8 text-center">
            Run a scan to populate the table. Daily bars come from the Idea Engine cache; the 4H timeframe fetches 240-minute bars live.
          </div>
        ) : rows.length === 0 ? (
          <div className="text-sm font-mono text-gray-500 py-8 text-center">No candidates match the current filter.</div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-800">
                <th className={TH}>Symbol</th>
                <th className={`${TH} text-right`}>Pullback % ~50D high</th>
                <th className={TH}>Doji signals</th>
                <th className={TH}>Coil signals</th>
                <th className={TH}>WK / DAY EMA</th>
                <th className={TH}>Longer-term RS</th>
                <th className={`${TH} text-right`}>Next earnings</th>
                <th className={`${TH} text-right`}>Last</th>
                <th className={`${TH} text-right`}>50D SMA</th>
                <th className={`${TH} text-right`}>200D SMA</th>
                <th className={TH}>Options note</th>
                <th className={TH}></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.symbol}
                  onClick={() => link.publish(r.symbol, 'doji-coil')}
                  className={`border-t border-gray-800/70 cursor-pointer ${link.symbol === r.symbol ? 'bg-gray-800/60' : 'hover:bg-gray-800/30'}`}
                >
                  <td className={`${TD} font-mono font-bold text-gray-100`}>{r.symbol}</td>
                  <td className={`${TD} text-right font-mono text-gray-300`}>{fmtPct(r.pullbackPct)}</td>
                  <td className={TD}><SignalChips list={r.doji} coil={false} /></td>
                  <td className={TD}><SignalChips list={r.coil} coil /></td>
                  <td className={TD}><EmaCell notes={r.emaNotes} /></td>
                  <td className={TD}><RsCell rs={r.rs} /></td>
                  <td className={`${TD} text-right font-mono text-gray-300 whitespace-nowrap`}>{fmtDate(r.nextEarnings)}</td>
                  <td className={`${TD} text-right font-mono text-gray-100`}>{fmtMoney(r.last)}</td>
                  <SmaCell last={r.last} sma={r.sma50} />
                  <SmaCell last={r.last} sma={r.sma200} />
                  <td className={`${TD} text-xs`}>
                    {r.optionsNote ? <span className="text-emerald-300">{r.optionsNote}</span> : <span className="text-gray-600">—</span>}
                  </td>
                  <td className={`${TD} text-right`}>
                    <button
                      className={BTN_SM}
                      onClick={(e) => { e.stopPropagation(); toSizer(r); }}
                      title="Prefill the Position Sizer with the strongest signal's trigger / invalidation levels"
                    >
                      Sizer →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {result && result.errors.length > 0 && (
          <div className="mt-3 text-[11px] font-mono text-red-300/80">
            Skipped: {result.errors.map((e) => `${e.symbol} (${e.error})`).join(', ')}
          </div>
        )}
      </div>

      <div className="text-[11px] font-mono text-gray-600 leading-relaxed">
        Doji = body ≤ 10% of range and range ≥ 0.5× ATR(14) on that timeframe. Coil = inside bar that is the narrowest of the last 4 (or two inside bars in a row).
        Watch = pattern pending; Trigger = a close above the pattern high on the current or prior bar; Pullback = a trigger within 5 bars with price back inside the range, close still above the pattern low.
        Only bullish resolutions are listed. RS = close ÷ QQQ vs its 10 EMA on the weekly and 2-day timeframes.
        Next earnings comes from data/earnings.json, Idea Engine workups, then Finnhub if configured; options notes from data/options-notes.json.
      </div>
    </div>
  );
}
