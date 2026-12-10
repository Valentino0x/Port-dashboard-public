import type { ReactNode } from 'react';
import type { TripContext, TripSession, TripPattern } from '../types';
import { formatSignedCurrency } from '../utils/format';

/**
 * A round trip's automatic context (src/db/trip-context.ts) as a row of
 * small chips — only the readings worth a glance — with everything in the
 * tooltip. Nothing here was typed by the trader.
 */
const SESSION: Record<TripSession, string> = {
  pre: 'pre-mkt', open: '9:30–10', morning: '10–11:30', midday: '11:30–2', afternoon: '2–3:30', close: '3:30–4', after: 'after hrs',
};

const PATTERN_CLS: Record<TripPattern, string> = {
  breakout: 'bg-sky-500/15 text-sky-300',
  pullback: 'bg-sky-500/15 text-sky-300',
  trend: 'bg-sky-500/10 text-sky-400',
  extended: 'bg-amber-500/15 text-amber-300',
  'counter-trend': 'bg-amber-500/15 text-amber-300',
  choppy: 'bg-gray-700/60 text-gray-400',
};

const clock = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = String(minutes % 60).padStart(2, '0');
  return `${((h + 11) % 12) + 1}:${m} ${h < 12 ? 'AM' : 'PM'}`;
};
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const signed = (x: number, digits = 1) => `${x >= 0 ? '+' : ''}${x.toFixed(digits)}`;
const k = (n: number) => `$${(Math.abs(n) / 1000).toFixed(1)}k`;

/** Every reading, one line per group, for the tooltip. */
export function contextSummary(c: TripContext): string {
  const lines: string[] = [];
  if (c.entryEt) {
    const day = c.closesBefore ? `day P&L at entry ${formatSignedCurrency(c.dayPnlAtEntry ?? 0)} (${c.closesBefore} close${c.closesBefore === 1 ? '' : 's'})` : 'nothing closed yet that day';
    lines.push(`Entry ${clock(c.entryEt.minutes)} ET ${c.weekday} · ${ordinal(c.entryOfDay ?? 1)} entry of the day · ${day}`);
    const beh: string[] = [];
    if (c.afterLoss) beh.push('first entry ≤ 30 min after a losing close');
    if (c.reentryAfterLoss) beh.push(`re-entered after its own losing close (the re-entries made ${formatSignedCurrency(c.reentryPnl ?? 0)})`);
    if (c.sizeVsUsual != null) beh.push(`first fill ${c.sizeVsUsual.toFixed(1)}× usual size`);
    if (beh.length) lines.push(beh.join(' · '));
  } else {
    lines.push('No fill times recorded');
  }
  if (c.chart) {
    const ch = c.chart;
    const parts = [
      `${ch.trend === 'up' ? 'uptrend' : ch.trend === 'down' ? 'downtrend' : 'mixed trend'}${ch.withTrend ? ` (${ch.withTrend === 'mixed' ? 'no clear side' : `${ch.withTrend} it`})` : ''}`,
      ch.extensionAtr != null ? `${signed(ch.extensionAtr)} ATR from the 10 EMA` : null,
      ch.gapPct != null ? `gap ${signed(ch.gapPct)}% your way` : null,
      ch.rsVsSpy != null ? `RS ${signed(ch.rsVsSpy, 0)} pts vs SPY (20d, your way)` : null,
      ch.pattern ? `→ ${ch.pattern}` : null,
    ].filter(Boolean);
    lines.push(`Chart at the ${ch.session} close: ${parts.join(', ')}`);
  } else {
    lines.push('No daily bars for the underlying');
  }
  if (c.market) lines.push(`Market: SPY ${c.market.spyAbove50 ? 'above' : 'below'} its 50-day${c.market.vix != null ? ` · VIX ${c.market.vix.toFixed(1)}` : ''}`);
  const sig: string[] = [];
  sig.push(!c.ideaCovered ? 'Idea Engine: before the first scan' : c.idea ? `Idea Engine: ${c.idea.setupName} (scanned ${c.idea.scanDate})` : 'Idea Engine: no hit in the 7 days before');
  sig.push(c.screens == null ? 'Screens: no data' : c.screens.length ? `Screens: ${c.screens.join(', ')}` : 'Screens: none');
  if (c.flowCovered) sig.push(c.flow ? `Flow: @${c.flow.handle} ${c.flow.strike}${c.flow.right} ${c.flow.side}, ${c.flow.hoursBefore.toFixed(1)}h before` : 'Flow: none in the 48h before');
  lines.push(sig.join(' · '));
  return lines.join('\n');
}

function Chip({ cls, children }: { cls: string; children: ReactNode }) {
  return <span className={`px-1 rounded text-[9px] font-mono whitespace-nowrap ${cls}`}>{children}</span>;
}

export default function TripContextChips({ context: c }: { context: TripContext | null | undefined }) {
  if (!c) return null;
  const chips: ReactNode[] = [];
  if (c.session) chips.push(<Chip key="s" cls="bg-gray-800 text-gray-400">{SESSION[c.session]}</Chip>);
  if (c.reentryAfterLoss) chips.push(<Chip key="re" cls="bg-red-500/20 text-red-300">re-entry after loss</Chip>);
  if (c.afterLoss) chips.push(<Chip key="al" cls="bg-amber-500/15 text-amber-300">≤30m after loss</Chip>);
  if (c.entryOfDay != null && c.entryOfDay >= 4) chips.push(<Chip key="n" cls={c.entryOfDay >= 7 ? 'bg-amber-500/15 text-amber-300' : 'bg-gray-800 text-gray-400'}>{ordinal(c.entryOfDay)} today</Chip>);
  if (c.closesBefore && c.dayPnlAtEntry != null && c.dayPnlAtEntry <= -2500) chips.push(<Chip key="d" cls="bg-red-500/15 text-red-300">down {k(c.dayPnlAtEntry)}</Chip>);
  if (c.sizeVsUsual != null && c.sizeVsUsual > 1.5) chips.push(<Chip key="z" cls="bg-amber-500/15 text-amber-300">{c.sizeVsUsual.toFixed(1)}× size</Chip>);
  if (c.chart?.pattern) chips.push(<Chip key="p" cls={PATTERN_CLS[c.chart.pattern]}>{c.chart.pattern}</Chip>);
  if (c.idea) chips.push(<Chip key="i" cls="bg-amber-500/10 text-amber-400">scan hit</Chip>);
  if (c.screens?.length) chips.push(<Chip key="sc" cls="bg-violet-500/15 text-violet-300">{c.screens[0]}{c.screens.length > 1 ? ` +${c.screens.length - 1}` : ''}</Chip>);
  if (c.flow) chips.push(<Chip key="f" cls="bg-sky-500/15 text-sky-300">flow {c.flow.hoursBefore < 1 ? '<1' : Math.round(c.flow.hoursBefore)}h</Chip>);
  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap gap-0.5 mt-0.5 cursor-help" title={contextSummary(c)}>
      {chips}
    </div>
  );
}
