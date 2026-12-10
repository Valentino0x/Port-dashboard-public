/**
 * Today's plan, read-only, on the Dashboard between the KPI tiles and the
 * discipline strip (Playbook Phase 3, SPEC §2.5): the bias and conviction
 * (the AI's muted beside it), the lock, the A-list with direction and stop,
 * the daily stop in $ and R, trades opened today against the max, and the
 * giveback rule. One compact GET (/api/checklist/today?compact=1) a minute
 * and on a checklist WS message. A click opens Playbook → Checklist.
 */
import type { ReactNode } from 'react';
import { useChecklistToday } from '../hooks/useChecklist';
import { openPlaybookView } from '../lib/handoff';
import { BiasChip } from './brief/checklist/AiBiasPanel';
import { etTime, givebackPlanText, noPlanText, stopText, tradesText, type Level } from './brief/checklist/format';
import type { TodayResponse } from './brief/checklist/types';
import { fmtPrice } from './playbook/tradeTypes';

const LEVEL: Record<Level, string> = { ok: 'text-gray-300', warn: 'text-amber-300', over: 'text-red-300 font-semibold', muted: 'text-gray-500' };
const DIR_SHORT = { long: 'L', short: 'S', either: 'L/S' } as const;

function RiskLine({ t }: { t: TodayResponse }) {
  const d = t.discipline;
  const g = givebackPlanText(d?.giveback, t.limits);
  return (
    <>
      <span className="text-gray-300">{stopText(t.limits?.dailyLossCap, t.limits?.riskUnitUsd)}</span>
      {d?.stop.hitAt && <span className="text-red-300 font-semibold">STOP HIT {etTime(d.stop.hitAt)}</span>}
      <span className={d?.trades.over ? 'text-red-300 font-semibold' : 'text-gray-300'}>{tradesText(d?.trades)}</span>
      <span className={LEVEL[g.level]}>giveback {g.text}</span>
    </>
  );
}

function Body({ t }: { t: TodayResponse }): ReactNode {
  if (!t.trading_day) {
    const w = t.weekly;
    return (
      <>
        <span className="text-gray-300">Market closed</span>
        {w ? (
          w.user_bias
            ? <span className="flex items-center gap-2 text-gray-400">week <BiasChip bias={w.user_bias} conviction={w.user_conviction} /></span>
            : <span className="text-gray-500">week: bias not set</span>
        ) : (
          <span className="text-gray-500">no weekly checklist yet</span>
        )}
      </>
    );
  }
  const s = t.daily;
  if (!s) {
    return (
      <>
        <span className="text-gray-400">{noPlanText(t, new Date())}</span>
        <RiskLine t={t} />
      </>
    );
  }
  const active = s.sip.filter((r) => r.status === 'active');
  const aList = active.filter((r) => r.a_list);
  return (
    <>
      {s.user_bias
        ? <BiasChip bias={s.user_bias} conviction={s.user_conviction} />
        : <span className="text-amber-300">bias not set</span>}
      {s.ai && <span className="flex items-center gap-1.5 text-gray-500">AI <BiasChip bias={s.ai.bias} conviction={s.ai.conviction} muted /></span>}
      <span className={s.locked_at ? 'text-emerald-300' : 'text-gray-500'}>{s.locked_at ? `locked ${etTime(s.locked_at)}` : 'not locked'}</span>
      <span className="text-gray-300" title={active.map((r) => r.ticker).join(' · ')}>
        A-list{' '}
        {aList.length
          ? aList.map((r, i) => (
            <span key={r.uid}>
              {i > 0 && ' · '}
              {r.ticker}{r.direction ? ` ${DIR_SHORT[r.direction]}` : ''}
              {/* An A-list name without a plan stop says so, so the next name or count never reads as its stop. */}
              {r.stop != null ? ` stop ${fmtPrice(r.stop)}` : <span className="text-amber-300/80"> no stop</span>}
            </span>
          ))
          : <span className="text-gray-500">none</span>}
      </span>
      {active.length > aList.length && (
        <span className="text-gray-500">{aList.length ? `+${active.length - aList.length} more in play` : `${active.length} in play`}</span>
      )}
      <RiskLine t={t} />
    </>
  );
}

export default function TodaysPlanCard() {
  const { today, error } = useChecklistToday(true, 60_000);
  const open = () => openPlaybookView('checklist');
  return (
    <div className="px-6 py-3 border-b border-gray-800">
      <div
        role="button"
        tabIndex={0}
        onClick={open}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}
        title="Open Playbook → Checklist"
        className="rounded-lg border border-gray-800 bg-gray-900/60 hover:border-gray-600 px-4 py-2.5 cursor-pointer outline-none focus:border-blue-600"
      >
        <div className="flex items-center gap-x-5 gap-y-1.5 flex-wrap text-sm font-mono">
          <span className="text-[10px] uppercase tracking-[0.2em] text-gray-500">Today's plan</span>
          {today ? <Body t={today} /> : error
            ? <span className="text-red-300">couldn't load the checklist: {error}</span>
            : <span className="text-gray-500">loading…</span>}
          {today && error && <span className="text-amber-300/80 text-xs">last refresh failed: {error}</span>}
        </div>
      </div>
    </div>
  );
}
