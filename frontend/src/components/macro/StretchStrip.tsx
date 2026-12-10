import type { StretchData, StretchOutcome } from '../../types';
import { ordinal, share, signedPct } from './volFormat';

/**
 * Stretch strip (top of the Macro tab). Each reading sits next to its own
 * record, recomputed from the full history each session. The verdicts behind
 * what is shown — and what was left off — come from the 2026-11-19 stretch
 * study's critic pass (reports\stretch-study): only the QQQ washout has a
 * directional record, and a weak one.
 */

interface Props {
  data: StretchData | null;
  loading: boolean;
  error: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ymd: string, withYear = true) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}${withYear ? ` ${y}` : ''}`;
};
const px = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const atrText = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)} ATR`;
const volPct = (v: number) => `${Math.round(v * 100)}%`;
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });

function Card({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3 flex flex-col gap-2 min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 truncate">{title}</div>
        {right && <div className="text-[10px] font-mono text-gray-600 whitespace-nowrap">{right}</div>}
      </div>
      {children}
    </div>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <div className="text-[10px] font-mono text-gray-500 leading-snug">{children}</div>
);

/** −3 … +3 ATR with marks at ±2; the settled reading solid, a live one hollow. */
function Gauge({ value, live }: { value: number; live: number | null }) {
  const pos = (x: number) => `${((Math.max(-3, Math.min(3, x)) + 3) / 6) * 100}%`;
  return (
    <div className="relative h-5 mt-1" aria-label={`Stretch ${atrText(value)}`}>
      <div className="absolute inset-x-0 top-2 h-1 rounded bg-gray-800" />
      <div className="absolute top-2 h-1 rounded-l bg-amber-900/60" style={{ left: 0, width: pos(-2) }} />
      {[-2, 0, 2].map((t) => (
        <div key={t} className="absolute top-1 h-3 w-px bg-gray-600" style={{ left: pos(t) }}>
          <span className="absolute top-3 -translate-x-1/2 text-[9px] font-mono text-gray-600">{t === 0 ? '0' : t > 0 ? '+2' : '−2'}</span>
        </div>
      ))}
      <div
        className={`absolute top-0.5 h-4 w-1.5 -translate-x-1/2 rounded-sm ${value < -2 ? 'bg-amber-400' : 'bg-gray-200'}`}
        style={{ left: pos(value) }}
        title={`Last settled close: ${atrText(value)}`}
      />
      {live !== null && (
        <div
          className="absolute top-0.5 h-4 w-1.5 -translate-x-1/2 rounded-sm border border-sky-400"
          style={{ left: pos(live) }}
          title={`Live (provisional): ${atrText(live)}`}
        />
      )}
    </div>
  );
}

function OutcomeChip({ o }: { o: StretchOutcome }) {
  const tone = o.ret === null ? 'text-gray-500' : o.ret >= 0 ? 'text-emerald-400' : 'text-rose-400';
  return (
    <span className="text-[10px] font-mono whitespace-nowrap" title={`Close ${px(o.close)} (${atrText(o.stretch)}); worst point ${o.worst === null ? '—' : signedPct(o.worst)}`}>
      <span className="text-gray-500">{day(o.date, false)} ’{o.date.slice(2, 4)}</span>{' '}
      <span className={tone}>{o.ret === null ? '—' : signedPct(o.ret)}</span>
      {o.pending && <span className="text-gray-600"> ({o.sessions}/20)</span>}
    </span>
  );
}

function QqqTile({ q, live }: { q: NonNullable<StretchData['qqq']>; live: StretchData['provisional'] }) {
  const w = q.washout;
  const e = w.episodes;
  const b = w.baseline;
  const up = q.stretchedUp;
  const liveX = live?.qqq?.stretch ?? null;
  const tone = q.stretch < -2 ? 'text-amber-300' : 'text-gray-100';
  return (
    <Card title="QQQ stretch · close vs 10 EMA" right={`close ${day(q.date)}`}>
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className={`text-xl font-mono ${tone}`}>{atrText(q.stretch)}</span>
        <span className="text-[11px] font-mono text-gray-500">QQQ {px(q.close)} · EMA {px(q.ema10)} · ATR {px(q.atr14)}</span>
      </div>
      {live?.qqq && (
        <div className="text-[10px] font-mono text-sky-300">
          {live.closed
            ? <>Today&apos;s close {px(live.qqq.last)} → {atrText(live.qqq.stretch)} (settles 4:30 PM ET)</>
            : <>Live {px(live.qqq.last)} → {atrText(live.qqq.stretch)} at {time(live.at)} ET (provisional; the record counts closes)</>}
        </div>
      )}
      <Gauge value={q.stretch} live={liveX} />
      <div className="text-[11px] font-mono text-gray-300 mt-2">
        {q.state.flagged ? (
          q.state.fresh
            ? <span className="text-amber-300">Washout close: the first of a new episode.</span>
            : <span className="text-amber-300">Washout close #{q.state.closeNo} of the {day(q.state.start as string)} episode (counted once, from its first close).</span>
        ) : (
          <>Washout if QQQ closes at or under ≈ <span className="text-gray-100">{px(q.washoutClose)}</span> ({signedPct(q.washoutClose / q.close - 1)}) next session; a wide-range day puts it a little lower.</>
        )}
      </div>
      <Note>
        <span className="text-gray-400">Washout record</span> (first close under −2 ATR, {w.from?.slice(0, 4)}–{w.to?.slice(0, 4)}, {e.n} episodes): next 20 sessions
        median {signedPct(e.median)} (any day {signedPct(b.median)}), mean {signedPct(e.mean)} ({signedPct(b.mean)}; {signedPct(w.meanWithoutBest3)} without the best 3),
        up {share(e.up)} ({share(b.up)}). Median dip on the way {signedPct(e.medianWorst)} (any day {signedPct(b.medianWorst)}).
        {w.worst.length > 0 && <> Worst: {w.worst.map((o) => `${signedPct(o.ret as number, 0)} from ${day(o.date)}`).join(', ')}: crashes start here too.</>}
      </Note>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
        <span className="text-[10px] font-mono text-gray-600">Latest:</span>
        {w.recent.map((o) => <OutcomeChip key={o.date} o={o} />)}
      </div>
      <Note>
        <span className="text-amber-200/80">Weak evidence.</span> The best of 16 index readings tried (adjusted p ≈ 0.08); the same rule on 15 other equity ETFs
        (SPY, IWM, the 9 sector SPDRs, SMH, VNQ, EFA, EEM) beat their own any-day return by only ≈ +0.5 pt. Context, not a buy signal. Push alert: first washout close of an episode.
      </Note>
      <Note>
        <span className="text-gray-400">Stretched up</span> (first close over +2 ATR, {up.episodes.n} episodes): next 20 sessions {signedPct(up.episodes.mean)} vs{' '}
        {signedPct(up.baseline.mean)} any day, up {share(up.episodes.up)} ({share(up.baseline.up)}). No edge either way; not a sell signal.
      </Note>
    </Card>
  );
}

function Rsi2Tile({ r, live }: { r: NonNullable<StretchData['rsi2']>; live: StretchData['provisional'] }) {
  const s = r.since2009;
  const above = r.close / r.sma200 - 1;
  const lspy = live?.spy ?? null;
  return (
    <Card title="SPY RSI2 dip rule · paper" right={`close ${day(r.date)}`}>
      {r.open ? (
        <>
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="text-xl font-mono text-gray-100">In a trade</span>
            <span className={`text-[13px] font-mono ${r.open.mark >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{signedPct(r.open.mark)}</span>
          </div>
          <div className="text-[11px] font-mono text-gray-300">
            Bought the {day(r.open.entryDate)} close at {px(r.open.entry)}; SPY {px(r.close)} now ({r.open.sessions} session{r.open.sessions === 1 ? '' : 's'}).
            Sells at the first close above its 5-day average: a close over ≈ <span className="text-gray-100">{px(r.exitAbove)}</span>. No stop.
          </div>
          {lspy && (
            <div className="text-[10px] font-mono text-sky-300">
              {live!.closed ? <>Today&apos;s close {px(lspy.last)}: </> : <>Live {px(lspy.last)} at {time(live!.at)} ET: </>}
              {lspy.last > r.exitAbove ? (live!.closed ? 'sells' : 'a close here sells') : (live!.closed ? 'stays in' : 'a close here stays in')} (provisional)
            </div>
          )}
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className="text-xl font-mono text-gray-100">Flat</span>
            <span className="text-[11px] font-mono text-gray-500">RSI2 {r.rsi2.toFixed(1)} · SPY {signedPct(above)} vs its 200-day</span>
          </div>
          <div className="text-[11px] font-mono text-gray-300">Buys a close with RSI2 under 10 while SPY is above its 200-day average.</div>
          {r.lastTrade && r.lastTrade.exitDate && r.lastTrade.ret !== null && (
            <div className="text-[10px] font-mono text-gray-500">
              Last trade: bought {day(r.lastTrade.entryDate)} at {px(r.lastTrade.entry)}, sold {day(r.lastTrade.exitDate)} at {px(r.lastTrade.exit as number)}{' '}
              <span className={r.lastTrade.ret >= 0 ? 'text-emerald-400' : 'text-rose-400'}>{signedPct(r.lastTrade.ret)}</span>
              {' '}({r.lastTrade.sessions} session{r.lastTrade.sessions === 1 ? '' : 's'})
            </div>
          )}
          {lspy && (
            <div className="text-[10px] font-mono text-sky-300">
              {live!.closed ? <>Today&apos;s close: RSI2 {lspy.rsi2.toFixed(1)}</> : <>Live RSI2 {lspy.rsi2.toFixed(1)} at {time(live!.at)} ET</>}, {lspy.above200 ? 'above' : 'below'} the 200-day:{' '}
              {lspy.signal ? (live!.closed ? 'buys' : 'a close here buys') : 'no signal'} (provisional)
            </div>
          )}
        </>
      )}
      <Note>
        <span className="text-gray-400">Record</span> 2009–{r.date.slice(0, 4)}: {s.n} trades (≈ {s.perYear.toFixed(0)} a year), {signedPct(s.mean, 2)} a trade bought at the close
        ({signedPct(s.meanNextOpen, 2)} at the next open), {share(s.win)} winners, worst {signedPct(s.worst)}. Since {r.allFrom.slice(0, 4)}: {r.all.n} trades, {signedPct(r.all.mean, 2)}.
      </Note>
      <Note>
        The 11-12 survey&apos;s index dip rule. Small, frequent edge (t ≈ 2.9 against a random 3-day hold); a third of it is the close-to-open gap, so it needs an
        at-close fill. It doesn&apos;t sell on the 200-day. Paper only.
      </Note>
    </Card>
  );
}

function VolTile({ v, live }: { v: NonNullable<StretchData['vol']>; live: StretchData['provisional'] }) {
  const band = v.band;
  const est = band?.median ?? v.vix;
  return (
    <Card title="Next month's QQQ swings" right={`close ${day(v.date)}`}>
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="text-xl font-mono text-gray-100">≈ {volPct(est)}</span>
        <span className="text-[11px] font-mono text-gray-500">a year · ≈ ±{((est / Math.sqrt(252)) * 100).toFixed(1)}% a day</span>
      </div>
      <div className="text-[11px] font-mono text-gray-300">
        VIX {(v.vix * 100).toFixed(1)}{live?.vix ? <span className="text-sky-300"> (live {live.vix.toFixed(1)})</span> : null} · QQQ last 20 days {volPct(v.rv20)} · typical month {volPct(v.typicalMedian)}
      </div>
      <Note>
        {band ? (
          <>On past sessions with VIX within 2.5 pts of today&apos;s ({band.n} since {v.from.slice(0, 4)}), QQQ&apos;s next 20 sessions ran {volPct(band.median)} (median); 8 in 10 between {volPct(band.p10)} and {volPct(band.p90)}.</>
        ) : (
          <>Too few past sessions at this VIX level for a range; the figure is VIX itself.</>
        )}{' '}
        VIX misses next-month QQQ vol by ≈ {(v.vixMae * 100).toFixed(1)} pts on average; a fitted model did no better.
      </Note>
      <Note>
        <span className="text-gray-400">Bumpiness, not direction.</span> Use it for size: the same position swings {(est / v.typicalMedian).toFixed(1)}× a typical month&apos;s. Term structure and skew: Macro → Vol.
      </Note>
    </Card>
  );
}

export default function StretchStrip({ data, loading, error }: Props) {
  if (!data) {
    return (
      <div className="mb-4 text-[11px] font-mono text-gray-500 border border-gray-800 rounded p-3">
        {error ? `Stretch strip: ${error}` : loading ? 'Loading stretch readings…' : 'No stretch readings yet.'}
      </div>
    );
  }
  const c = data.correlation;
  // A failed poll keeps the last reading on screen; its live lines would be stale, so they go.
  const live = error ? null : data.provisional;
  return (
    <div className="mb-4 space-y-2">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        {data.qqq ? <QqqTile q={data.qqq} live={live} /> : <Card title="QQQ stretch"><Note>No QQQ history yet.</Note></Card>}
        {data.rsi2 ? <Rsi2Tile r={data.rsi2} live={live} /> : <Card title="SPY RSI2 dip rule"><Note>No SPY history yet.</Note></Card>}
        {data.vol ? <VolTile v={data.vol} live={live} /> : <Card title="Next month's QQQ swings"><Note>No VIX history yet.</Note></Card>}
      </div>
      {c && (
        <div className="text-[10px] font-mono text-gray-500 px-1">
          Sector correlation {c.value.toFixed(2)} (20-day, 9 sector SPDRs): {ordinal(Math.round(c.pct1y * 100))} percentile of the past year, {ordinal(Math.round(c.pctAll * 100))} since {c.since.slice(0, 4)}.
          {c.record && (
            <> No edge: after {c.record.episodes} top-decile episodes (first reading after 10+ quiet sessions) QQQ&apos;s next 20 sessions averaged {signedPct(c.record.mean)} vs {signedPct(c.record.baseline)} any day, and it adds nothing to VIX for next month&apos;s swings.</>
          )}
        </div>
      )}
      {(error || data.loading || data.problems.length > 0) && (
        <div className="text-[10px] font-mono text-amber-300/80 px-1">
          {error && <>Refresh failed, showing the reading from {time(data.computedAt)} ET: {error}. </>}
          {data.loading && <>Loading history {data.loading.done}/{data.loading.total}… </>}
          {data.problems.join(' · ')}
        </div>
      )}
    </div>
  );
}
