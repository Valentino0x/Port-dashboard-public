/**
 * A setup's numbers (SPEC §3.5, Phase 4): every closed trade whose review
 * names it, plus unlinked entries' typed P&L and R (C5, marked "manual").
 * The headline line, the decay reading (C7), the cumulative curve with its
 * rolling-20 mean, five breakdowns in a fixed order, and the A-grade trades.
 * Context, not a test: none of it is a backtest or a signal, and grade is
 * shown, never ranked (grades are given after the fact).
 */
import { useEffect, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { SetupStatsDetail, StatsBucket, StatsLine } from './statsTypes';
import { getSetupStats } from './api';
import { basisValue, dowDate, niceAxis, rCoverageText, signedR, signedWhole, winRateText } from './loopText';
import { holdText } from './tradeText';
import { MiniTradeChart } from './TradeChart';
import DecayBadge from './DecayBadge';
import { Fact } from './tradeUi';
import { setupBestShareChip, type bestShareChip } from './analyticsText';
import { CARD, ErrorLine, SMALL_LABEL, fmtPnl } from './ui';
import { pnlColor } from '../../utils/colors';

interface Props {
  setupId: number;
  onOpenTrade: (key: string) => void;
}

const TITLE = 'text-base font-mono uppercase tracking-[0.2em] text-gray-100';

/** The five breakdowns in their fixed order (also Playbook → Analytics, over the whole Playbook). */
export const BREAKDOWNS: { key: keyof SetupStatsDetail['breakdowns']; title: string; caption?: string }[] = [
  { key: 'regime', title: 'By regime', caption: "the morning checklist's regime on the entry session" },
  { key: 'spy_trend', title: 'By SPY trend', caption: 'SPY vs its 50-day at the close before the entry' },
  { key: 'entry_bucket', title: 'By time of entry', caption: 'ET' },
  { key: 'weekday', title: 'By day of week', caption: 'the entry session' },
  { key: 'grade', title: 'By grade', caption: 'shown, not ranked: grades are given after the fact' },
];

export default function SetupStats({ setupId, onOpenTrade }: Props) {
  const [data, setData] = useState<SetupStatsDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    getSetupStats(setupId)
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError((e as Error).message); });
    return () => { cancelled = true; };
  }, [setupId]);

  const header = (
    <div className="flex items-baseline gap-3 flex-wrap">
      <h3 className={TITLE}>Stats</h3>
      <span className="text-sm text-gray-400">closed trades whose review names this setup, plus unlinked entries' typed numbers · context, not a test</span>
    </div>
  );

  if (error) {
    return <section className={`${CARD} p-5 space-y-3`}>{header}<ErrorLine error={`Stats not loaded: ${error}`} /></section>;
  }
  if (!data) {
    return <section className={`${CARD} p-5 space-y-3`}>{header}<div className="text-sm font-mono text-gray-500">Loading…</div></section>;
  }
  const s = data.stats;
  if (s.n === 0) {
    return (
      <section className={`${CARD} p-5 space-y-3`}>
        {header}
        <div className="text-base text-gray-400">
          No closed trades under this setup yet.
          {data.open > 0 && ` ${data.open} open (counted once closed).`}
          {data.excluded > 0 && ` ${data.excluded} left out: an exercised option's net is incomplete.`}
        </div>
      </section>
    );
  }

  const d = data.decay;
  const aAll = data.observations.filter((o) => o.grade === 'A');
  const aTradesAll = aAll.filter((o) => o.source === 'trade');
  const aTrades = aTradesAll.slice(0, 6);
  const aManual = aAll.length - aTradesAll.length;

  return (
    <section className={`${CARD} p-5 space-y-5`}>
      {header}

      <Headline s={s} open={data.open} excluded={data.excluded} best={setupBestShareChip(data.observations, s)} />

      <div className="border border-gray-800 rounded p-4 space-y-2">
        <div className="flex items-center gap-3 flex-wrap">
          <span className={SMALL_LABEL}>Decay</span>
          <DecayBadge decay={d} />
          {d.status === 'ok' && <span className="text-sm text-gray-300">not flagged</span>}
          <span className="text-xs font-mono text-gray-500">{d.label}</span>
        </div>
        {d.status === 'insufficient' ? (
          <div className="text-sm text-gray-400">Needs 20 closed trades with an R or a net before there is a rolling-20 to compare.</div>
        ) : (
          <div className="text-sm font-mono text-gray-300 space-y-0.5">
            <div>
              basis {d.basis === 'usd' ? '$ (fewer than 20 trades have an R)' : 'R'} · {d.count} trade{d.count === 1 ? '' : 's'}
              {d.small_sample && <span className="text-gray-500"> · small sample (under 30)</span>}
            </div>
            <div>lifetime {basisValue(d.lifetime, d.basis)} · rolling-20 {basisValue(d.rolling20, d.basis)}</div>
            {d.reason && <div className="text-red-300">{d.reason}</div>}
          </div>
        )}
        <div className="text-xs text-gray-500">Flagged when the rolling-20 mean is below 0, or under half of a positive lifetime mean.</div>
      </div>

      <Curve data={data} />

      <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
        {BREAKDOWNS.map((b) => <BucketTable key={b.key} title={b.title} caption={b.caption} buckets={data.breakdowns[b.key] ?? []} />)}
      </div>

      <div className="space-y-2">
        <div className="flex items-baseline gap-3">
          <span className={SMALL_LABEL}>A-grade trades</span>
          <span className="text-sm text-gray-500">
            {aTrades.length < aTradesAll.length ? `the latest ${aTrades.length} of ${aTradesAll.length} graded A` : aTradesAll.length ? `${aTradesAll.length} graded A` : ''}
            {aManual > 0 ? ` · ${aManual} more graded A on entries with typed numbers (no chart)` : ''}
            {aTrades.length ? ' · charts from cached bars, dated by the close' : ''}
          </span>
        </div>
        {aTrades.length === 0 ? (
          <div className="text-sm text-gray-500">None graded A yet.</div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {aTrades.map((o) => (
              <button
                key={o.id}
                type="button"
                onClick={() => onOpenTrade(o.id)}
                className="text-left border border-gray-800 rounded p-2 space-y-1.5 hover:border-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              >
                <MiniTradeChart tradeKey={o.id} height={120} />
                <div className="flex items-baseline gap-2 flex-wrap text-sm">
                  <span className="font-mono text-gray-100">{o.display ?? o.ticker ?? o.id}</span>
                  <span className="font-mono text-gray-500">{o.close_session ? `closed ${dowDate(o.close_session)}` : ''}</span>
                  <span className={`ml-auto font-mono ${o.net != null ? pnlColor(o.net) : 'text-gray-500'}`} title={o.net != null ? fmtPnl(o.net) : undefined}>{signedWhole(o.net)}</span>
                  <span className={`font-mono ${o.r != null ? pnlColor(o.r) : 'text-gray-500'}`}>{signedR(o.r)}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** The stats line's headline facts (also Playbook → Analytics' breakdowns). */
export function Headline({ s, open, excluded, best = null }: { s: StatsLine; open: number; excluded: number; best?: ReturnType<typeof bestShareChip> }) {
  const pf = s.profit_factor;
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-3">
      {best && (
        <div className="basis-full">
          <span className="inline-block text-xs font-mono leading-snug px-1.5 py-0.5 rounded border border-amber-600/60 bg-amber-900/20 text-amber-200" title={best.title}>
            {best.share}
            <span className={best.flips ? 'text-red-300' : 'text-amber-100/80'}> · {best.without}</span>
          </span>
        </div>
      )}
      <Fact label="Trades">
        <span className="font-mono">{s.n}</span>
        {s.manual > 0 && <span className="text-sm text-gray-400"> ({s.manual} manual)</span>}
        {(open > 0 || excluded > 0) && (
          <span className="text-sm text-gray-500" title="Open trades count once closed; an exercised option's net is incomplete, so it is left out">
            {open > 0 ? ` +${open} open` : ''}{excluded > 0 ? ` · ${excluded} exercised left out` : ''}
          </span>
        )}
      </Fact>
      <Fact label="Win rate">
        <span className="font-mono">{winRateText(s.win_rate)}</span>
        <span className="text-sm text-gray-500"> {s.wins}W / {s.losses}L</span>
      </Fact>
      <Fact label="Expectancy (R)">
        <span className={`font-mono ${s.expectancy_r != null ? pnlColor(s.expectancy_r) : 'text-gray-500'}`}>{signedR(s.expectancy_r)}</span>
        {/* The value already ends in R ('+0.55R'): ' · R on 8 of 9', never '+0.55R R on 8 of 9'. */}
        <span className="text-sm text-gray-500"> · R on {s.r_count} of {s.n}</span>
      </Fact>
      <Fact label="Expectancy ($)">
        <span className={`font-mono ${s.expectancy_usd != null ? pnlColor(s.expectancy_usd) : 'text-gray-500'}`}>{signedWhole(s.expectancy_usd)}</span>
        {s.usd_count < s.n && <span className="text-sm text-gray-500"> on {s.usd_count}</span>}
      </Fact>
      <Fact label="Net"><span className={`font-mono ${pnlColor(s.net)}`}>{signedWhole(s.net)}</span></Fact>
      <Fact label="Avg win / loss">
        <span className="font-mono text-sm">
          {s.r_count > 0 ? `${signedR(s.avg_win_r)} / ${signedR(s.avg_loss_r)}` : `${signedWhole(s.avg_win_usd)} / ${signedWhole(s.avg_loss_usd)}`}
        </span>
      </Fact>
      <Fact label="Avg hold"><span className="font-mono">{holdText(s.avg_hold_minutes) || '—'}</span></Fact>
      <Fact label="Profit factor">
        <span className="font-mono" title="Gross wins over gross losses; none without a loss">{pf != null ? pf.toFixed(2) : '—'}</span>
      </Fact>
    </div>
  );
}

const TOOLTIP_STYLE = { backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 };
const AXIS_TICK = { fontSize: 11, fill: '#6b7280' };
// Both charts keep one left axis width and one margin, so trade #n sits at the same x in each.
const Y_WIDTH = 64;
const MARGIN = { top: 6, right: 8, bottom: 0, left: 0 };
// Zero is always on the axis as a labelled tick, so each line reads against it (a rolling mean of -$973 alone got a
// -$972…-$976 scale), and the ends are nice values (niceAxis), never the data's own odd extremes.

/**
 * The cumulative curve, straight from trade to trade (a smoothed line drew
 * values between trades that never existed), and the rolling-20 mean in a
 * chart of its own below it, on its own scale with its own zero (a second
 * axis on one chart set its zero beside another value of the first). The
 * rolling chart shows from two rolling points; a single one is the decay
 * card's "rolling-20" above.
 */
function Curve({ data }: { data: SetupStatsDetail }) {
  // Cumulative R once two trades have one, else $ (the sparkline's rule).
  const unit: 'R' | '$' = data.stats.r_count >= 2 ? 'R' : '$';
  const basis = data.decay.basis;
  // Before the first trade with an R the cumulative R is 0 (nothing added yet), so the R line starts at #1.
  let rSeen = false;
  const rows = data.curve.map((p, i) => {
    const r = p.cum_r != null && Number.isFinite(p.cum_r) ? p.cum_r : null;
    if (r != null) rSeen = true;
    return { n: i + 1, t: p.t, cum: unit === 'R' ? (r ?? (rSeen ? null : 0)) : p.cum_usd, roll: p.rolling20 };
  });
  if (rows.length < 2) return null;
  const cumAxis = niceAxis(rows.map((r) => r.cum), 4);
  const rollAxis = niceAxis(rows.map((r) => r.roll), 3);
  const fmtCum = (v: number) => (unit === 'R' ? signedR(v, 1) : signedWhole(v));
  // A tick step under 0.1R needs two decimals, or 0.05 would read '+0.1R'.
  const cumStep = cumAxis.ticks.length > 1 ? Math.abs(cumAxis.ticks[1] - cumAxis.ticks[0]) : 1;
  const fmtCumTick = (v: number) => (unit === 'R' && cumStep < 0.1 ? signedR(v, 2) : fmtCum(v));
  const fmtRoll = (v: number) => basisValue(v, basis);
  const closedLabel = (label: unknown, payload: readonly { payload?: { t?: string } }[] | undefined): string => {
    const t = payload?.[0]?.payload?.t;
    return t ? `#${String(label)} · closed ${dowDate(t)}` : `#${String(label)}`;
  };
  const showRoll = basis != null && rows.filter((r) => r.roll != null && Number.isFinite(r.roll)).length >= 2;
  const partialR = unit === 'R' && data.stats.r_count < data.stats.n;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <div className="flex items-baseline gap-3 flex-wrap">
          <span className={SMALL_LABEL}>Cumulative {unit}</span>
          <span className="text-xs text-gray-500">
            by close, trade by trade
            {partialR ? ` · R on ${data.stats.r_count} of ${data.stats.n} trades: one without an R adds nothing, so a flat step is a missing stop, not a flat trade` : ''}
          </span>
        </div>
        <ResponsiveContainer width="100%" height={220}>
          <LineChart data={rows} margin={MARGIN}>
            <CartesianGrid stroke="#1f2937" vertical={false} />
            <XAxis dataKey="n" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: '#374151' }} />
            <YAxis domain={cumAxis.domain} ticks={cumAxis.ticks} interval={0} tick={AXIS_TICK} tickLine={false} axisLine={false} width={Y_WIDTH} tickFormatter={(v) => fmtCumTick(Number(v))} />
            <ReferenceLine y={0} stroke="#4b5563" strokeDasharray="3 3" />
            <Tooltip
              contentStyle={TOOLTIP_STYLE}
              labelStyle={{ color: '#9ca3af' }}
              labelFormatter={closedLabel}
              formatter={(value) => [fmtCum(Number(value)), `cumulative ${unit}`]}
            />
            <Line type="linear" dataKey="cum" name="cum" stroke="#38bdf8" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      {showRoll && (
        <div className="space-y-1">
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className={SMALL_LABEL}>Rolling-20 mean ({basis === 'usd' ? '$' : 'R'})</span>
            <span className="text-xs text-gray-500">the decay reading's basis, at each trade from the 20th · dashed line at 0</span>
          </div>
          <ResponsiveContainer width="100%" height={120}>
            <LineChart data={rows} margin={MARGIN}>
              <CartesianGrid stroke="#1f2937" vertical={false} />
              <XAxis dataKey="n" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: '#374151' }} />
              <YAxis domain={rollAxis.domain} ticks={rollAxis.ticks} interval={0} tick={AXIS_TICK} tickLine={false} axisLine={false} width={Y_WIDTH} tickFormatter={(v) => fmtRoll(Number(v))} />
              <ReferenceLine y={0} stroke="#4b5563" strokeDasharray="3 3" />
              <Tooltip
                contentStyle={TOOLTIP_STYLE}
                labelStyle={{ color: '#9ca3af' }}
                labelFormatter={closedLabel}
                formatter={(value) => [fmtRoll(Number(value)), 'rolling-20 mean']}
              />
              <Line type="linear" dataKey="roll" name="roll" stroke="#f59e0b" strokeWidth={1.5} dot={false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

/**
 * One breakdown, every bucket in its fixed order. With `onPick` (Playbook →
 * Analytics) a bucket with trades is a button that lists them and the picked
 * one is highlighted; without it, it renders as on the setup page.
 */
export function BucketTable({ title, caption, buckets, onPick, picked = null }: {
  title: string;
  caption?: string;
  buckets: StatsBucket[];
  onPick?: (key: string) => void;
  picked?: string | null;
}) {
  return (
    <div className="border border-gray-800 rounded overflow-hidden">
      <div className="px-3 pt-2.5 pb-1.5">
        <div className={SMALL_LABEL}>{title}</div>
        {caption && <div className="text-xs text-gray-500 mt-0.5">{caption}</div>}
      </div>
      <table className="w-full text-left text-sm font-mono">
        <thead className="border-y border-gray-800 bg-gray-900/80 text-xs text-gray-500">
          <tr>
            <th className="px-3 py-1 font-normal" />
            <th className="px-2 py-1 font-normal text-right">n</th>
            <th className="px-2 py-1 font-normal text-right">Win</th>
            <th className="px-2 py-1 font-normal text-right">Exp R</th>
            <th className="px-3 py-1 font-normal text-right">Net</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((b) => {
            const empty = b.stats.n === 0;
            // An expectancy in R over fewer than two trades with an R isn't one: '—' (the value in the title).
            const fewR = b.stats.r_count < 2;
            const expR = b.stats.expectancy_r;
            const pick = onPick && !empty ? () => onPick(b.key) : null;
            const isPicked = pick != null && picked === b.key;
            return (
              <tr
                key={b.key}
                className={`border-b border-gray-800/60 last:border-0 ${empty ? 'text-gray-600' : 'text-gray-200'}${pick ? ' cursor-pointer hover:bg-gray-800/40' : ''}${isPicked ? ' bg-gray-800/60' : ''}`}
                onClick={pick ?? undefined}
              >
                <td className="px-3 py-1 font-sans">
                  {pick ? (
                    // The row takes clicks; this button is its keyboard way in.
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); pick(); }}
                      aria-pressed={isPicked}
                      title={`List the ${b.stats.n} trade${b.stats.n === 1 ? '' : 's'} in "${b.label}"`}
                      className={`text-left rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${isPicked ? 'text-sky-200' : ''}`}
                    >
                      {b.label}
                    </button>
                  ) : b.label}
                </td>
                <td className="px-2 py-1 text-right">{b.stats.n}</td>
                <td className="px-2 py-1 text-right">{empty ? '—' : winRateText(b.stats.win_rate)}</td>
                <td
                  className={`px-2 py-1 text-right whitespace-nowrap ${empty ? '' : fewR || expR == null ? 'text-gray-500' : pnlColor(expR)}`}
                  title={!empty && fewR ? `R on ${b.stats.r_count} of ${b.stats.n}${expR != null ? ` (${signedR(expR)})` : ''}: fewer than 2 trades with an R` : undefined}
                >
                  {empty || fewR ? '—' : (
                    <>{signedR(expR)}{rCoverageText(b.stats) && <span className="text-xs text-gray-500"> {rCoverageText(b.stats)}</span>}</>
                  )}
                </td>
                <td className={`px-3 py-1 text-right ${!empty ? pnlColor(b.stats.net) : ''}`}>{empty ? '—' : signedWhole(b.stats.net)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
