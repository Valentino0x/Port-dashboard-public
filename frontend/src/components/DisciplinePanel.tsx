import { useEffect, useState, type ReactNode } from 'react';
import type { DisciplineEntry, DisciplineReport, DisciplineScore } from '../types';
import { fetchRuleLedger, type LedgerItem, type LedgerRule, type RuleLedger, type ScoreWithFutures } from '../lib/ledger-types';
import { useDiscipline } from '../hooks/useActionable';
import { NAVIGATE_EVENT } from '../lib/handoff';
import { formatCurrency, formatSignedCurrency } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';
import { givebackLevel, givebackText, type Level as GivebackLevel } from './brief/checklist/format';

/**
 * The 2026-11-05 strategy review and the 2026-11-19 money map as a readout:
 * daily stop, this week's carried vs same-day P&L (the money map's weekly
 * number), dollars traded vs the monthly cap (and same-day share), same-day
 * trips outside MU, first-fill size, book beta vs QQQ, commodity futures.
 * Same numbers the alerts use (src/discipline/monitor.ts). `expanded` adds the
 * weekly scoreboard, the rule ledger (the year replayed through every rule,
 * src/discipline/ledger.ts), the month history, today's entries and the beta
 * legs (Risk tab → Discipline).
 */

const mm = (n: number) => `$${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
/** Compact signed thousands: +$12.3k / −$4.0k. */
const kSigned = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}$${(Math.abs(n) / 1000).toFixed(1)}k`;
const weekName = (w: string) => new Date(`${w}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pct = (x: number | null | undefined, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' });

type Level = 'ok' | 'warn' | 'over';
const levelOf = (ratio: number | null): Level => (ratio == null ? 'ok' : ratio >= 1 ? 'over' : ratio >= 0.75 ? 'warn' : 'ok');
const CELL: Record<Level, string> = {
  ok: 'bg-gray-900 border-gray-800',
  warn: 'bg-amber-950/40 border-amber-500/70',
  over: 'bg-red-950/60 border-red-500',
};
const VALUE: Record<Level, string> = { ok: 'text-gray-100', warn: 'text-amber-300', over: 'text-red-300' };
const BAR: Record<Level, string> = { ok: 'bg-emerald-500', warn: 'bg-amber-500', over: 'bg-red-500' };
const LEVEL_SUB: Record<GivebackLevel, string> = { ok: '', warn: 'text-amber-300', over: 'text-red-300', muted: 'text-gray-600' };
/** The strip's columns at the widest breakpoints, by how many cells it has. */
const GRID_COLS: Record<number, string> = {
  6: 'lg:grid-cols-6',
  7: 'lg:grid-cols-7',
  8: 'lg:grid-cols-4 xl:grid-cols-8',
  9: 'lg:grid-cols-5 xl:grid-cols-9',
};

function Cell({ label, value, level, ratio, sub, title }: {
  label: string; value: ReactNode; level: Level; ratio?: number | null; sub?: ReactNode; title?: string;
}) {
  return (
    <div className={`rounded-lg px-3 py-2.5 border ${CELL[level]}`} title={title}>
      {/* Two lines' height whether the label wraps or not, so every cell's value sits on one line across the strip. */}
      <div className="text-[10px] leading-tight min-h-[2.5em] font-mono uppercase tracking-[0.15em] text-gray-500">{label}</div>
      <div className={`text-lg font-semibold font-mono mt-0.5 ${VALUE[level]}`}>{value}</div>
      {ratio != null && (
        <div className="h-1 bg-gray-800 rounded mt-1.5 overflow-hidden">
          <div className={`h-full ${BAR[level]}`} style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%` }} />
        </div>
      )}
      {sub != null && <div className="text-[11px] font-mono mt-1 text-gray-500">{sub}</div>}
    </div>
  );
}

function Cells({ r }: { r: DisciplineReport }) {
  const L = r.limits;
  const stopLevel: Level = r.day.stop == null || !r.tradingDay ? 'ok' : r.day.stopHitAt || r.day.pnl <= -r.day.stop ? 'over' : levelOf(r.day.used);
  const tRatio = L.monthlyTurnoverCap ? r.turnover.dollars / L.monthlyTurnoverCap : null;
  const paceOver = L.monthlyTurnoverCap != null && r.turnover.projected != null && r.turnover.projected > L.monthlyTurnoverCap;
  const tLevel: Level = tRatio != null && tRatio >= 1 ? 'over' : (tRatio != null && tRatio >= 0.75) || paceOver ? 'warn' : 'ok';
  const sd = r.sameDay.month;
  const sdToday = r.sameDay.today.filter((t) => !t.allowed).length;
  const ff = r.firstFills.month;
  const betaRatio = L.maxBookBeta && r.beta.value != null ? r.beta.value / L.maxBookBeta : null;
  const betaLevel: Level = betaRatio == null ? 'ok' : betaRatio > 1 ? 'over' : betaRatio > 0.9 ? 'warn' : 'ok';
  const comRatio = L.maxCommodityFuturesPct ? r.commodities.pct / L.maxCommodityFuturesPct : null;
  const allowed = L.sameDayAllowed.join(', ') || 'none';
  const wk = r.scoreboard.weeks[r.scoreboard.weeks.length - 1];
  const T = r.scoreboard.target;
  const wkLevel: Level = !wk ? 'ok' : wk.sameDayTrips > 2 * T.perWeek ? 'over' : wk.sameDayTrips > T.perWeek || wk.reentries > 0 ? 'warn' : 'ok';
  // Playbook Phase 3: the giveback rule and trades opened today (absent from an older backend).
  const g = r.day.giveback;
  const tr = r.day.trades;
  const cells = 6 + (wk ? 1 : 0) + (g ? 1 : 0) + (tr ? 1 : 0);

  return (
    <div className={`grid grid-cols-2 sm:grid-cols-4 ${GRID_COLS[cells] ?? 'lg:grid-cols-7'} gap-2`}>
      <Cell
        label="Daily stop"
        level={stopLevel}
        value={r.tradingDay ? formatSignedCurrency(r.day.pnl) : '—'}
        ratio={r.tradingDay ? r.day.used : null}
        title={'Realized P&L today against the hard daily stop: trades closed today (futures by Globex session), every account. '
          + 'Open positions\' marks never count. '
          + (r.day.navPnl != null ? `Day P&L by NAV, for context: ${formatSignedCurrency(r.day.navPnl)}. ` : '')
          + 'An account that isn\'t reporting stops syncing: its closes since then are missing.'}
        sub={r.day.stop == null ? 'no stop set'
          : !r.tradingDay ? `market closed · stop ${formatCurrency(r.day.stop)}`
          : r.day.stopHitAt ? <span className="text-red-300">STOP HIT · flat, no new trades</span>
            : <>{pct(r.day.used)} of {formatCurrency(r.day.stop)}{r.day.missingAccounts.length > 0 && <span className="text-amber-400"> · {r.day.missingAccounts.join(', ')} not reporting</span>}</>}
      />
      {g && (
        <Cell
          label="Giveback"
          level={givebackLevel(g)}
          value={g.givenBackPct != null ? `${Math.round(g.givenBackPct)}%` : '—'}
          ratio={g.pct != null && g.armed && g.givenBackPct != null ? g.givenBackPct / g.pct : null}
          title={g.pct == null
            ? 'The giveback rule is off (Playbook → Checklist → Template & settings).'
            : `Stop trading after giving back ${g.pct}% of the day's peak realized P&L, once the peak reaches ${formatCurrency(g.minPeak)}. `
              + 'Realized = trades closed today (futures by Globex session); open positions\' marks never move it. '
              + `Realized today: ${r.day.realized != null ? formatSignedCurrency(r.day.realized) : '—'}. `
              + 'The peak is the lower of two confirmed readings in a row, 9:30 AM–8 PM ET, recorded only while every account reports.'}
          sub={<span className={LEVEL_SUB[givebackText(g).level]}>{givebackText(g).text}</span>}
        />
      )}
      {tr && (
        <Cell
          label="Trades today"
          level={tr.over ? 'over' : 'ok'}
          value={tr.max != null ? `${tr.count} / ${tr.max}` : `${tr.count}`}
          ratio={tr.max ? tr.count / tr.max : null}
          title={`Trades opened today: new positions (flat → open), the legs of one order counted once; futures by Globex session. ${tr.trades.map((t) => `${t.symbol}${t.time ? ` ${clock(t.time)}` : ''}`).join(', ')}`}
          sub={tr.max == null ? 'no max' : tr.over ? <span className="text-red-300">past your max</span> : `max ${tr.max} a session`}
        />
      )}
      {wk && (
        <Cell
          label="Week: carried / same-day"
          level={wkLevel}
          value={<span className="text-base"><span className={pnlColor(wk.carriedPnl)}>{kSigned(wk.carriedPnl)}</span><span className="text-gray-600"> / </span><span className={pnlColor(wk.sameDayPnl)}>{kSigned(wk.sameDayPnl)}</span></span>}
          title={`Week of ${weekName(wk.week)}: realized P&L of trips closed this week, carried overnight vs opened and closed the same day (all instruments but crypto). `
            + `Rule 1, carry or don't trade: target is ≤ ${T.perMonth} same-day trips a month (about ${T.perWeek} a week) at ≤ $${Math.abs(T.perTrip)} avg loss per trip. `
            + `Adds this week: $${Math.round(wk.addsAboveDollars / 1000)}k above entry (${wk.addsAbove}), $${Math.round(wk.addsBelowDollars / 1000)}k below (${wk.addsBelow}).`}
          sub={<><span className={wk.sameDayTrips > T.perWeek ? 'text-amber-300' : ''}>{wk.sameDayTrips} same-day</span> (≤{T.perWeek}){wk.reentries > 0 && <span className="text-amber-300"> · {wk.reentries} re-entr{wk.reentries === 1 ? 'y' : 'ies'}</span>}</>}
        />
      )}
      <Cell
        label="Traded this month"
        level={tLevel}
        value={mm(r.turnover.dollars)}
        ratio={tRatio}
        title="Σ |cost basis| of stock + option lots closed this month, compared against your monthly turnover cap."
        sub={<>{L.monthlyTurnoverCap ? `cap ${mm(L.monthlyTurnoverCap)}` : 'no cap'} · pace <span className={paceOver ? 'text-amber-300' : ''}>{r.turnover.projected != null ? mm(r.turnover.projected) : '—'}</span></>}
      />
      <Cell
        label="Same-day share"
        level={r.turnover.sameDayShare != null && r.turnover.sameDayShare > 0.5 ? 'warn' : 'ok'}
        value={pct(r.turnover.sameDayShare)}
        title="Share of this month's dollars traded whose lots opened and closed on the same day."
        sub={<>{mm(r.turnover.sameDayDollars)} · P&L <span className={pnlColor(r.turnover.sameDayPnl)}>{formatSignedCurrency(r.turnover.sameDayPnl)}</span></>}
      />
      <Cell
        label={`Same-day ex-${allowed}`}
        level={sdToday > 0 ? 'over' : sd.outsideTrips > 0 ? 'warn' : 'ok'}
        value={`${sd.outsideTrips} trip${sd.outsideTrips === 1 ? '' : 's'}`}
        title={`Round trips opened and closed the same day outside ${allowed}, this month.`}
        sub={<><span className={pnlColor(sd.outsidePnl)}>{formatSignedCurrency(sd.outsidePnl)}</span>{sdToday > 0 && <span className="text-red-300"> · {sdToday} today</span>}</>}
      />
      <Cell
        label="First fill (median)"
        level={L.maxFirstFill != null && ff.median != null && ff.median > L.maxFirstFill ? 'over' : ff.over > 0 ? 'warn' : 'ok'}
        value={ff.median != null ? formatCurrency(ff.median) : '—'}
        title="Median size of each new trip's first fill this month against your configured starter-size cap."
        sub={<>{ff.count} new · {ff.over} over {L.maxFirstFill != null ? formatCurrency(L.maxFirstFill) : '—'}{L.flagMixedTrend && ff.mixedTrend > 0 && <span className="text-amber-300"> · {ff.mixedTrend} mixed-trend</span>}</>}
      />
      <Cell
        label="Book vs QQQ"
        level={betaLevel}
        value={r.beta.value != null ? `${r.beta.value.toFixed(2)}x` : '—'}
        title="Σ (delta dollars × 120-day beta vs QQQ) / NAV."
        sub={<>limit {L.maxBookBeta != null ? `${L.maxBookBeta}x` : 'off'}{r.commodities.notional > 0 && <> · <span className={comRatio != null && comRatio >= 1 ? 'text-red-300' : ''}>cmdty {r.commodities.pct.toFixed(0)}%</span></>}</>}
      />
    </div>
  );
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const kUsd = (n: number) => (Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n / 1000)}k`);
const otmText = (otm: number) => (otm < 0 ? `${(-otm * 100).toFixed(0)}% ITM` : `${(otm * 100).toFixed(0)}% OTM`);
const price = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Names in first-seen order, repeats folded: "MU ×2". */
function counted(names: string[]): string[] {
  const m = new Map<string, number>();
  for (const n of names) m.set(n, (m.get(n) ?? 0) + 1);
  return [...m].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
}

interface RuleRow { key: string; critical: boolean; label: string; summary: ReactNode; items: string[] }

/**
 * Today's breaks, one row per rule. What the tiles already show (the stop
 * itself, turnover, beta, commodities) isn't repeated here.
 */
function ruleRows(r: DisciplineReport): RuleRow[] {
  const L = r.limits;
  const rows: RuleRow[] = [];
  const after = r.day.entriesAfterStop;
  if (r.day.stopHitAt && after.length) {
    rows.push({
      key: 'after-stop', critical: true, label: `After the stop (${clock(r.day.stopHitAt)})`,
      summary: `${after.length} · ${kUsd(after.reduce((s, e) => s + e.dollars, 0))}`,
      items: counted(after.map((e) => e.symbol)),
    });
  }
  const re = r.reentries.today;
  if (re.length) {
    // One item per name: how many times back in, and the loss that came first.
    const byName = new Map<string, { n: number; loss: number }>();
    for (const x of re) {
      const v = byName.get(x.entry.underlying);
      if (v) v.n++; else byName.set(x.entry.underlying, { n: 1, loss: x.lossesBefore });
    }
    rows.push({
      key: 'reentry', critical: false, label: 'Re-entry after a loss',
      summary: `${re.length} · ${kUsd(re.reduce((s, x) => s + x.entry.dollars, 0))}`,
      items: [...byName].map(([u, v]) => `${u}${v.n > 1 ? ` ×${v.n}` : ''} after ${formatSignedCurrency(v.loss)}`),
    });
  }
  const sd = r.sameDay.today.filter((t) => !t.allowed);
  if (sd.length) {
    const net = sd.reduce((s, t) => s + t.pnl, 0);
    rows.push({
      key: 'same-day', critical: false, label: `Same-day ex-${L.sameDayAllowed.join(', ') || 'none'}`,
      summary: <>{sd.length} · <span className={pnlColor(net)}>{formatSignedCurrency(net)}</span></>,
      items: sd.map((t) => `${t.underlying} ${formatSignedCurrency(t.pnl)}`),
    });
  }
  const big = r.firstFills.today.filter((e) => e.over);
  if (big.length && L.maxFirstFill != null) {
    rows.push({
      key: 'size', critical: false, label: `First fill over ${kUsd(L.maxFirstFill)}`,
      summary: `${big.length}`, items: big.map((e) => `${e.symbol} ${kUsd(e.dollars)}`),
    });
  }
  const mixed = L.flagMixedTrend ? r.firstFills.today.filter((e) => e.trend === 'mixed') : [];
  if (mixed.length) {
    rows.push({ key: 'mixed', critical: false, label: 'Mixed-trend entries', summary: `${mixed.length}`, items: counted(mixed.map((e) => e.symbol)) });
  }
  // The money map's rules 2–4.
  const pb = r.playbook;
  if (!pb) return rows;
  const down = L.flagAveragingDown !== false ? pb.averagingDown.today : [];
  if (down.length) {
    rows.push({
      key: 'avg-down', critical: false, label: 'Averaging down (rule 2)',
      summary: `${down.length} · ${kUsd(down.reduce((s, e) => s + e.dollars, 0))}`,
      items: counted(down.map((e) => e.symbol)),
    });
  }
  const calls = L.flagNearMoneyCalls !== false ? pb.nearMoneyCalls.today : [];
  if (calls.length) {
    rows.push({
      key: 'near-call', critical: false, label: 'Near-money long calls (3)',
      summary: `${calls.length} · ${kUsd(calls.reduce((s, c) => s + c.entry.dollars, 0))}`,
      items: calls.map((c) => `${c.entry.symbol} ${otmText(c.otm)}, ${c.dte}d`),
    });
  }
  const futLoss = L.flagFuturesAfterLoss !== false ? pb.futuresAfterLoss.today : [];
  if (futLoss.length) {
    const byFam = new Map<string, number>();
    for (const f of futLoss) byFam.set(f.family, f.weekPnl);
    rows.push({
      key: 'fut-week', critical: false, label: 'Futures after a losing week',
      summary: `${futLoss.length}`,
      items: [...byFam].map(([fam, pnl]) => `/${fam} (week ${formatSignedCurrency(pnl)})`),
    });
  }
  const lim = pb.futuresSize.limit;
  const heavy = lim != null ? pb.futuresSize.instruments.filter((f) => f.multiple > lim) : [];
  if (heavy.length) {
    rows.push({
      key: 'fut-size', critical: false, label: `Futures over ${lim}x NAV (4)`,
      summary: `${heavy.length}`,
      items: heavy.map((f) => `/${f.family} ${f.multiple.toFixed(1)}x (${kUsd(f.notional)})`),
    });
  }
  return rows;
}

function TodayRules({ r }: { r: DisciplineReport }) {
  const rows = ruleRows(r);
  if (!rows.length) return null;
  return (
    <div className="mt-2 rounded-lg border border-gray-800 bg-gray-900/40 px-3 py-1.5">
      {rows.map((row) => (
        <div key={row.key} className="flex items-baseline gap-3 py-0.5 text-xs font-mono min-w-0">
          <span className={`shrink-0 w-44 text-[10px] uppercase tracking-wider ${row.critical ? 'text-red-300' : 'text-amber-300'}`}>{row.label}</span>
          <span className="shrink-0 w-28 text-gray-200">{row.summary}</span>
          <span className="truncate text-gray-400" title={row.items.join(' · ')}>{row.items.join(' · ')}</span>
        </div>
      ))}
    </div>
  );
}

function ScoreRow({ label, s, target, perMonth, bold }: { label: string; s: DisciplineScore; target: number; perMonth?: number; bold?: boolean }) {
  const perTrip = s.sameDayTrips ? s.sameDayPnl / s.sameDayTrips : null;
  return (
    <tr className={`border-b border-gray-800/60 text-gray-300 ${bold ? 'font-semibold border-t border-gray-700' : ''}`}>
      <td className="px-2 py-1">{label}</td>
      <td className={`px-2 py-1 text-right ${pnlColor(s.carriedPnl)}`}>{formatSignedCurrency(s.carriedPnl)}</td>
      <td className={`px-2 py-1 text-right ${pnlColor(s.sameDayPnl)}`}>{formatSignedCurrency(s.sameDayPnl)}</td>
      <td className="px-2 py-1 text-right">
        {s.sameDayTrips}
        {perMonth != null && <span className="text-gray-500"> ({Math.round(s.sameDayTrips / perMonth)}/mo)</span>}
      </td>
      <td className={`px-2 py-1 text-right ${perTrip != null && perTrip < 2 * target ? 'text-amber-300' : 'text-gray-400'}`} title="Twice the target (about −$300 a trip) or worse shows amber">{perTrip != null ? formatSignedCurrency(perTrip) : '—'}</td>
      <td className={`px-2 py-1 text-right ${s.reentries > 0 ? 'text-amber-300' : 'text-gray-500'}`}>{s.reentries}</td>
      <td className="px-2 py-1 text-right text-emerald-300/90">{s.addsAboveDollars ? kUsd(s.addsAboveDollars) : '—'}</td>
      <td className={`px-2 py-1 text-right ${s.addsBelowDollars > s.addsAboveDollars ? 'text-amber-300' : 'text-gray-400'}`}>{s.addsBelowDollars ? kUsd(s.addsBelowDollars) : '—'}</td>
    </tr>
  );
}

function Scoreboard({ r }: { r: DisciplineReport }) {
  const sb = r.scoreboard;
  const T = sb.target;
  return (
    <div className="lg:col-span-2">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Scoreboard by week · the 11/19 money map</div>
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className="text-left px-2 py-1 font-normal">Week of</th>
            <th className="text-right px-2 py-1 font-normal">Carried</th>
            <th className="text-right px-2 py-1 font-normal">Same-day</th>
            <th className="text-right px-2 py-1 font-normal">Same-day trips</th>
            <th className="text-right px-2 py-1 font-normal">Per trip</th>
            <th className="text-right px-2 py-1 font-normal" title="Entries in a name after a losing close in it the same day">Re-entries</th>
            <th className="text-right px-2 py-1 font-normal" title="Stock and option adds priced above the position's average entry (below, for a short)">Added above</th>
            <th className="text-right px-2 py-1 font-normal" title="Adds at or below the average entry: averaging down">Added below</th>
          </tr>
        </thead>
        <tbody>
          {[...sb.weeks].reverse().map((w) => (
            <ScoreRow key={w.week} label={`${weekName(w.week)}${w.week === sb.week ? ' (this week)' : ''}`} s={w} target={T.perTrip} />
          ))}
          <ScoreRow label={`${sb.ytd.from.slice(0, 4)} to date`} s={sb.ytd} target={T.perTrip} perMonth={sb.ytd.months} bold />
        </tbody>
      </table>
      <div className="text-[11px] text-gray-500 mt-2 space-y-1">
        <div>
          <span className="text-gray-400">Rule 1, carry or don't trade:</span> target ≤ {T.perMonth} same-day trips a month (about {T.perWeek} a week) at ≤ {formatSignedCurrency(T.perTrip)} per trip. Avoid same-day re-entries into names you were stopped out of.
          <span className="text-gray-400"> Rule 2:</span> add only above your entry.
        </div>
        {r.playbook && (
          <div>
            <span className="text-gray-400">Rules 2–4 alert at entry.</span> This year: {r.playbook.averagingDown.ytd} adds against the average entry ({kUsd(r.playbook.averagingDown.ytdDollars)})
            {(sb.ytd as ScoreWithFutures).futuresAddsBelow != null && <>, plus {(sb.ytd as ScoreWithFutures).futuresAddsBelow} futures adds against the average of the account's position in that instrument and month ({(sb.ytd as ScoreWithFutures).futuresAddsAbove ?? 0} above it)</>};
            {' '}{r.playbook.nearMoneyCalls.ytd} buys of calls with 60+ days struck within 10% of the price ({kUsd(r.playbook.nearMoneyCalls.ytdDollars)});
            {' '}{r.playbook.futuresAfterLoss.ytd} futures entries after a losing week in the instrument.
          </div>
        )}
        <div>
          A trip is one account and contract, dated by its last exit; same-day = opened and last closed on the same ET day, so in-and-outs in one contract that day are one trip.
          All instruments but crypto, live accounts only. Adds count stocks and options (futures are rule 4's).
          {sb.ytd.addsUnknownDollars > 0 && <> {kUsd(sb.ytd.addsUnknownDollars)} of adds this year went to positions opened before the fills begin, average entry unknown.</>}
        </div>
      </div>
    </div>
  );
}

const shortDate = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const itemText = (it: LedgerItem) => `${it.symbol} ${shortDate(it.date)} ${it.accountTag} ${kSigned(it.flaggedPnl + (it.laterPnl ?? 0))}`;
const itemTitle = (it: LedgerItem) =>
  `${it.date} ${it.accountTag} ${it.symbol}: ${it.detail}. Flagged lots ${formatSignedCurrency(it.flaggedPnl)}`
  + `${it.laterPnl ? ` (+ ${formatSignedCurrency(it.laterPnl)} closed after the year)` : ''}; `
  + `whole trip ${formatSignedCurrency(it.tripPnl)}${it.tripOpen ? ` (${it.tripOpen} → ${it.tripClose})` : ''}`
  + `${it.alerted === true ? '; alerted' : it.alerted === false ? (it.covered ? '; no alert' : '; no rule alerts on this') : ''}`;

function AlertCell({ r, alertsFrom }: { r: LedgerRule; alertsFrom: string }) {
  const a = r.alerts;
  if (!a.flagged) return <span className="text-gray-600">—</span>;
  const missed = a.flagged - a.alerted;
  const liveLater = a.live.from && a.live.from > alertsFrom;
  return (
    <span title={`Flags dated ${alertsFrom} or later, and how many pushed an alert (dedupe keys in the alerts table).`
      + `${a.first ? ` This kind first alerted ${a.first} UTC.` : ' This kind has never alerted.'}`
      + `${a.notCovered ? ` ${a.notCovered} of them are flags no live rule alerts on.` : ''}`}>
      <span className={missed > 0 ? 'text-amber-300' : 'text-gray-300'}>{a.alerted}/{a.flagged}</span>
      <span className="text-gray-600"> since {shortDate(alertsFrom)}</span>
      {liveLater && <span className="text-gray-500"> · {a.live.alerted}/{a.live.flagged} since {shortDate(a.live.from!)}</span>}
      {a.notCovered > 0 && <span className="text-gray-600"> · {a.notCovered} no rule</span>}
    </span>
  );
}

/**
 * The year replayed through every rule: each flagged entry joined to its
 * round trip by fill id, what the flagged lots themselves made, the whole
 * trips around them, the year without the flagged lots (and, marked as
 * hindsight, without the whole trips), and whether the live alert fired.
 */
function RuleLedgerTable() {
  const [ledger, setLedger] = useState<RuleLedger | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => fetchRuleLedger()
      .then((l) => { if (live) { setLedger(l); setError(null); } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => { live = false; clearInterval(t); };
  }, []);
  if (error && !ledger) return <div className="lg:col-span-2 text-xs text-red-400">Rule ledger failed: {error}</div>;
  if (!ledger) return <div className="lg:col-span-2 text-xs text-gray-600">Replaying the year through the rules…</div>;
  const L = ledger;
  return (
    <div className="lg:col-span-2">
      <div className="flex items-baseline justify-between gap-3 flex-wrap mb-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Rule ledger · {L.year} replayed through every rule</div>
        <div className="text-[11px] font-mono text-gray-500">
          fills from {shortDate(L.from)} · {L.year} realized <span className={pnlColor(L.yearPnl)}>{formatSignedCurrency(L.yearPnl)}</span> over {L.yearTrips.toLocaleString('en-US')} trips (live accounts)
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className="text-left px-2 py-1 font-normal">Rule</th>
              <th className="text-right px-2 py-1 font-normal" title="Entries (or same-day trips) the rule flags this year; open = nothing closed yet">Flagged</th>
              <th className="text-right px-2 py-1 font-normal" title="Distinct round trips holding the flagged lots">Trips</th>
              <th className="text-right px-2 py-1 font-normal" title="P&L of the flagged lots themselves: the breach's own money">Flagged lots</th>
              <th className="text-right px-2 py-1 font-normal" title="P&L of the whole round trips the flags sit in">Whole trips</th>
              <th className="text-right px-2 py-1 font-normal" title="The year's realized P&L without the flagged lots themselves: what the breaches made">{L.year} w/o lots</th>
              <th className="text-right px-2 py-1 font-normal" title="Hindsight: the year without the whole trips, which also drops what happened before the flag (hover a row for why)">w/o trips°</th>
              <th className="text-left px-2 py-1 font-normal" title="The five worst flags by their own lots' P&L">Worst</th>
              <th className="text-left px-2 py-1 font-normal">Alerted</th>
            </tr>
          </thead>
          <tbody>
            {L.rules.map((r) => (
              <tr key={r.key} className="border-b border-gray-800/60 text-gray-300 align-top">
                <td className="px-2 py-1 whitespace-nowrap" title={r.note}>
                  <span className="text-gray-600">{/^\d$/.test(r.rule) ? `${r.rule} · ` : r.rule === 'stop' ? 'stop · ' : ''}</span>{r.label}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">{r.flagged}{r.open > 0 && <span className="text-gray-600"> ({r.open} open)</span>}</td>
                <td className="px-2 py-1 text-right">{r.trips}</td>
                <td className={`px-2 py-1 text-right ${pnlColor(r.flaggedPnl)}`}>
                  {r.flagged ? kSigned(r.flaggedPnl) : '—'}
                  {Boolean(r.laterPnl) && (
                    <span className="text-gray-600" title={`Flagged lots that closed after ${L.year} (a December entry sold in January): later years' money, in none of ${L.year}'s figures`}>
                      {' '}({kSigned(r.laterPnl!)} later)
                    </span>
                  )}
                </td>
                <td className={`px-2 py-1 text-right ${pnlColor(r.tripPnl)}`}>{r.trips ? kSigned(r.tripPnl) : '—'}</td>
                <td className={`px-2 py-1 text-right ${pnlColor(r.yearWithoutLots)}`}>{r.flagged ? kSigned(r.yearWithoutLots) : '—'}</td>
                <td className="px-2 py-1 text-right text-gray-500" title={r.caveat ?? 'Hindsight: drops the whole round trips the flags sit in.'}>
                  {r.trips ? kSigned(r.yearWithout) : '—'}{r.caveat && <span className="text-amber-300/70">*</span>}
                </td>
                <td className="px-2 py-1 max-w-[22rem]">
                  <div className="truncate text-gray-400" title={r.worst.map(itemTitle).join('\n')}>
                    {r.worst.length ? r.worst.slice(0, 3).map(itemText).join(' · ') : '—'}
                  </div>
                </td>
                <td className="px-2 py-1 whitespace-nowrap"><AlertCell r={r} alertsFrom={L.alertsFrom} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-[11px] text-gray-500 mt-2 space-y-1">
        <div>
          Joined by fill id, never by date: an entry's opening fills are the first half of its lots' trade ids, and the lots group into the journal's round trips.
          Flagged lots = what the flagged entries themselves made; whole trips = the round trips they sit in (one trip can count under several rules, so the rows don't add up).
          ° Without the whole trips is hindsight: an add or a re-entry only happens after the trade went against you, so it also drops the loss before the flag
          and same-day vs carried is itself an outcome (stopped-out trades naturally close faster). * hover for the rule's caveat.
          Futures are dated by Globex session (6 PM → 5 PM ET; Sunday evening is Monday); a futures trip is same-day when it stays in one session or one ET date.
        </div>
        <div>
          Same-day trips by account: {L.sameDayByAccount.map((a, i) => (
            <span key={a.accountTag}>{i > 0 ? ' · ' : ''}{a.accountTag} {a.trips} (<span className={pnlColor(a.pnl)}>{kSigned(a.pnl)}</span>)</span>
          ))}.
          {L.eveningFutures.trips > 0 && <> {L.eveningFutures.trips} futures trips entered in the evening and closed the next morning count as same-session ({kSigned(L.eveningFutures.pnl)}).</>}
        </div>
      </div>
    </div>
  );
}

function Expanded({ r }: { r: DisciplineReport }) {
  // Today's entries: every new trip, plus adds that came after the stop or after a loss in the name.
  const afterStop = new Set(r.day.entriesAfterStop.map((e) => e.fillId));
  const reentry = new Map(r.reentries.today.map((x) => [x.entry.fillId, x]));
  const byId = new Map<string, DisciplineEntry>(r.firstFills.today.map((e) => [e.fillId, e]));
  for (const e of r.day.entriesAfterStop) if (!byId.has(e.fillId)) byId.set(e.fillId, e);
  for (const x of r.reentries.today) if (!byId.has(x.entry.fillId)) byId.set(x.entry.fillId, x.entry);
  const pb = r.playbook;
  const avgDown = new Set((pb?.averagingDown.today ?? []).map((e) => e.fillId));
  const nearCall = new Map((pb?.nearMoneyCalls.today ?? []).map((c) => [c.entry.fillId, c]));
  const futLoss = new Map((pb?.futuresAfterLoss.today ?? []).map((f) => [f.entry.fillId, f]));
  for (const e of pb?.averagingDown.today ?? []) if (!byId.has(e.fillId)) byId.set(e.fillId, e);
  for (const c of pb?.nearMoneyCalls.today ?? []) if (!byId.has(c.entry.fillId)) byId.set(c.entry.fillId, c.entry);
  for (const f of pb?.futuresAfterLoss.today ?? []) if (!byId.has(f.entry.fillId)) byId.set(f.entry.fillId, f.entry);
  const entries = [...byId.values()].sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''));
  const trips = r.sameDay.today;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mt-6">
      <Scoreboard r={r} />
      <RuleLedgerTable />
      <div>
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">By month (stocks + options, by close)</div>
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className="text-left px-2 py-1 font-normal">Month</th>
              <th className="text-right px-2 py-1 font-normal">Traded</th>
              <th className="text-right px-2 py-1 font-normal">Same-day</th>
              <th className="text-right px-2 py-1 font-normal">P&L</th>
              <th className="text-right px-2 py-1 font-normal">Same-day P&L</th>
            </tr>
          </thead>
          <tbody>
            {[...r.turnover.history].reverse().map((m) => (
              <tr key={m.month} className="border-b border-gray-800/60 text-gray-300">
                <td className="px-2 py-1">{monthName(m.month)}</td>
                <td className={`px-2 py-1 text-right ${r.limits.monthlyTurnoverCap && m.dollars > r.limits.monthlyTurnoverCap ? 'text-red-300' : ''}`}>{mm(m.dollars)}</td>
                <td className="px-2 py-1 text-right">{pct(m.sameDayShare)}</td>
                <td className={`px-2 py-1 text-right ${pnlColor(m.pnl)}`}>{formatSignedCurrency(m.pnl)}</td>
                <td className={`px-2 py-1 text-right ${pnlColor(m.sameDayPnl)}`}>{formatSignedCurrency(m.sameDayPnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-[11px] text-gray-500 mt-2">
          Monthly stock + option turnover and same-day share compared against your configured cap.
          {r.turnover.futuresNotional > 0 && <> Futures notional this month, not in the cap: {mm(r.turnover.futuresNotional)}.</>}
        </div>
      </div>

      <div>
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Book vs QQQ: largest legs</div>
        <table className="w-full text-xs font-mono">
          <thead className="text-gray-500 uppercase">
            <tr className="border-b border-gray-800">
              <th className="text-left px-2 py-1 font-normal">Position</th>
              <th className="text-right px-2 py-1 font-normal">Delta $</th>
              <th className="text-right px-2 py-1 font-normal">Beta</th>
              <th className="text-right px-2 py-1 font-normal">QQQ $</th>
            </tr>
          </thead>
          <tbody>
            {r.beta.top.map((l) => (
              <tr key={l.symbol} className="border-b border-gray-800/60 text-gray-300">
                <td className="px-2 py-1">{l.symbol}{l.approx && <span className="text-gray-600" title="Delta or underlying price missing; ±0.5 delta used"> ≈</span>}</td>
                <td className="px-2 py-1 text-right">{formatSignedCurrency(l.deltaDollars)}</td>
                <td className="px-2 py-1 text-right">{l.beta != null ? l.beta.toFixed(2) : '—'}</td>
                <td className="px-2 py-1 text-right">{l.qqqDollars != null ? formatSignedCurrency(l.qqqDollars) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {r.beta.uncoveredDollars > 0 && (
          <div className="text-[11px] text-gray-500 mt-2">{formatCurrency(r.beta.uncoveredDollars)} of delta has no beta (no daily bars) and is left out.</div>
        )}
        {pb && pb.futuresSize.instruments.length > 0 && (
          <div className="text-[11px] text-gray-500 mt-2">
            Futures per instrument (rule 4, limit {pb.futuresSize.limit != null ? `${pb.futuresSize.limit}x NAV` : 'off'}):{' '}
            {pb.futuresSize.instruments.map((f, i) => (
              <span key={f.family} className={pb.futuresSize.limit != null && f.multiple > pb.futuresSize.limit ? 'text-amber-300' : 'text-gray-400'}>
                {i > 0 ? ' · ' : ''}/{f.family} {f.multiple.toFixed(2)}x ({kUsd(f.notional)})
              </span>
            ))}
          </div>
        )}
      </div>

      {(entries.length > 0 || trips.length > 0) && (
        <div className="lg:col-span-2">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Today</div>
          <table className="w-full text-xs font-mono">
            <tbody>
              {entries.map((e) => (
                <tr key={e.fillId} className="border-b border-gray-800/60 text-gray-300">
                  <td className="px-2 py-1 w-16 text-gray-500">{e.time ? clock(e.time) : ''}</td>
                  <td className="px-2 py-1"><AccountTag tag={e.accountTag} /></td>
                  <td className="px-2 py-1">
                    {e.first ? `new ${e.side === 'buy' ? 'long' : 'short'}` : 'add'} {e.symbol}
                    {e.fills > 1 && <span className="text-gray-600"> ({e.fills} fills)</span>}
                  </td>
                  <td className={`px-2 py-1 text-right ${e.over ? 'text-amber-300' : ''}`}>{formatCurrency(e.dollars)}</td>
                  <td className={`px-2 py-1 ${e.trend === 'mixed' ? 'text-amber-300' : 'text-gray-500'}`}>{e.trend ? `${e.trend} trend` : ''}</td>
                  <td className="px-2 py-1">
                    {afterStop.has(e.fillId) && <span className="text-red-300">after stop </span>}
                    {reentry.has(e.fillId) && (
                      <span className="text-amber-300" title={`Closed ${reentry.get(e.fillId)!.lossSymbol} in ${reentry.get(e.fillId)!.lossAccountTag} at ${clock(reentry.get(e.fillId)!.lossAt)}`}>
                        re-entry after {formatSignedCurrency(reentry.get(e.fillId)!.loss)}
                      </span>
                    )}
                    {avgDown.has(e.fillId) && e.avgBefore != null && (
                      <span className="text-amber-300"> averaging down ({price(e.price)} vs {price(e.avgBefore)} avg)</span>
                    )}
                    {nearCall.has(e.fillId) && (
                      <span className="text-amber-300" title={`Strike ${price(nearCall.get(e.fillId)!.strike)} vs ${price(nearCall.get(e.fillId)!.close)} close on ${nearCall.get(e.fillId)!.closeDate}`}>
                        {' '}near-money call ({otmText(nearCall.get(e.fillId)!.otm)}, {nearCall.get(e.fillId)!.dte}d)
                      </span>
                    )}
                    {futLoss.has(e.fillId) && (
                      <span className="text-amber-300"> /{futLoss.get(e.fillId)!.family} week {formatSignedCurrency(futLoss.get(e.fillId)!.weekPnl)}</span>
                    )}
                  </td>
                </tr>
              ))}
              {trips.map((t) => (
                <tr key={t.key} className={`border-b border-gray-800/60 ${t.allowed ? 'text-gray-400' : 'text-amber-200'}`}>
                  <td className="px-2 py-1 w-16" />
                  <td className="px-2 py-1"><AccountTag tag={t.accountTag} /></td>
                  <td className="px-2 py-1">same-day {t.underlying}{t.allowed ? ' (allowed)' : ''}</td>
                  <td className="px-2 py-1 text-right">{formatCurrency(t.dollars)}</td>
                  <td className={`px-2 py-1 ${pnlColor(t.pnl)}`}>{formatSignedCurrency(t.pnl)}</td>
                  <td />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function DisciplinePanel({ expanded = false }: { expanded?: boolean }) {
  const { report, error } = useDiscipline(true, expanded ? 30_000 : 60_000);
  if (error && !report) return expanded ? <div className="text-sm text-red-400">{error}</div> : null;
  if (!report) return null;
  return (
    <div className={expanded ? '' : 'px-6 py-3 border-b border-gray-800'}>
      {!expanded && (
        <div className="flex items-center justify-between mb-2">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Discipline · the 11/5 review + the 11/19 money map</div>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: { tab: 'risk' } }))}
            className="text-[10px] font-mono text-gray-500 hover:text-gray-300 underline decoration-dotted"
          >
            Risk → Discipline ↗
          </button>
        </div>
      )}
      <Cells r={report} />
      <TodayRules r={report} />
      {expanded && <Expanded r={report} />}
    </div>
  );
}
