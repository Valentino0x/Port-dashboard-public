/**
 * A week's review (Playbook Phase 5, computed on read: GET
 * /api/checklist/weeks/:monday/review): the week's trades (best and worst
 * open in the Playbook), each day's calls, trades, rules and lesson, the
 * rules kept over the week ('no limit set' apart from 'not measured'), your
 * calls and the AI's (scored only when in by 10:00 ET), the setups that
 * closed trades and how their expectancy moved, and the days' lessons.
 * Shown in a weekly's section H and on the current weekly's "Last week" /
 * "Week just ended" card. Net counts each trade whole on the session it went
 * flat; the Realized column (and the trades line, where they differ) books
 * each sale on its own session, so a partial exit before the week or a trade
 * still open reads where its money was made. Reloads a second after any
 * checklist WS message; nothing here writes (the trader's own fields are
 * PostCloseReview's).
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { WS_MESSAGE_EVENT } from '../../../hooks/useActionable';
import { showInPlaybook } from '../../../lib/handoff';
import { OpenTradeContext } from '../../playbook/openTradeContext';
import { dowDate, signedWhole } from '../../playbook/loopText';
import { BTN_N, ErrorLine, SMALL_LABEL } from '../../playbook/ui';
import { pnlColor } from '../../../utils/colors';
import * as api from './api';
import { BIAS_WORD } from './format';
import { UNSCORED_LEGEND, accuracyText, biasShort } from './historyText';
import type { CallTiming, WeekDay, WeekReview, WeekTradeLine } from './reviewTypes';
import type { Bias, ChecklistWsMessage, ReviewCall } from './types';
import {
  dayRText, dayRealizedText, dayRulesText, realizedApart, rulesLine, setupLineText, tradeLineText, weekHeadline, weekNotesOf, weekReviewedLine,
  weekTradesLine,
} from './weekText';

/**
 * Calls `fn` once, `delay` ms after the last WS 'checklist' message of a
 * burst, with the session ids the burst named. Nothing is called after
 * unmount.
 */
export function useChecklistMessages(fn: (ids: ReadonlySet<number>) => void, delay = 1000): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ids = new Set<number>();
    const onMsg = (ev: Event) => {
      const d = (ev as CustomEvent).detail as Partial<ChecklistWsMessage> | undefined;
      if (!d || d.type !== 'checklist') return;
      if (typeof d.session_id === 'number') ids.add(d.session_id);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const burst = ids;
        ids = new Set();
        ref.current(burst);
      }, delay);
    };
    window.addEventListener(WS_MESSAGE_EVENT, onMsg);
    return () => {
      window.removeEventListener(WS_MESSAGE_EVENT, onMsg);
      if (timer) clearTimeout(timer);
    };
  }, [delay]);
}

const CHIP = 'text-xs font-mono px-1.5 py-0.5 rounded border whitespace-nowrap';
const TH = 'px-2 py-1.5 font-normal';

/** A lesson's first line, cut at 80 characters. */
function firstLine(text: string | null): string {
  const line = (text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function Call({ bias, call, timing }: { bias: Bias | null; call: ReviewCall | null; timing: CallTiming | null }) {
  return (
    <>
      {`${biasShort(bias)} ${call ?? ''}`.trim()}
      {bias && timing === 'late' && <span className="text-amber-300" title={UNSCORED_LEGEND}> *</span>}
    </>
  );
}

function rulesClass(text: string): string {
  if (text === '✓') return 'text-emerald-300';
  if (text.startsWith('✗')) return 'text-red-300';
  return 'text-gray-500';
}

const REALIZED_TITLE = "What the day's sales realized (FIFO lots, fees in), whichever trade they belong to: a partial exit counts on its own day";
const NET_TITLE = 'The trades that went flat that day, each whole (its sales on earlier days included)';

function DayRow({ d, showRealized }: { d: WeekDay; showRealized: boolean }) {
  const ahead = d.status === 'ahead';
  // A not-started week can already hold a Sunday-evening futures entry (Monday's Globex session): its numbers show.
  const nums = !ahead || d.opened > 0 || d.closed > 0 || (d.realized != null && Math.round(d.realized) !== 0);
  const rules = ahead ? '—'
    : d.status === 'today' && !d.rules.recorded ? 'after 5:20 PM'
      : dayRulesText(d.rules);
  const realized = dayRealizedText(d);
  return (
    <tr className={`border-b border-gray-800/60 last:border-0 ${ahead ? 'text-gray-500' : 'text-gray-200'}`}>
      <td className="px-2 py-1.5 whitespace-nowrap">
        {dowDate(d.date)}
        {d.status !== 'done' && <span className={`${CHIP} ml-2 ${d.status === 'today' ? 'border-sky-600/60 text-sky-200' : 'border-gray-700 text-gray-500'}`}>{d.status}</span>}
      </td>
      {d.session_id == null ? (
        <td colSpan={2} className="px-2 py-1.5 text-gray-500">{ahead ? '' : 'no checklist'}</td>
      ) : (
        <>
          <td className="px-2 py-1.5 whitespace-nowrap"><Call bias={d.user_bias} call={d.bias_correct} timing={d.user_timing} /></td>
          <td className="px-2 py-1.5 whitespace-nowrap"><Call bias={d.ai_bias} call={d.ai_correct} timing={d.ai_timing} /></td>
        </>
      )}
      <td className="px-2 py-1.5 text-right" title="Trades opened / closed in the session">{nums ? `${d.opened}/${d.closed}` : '—'}</td>
      {showRealized && (
        <td
          className={`px-2 py-1.5 text-right whitespace-nowrap ${nums && d.realized != null && realized !== '—' ? pnlColor(d.realized) : ''}`}
          title={realized === '?' ? "The day's lots couldn't be read (a sync was running): reload" : REALIZED_TITLE}
        >
          {nums ? realized : '—'}
        </td>
      )}
      <td className={`px-2 py-1.5 text-right whitespace-nowrap ${nums && d.closed > 0 ? pnlColor(d.net) : ''}`} title={NET_TITLE}>
        {nums && d.closed > 0 ? signedWhole(d.net) : '—'}
      </td>
      <td
        className={`px-2 py-1.5 text-right whitespace-nowrap ${nums && d.r_sum != null ? pnlColor(d.r_sum) : ''}`}
        title={d.r_count ? `Σ R over the ${d.r_count} of the ${d.closed} closed trades that have an R` : undefined}
      >
        {nums ? dayRText(d) : '—'}
      </td>
      <td
        className={`pl-5 pr-2 py-1.5 whitespace-nowrap ${ahead ? '' : rulesClass(rules)}`}
        title={d.rules.recorded ? 'From the post-close run (section H)' : d.status === 'today' ? 'The post-close run writes it at 5:20 PM ET' : undefined}
      >
        {rules}
      </td>
      <td className="px-2 py-1.5 font-sans text-gray-300" title={d.lesson ?? undefined}>{firstLine(d.lesson)}</td>
    </tr>
  );
}

function TradeLines({ label, lines }: { label: string; lines: WeekTradeLine[] }) {
  // Inside the Playbook tab (the checklist and Bias history live there): open in place, Back returns here.
  const openHere = useContext(OpenTradeContext);
  if (!lines.length) return null;
  return (
    <div className="flex items-baseline gap-2 flex-wrap text-sm font-mono">
      <span className="text-gray-400" title="By each trade's whole net (its sales before the week included), as the closed trades' net">{label}</span>
      {lines.map((t) => (
        <button
          key={t.key}
          type="button"
          onClick={() => (openHere ? openHere(t.key) : showInPlaybook({ trade: t.key }))}
          title={`${t.account_tag}${t.close_session ? ` · went flat ${dowDate(t.close_session)}` : ''} · the whole trade's net · open it in the Playbook`}
          className={`px-1.5 py-0.5 rounded border border-gray-800 hover:border-gray-600 ${pnlColor(t.net)} focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`}
        >
          {tradeLineText(t)}
        </button>
      ))}
    </div>
  );
}

export default function WeekReviewView({ monday, omitNoWeeklyNote = false }: {
  monday: string;
  /** The caller says itself that the week has no weekly checklist (ChecklistView's "Last week" card): the note isn't repeated. */
  omitNoWeeklyNote?: boolean;
}) {
  const [data, setData] = useState<WeekReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await api.getWeekReview(monday);
      if (n !== seq.current) return;
      setData(d);
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(api.errorText(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, [monday]);

  useEffect(() => {
    setData(null);
    void load();
    // A response after unmount (or for another week) is dropped.
    return () => { seq.current++; };
  }, [load]);
  useChecklistMessages(() => { void load(); });

  if (!data) {
    if (error) return <ErrorLine error={`Week review not loaded: ${error}`} />;
    return <div className="text-sm font-mono text-gray-500">Loading the week…</div>;
  }

  const w = data.weekly;
  const reviewed = weekReviewedLine(data.trades);
  // The Realized column shows whenever the review carries the sales' P&L (a build before it didn't).
  const showRealized = data.days.some((d) => d.realized !== undefined);
  const notes = weekNotesOf(data.notes, data.sessions, { omitNoWeekly: omitNoWeeklyNote });
  const wholeApart = realizedApart(data.trades) != null;
  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="font-mono text-gray-400">{weekHeadline(data)}</span>
        <button type="button" onClick={() => void load()} disabled={loading} className={`${BTN_N} ml-auto`}>{loading ? 'reloading…' : 'reload'}</button>
      </div>
      {error && <ErrorLine error={`Last reload failed: ${error} (showing what loaded before)`} />}

      <div className="font-mono text-gray-200 space-y-0.5">
        <div>{weekTradesLine(data.trades)}</div>
        {reviewed && <div className="text-gray-400">{reviewed}</div>}
      </div>
      {/* Where the week's sales and its net part, the lists say they go by each trade's whole net (as net does). */}
      <TradeLines label={wholeApart ? 'Best (whole trades):' : 'Best:'} lines={data.top} />
      <TradeLines label={wholeApart ? 'Worst (whole trades):' : 'Worst:'} lines={data.bottom} />

      <div className="border border-gray-800 rounded overflow-x-auto">
        <table className="w-full text-left font-mono">
          <thead className="bg-gray-900/80 border-b border-gray-800 text-xs text-gray-500">
            <tr>
              <th className={TH}>Day</th>
              <th className={TH}>You</th>
              <th className={TH}>AI</th>
              <th className={`${TH} text-right`} title="Trades opened / closed in the session">Opened/closed</th>
              {showRealized && <th className={`${TH} text-right`} title={REALIZED_TITLE}>Realized</th>}
              <th className={`${TH} text-right`} title={NET_TITLE}>Net</th>
              <th className={`${TH} text-right`} title="Σ R over the closed trades that have one; (k/n) = R on k of the n closed">R</th>
              <th className="pl-5 pr-2 py-1.5 font-normal">Rules</th>
              <th className={TH}>Lesson</th>
            </tr>
          </thead>
          <tbody>
            {data.days.map((d) => <DayRow key={d.date} d={d} showRealized={showRealized} />)}
          </tbody>
        </table>
      </div>

      <div className="font-mono text-gray-300">{rulesLine(data.rules)}</div>
      <div className="font-mono text-gray-300">Your calls this week: {accuracyText(data.bias.user)} · AI: {accuracyText(data.bias.ai)}</div>
      {w && (
        <div className="font-mono text-gray-400">
          The week's own call: you {w.user_bias ? BIAS_WORD[w.user_bias] : 'no bias'}
          {w.user_bias && w.user_timing === 'late' ? ' (late: not scored)' : ''}
          {' · '}AI {w.ai_bias ? BIAS_WORD[w.ai_bias] : 'none'}
          {w.ai_bias && w.ai_timing === 'late' ? ' (late: not scored)' : ''}
          {w.game_plan && <span className="block text-gray-500 font-sans" title={w.game_plan}>Plan: {firstLine(w.game_plan)}</span>}
        </div>
      )}

      <div className="space-y-1">
        <span className={`${SMALL_LABEL} block`}>Setups this week</span>
        {data.setups.length === 0 ? (
          <div className="text-gray-500">No setup trades closed this week.</div>
        ) : (
          <ul className="space-y-0.5 font-mono">
            {data.setups.map((s) => (
              <li key={s.setup_id} className={s.decay_changed && s.after.decay === 'decay' ? 'text-red-300' : 'text-gray-200'}>
                {setupLineText(s)}
                {!s.active && <span className="text-gray-500"> (retired)</span>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {data.lessons.length > 0 && (
        <div className="space-y-1">
          <span className={`${SMALL_LABEL} block`}>Lessons of the days</span>
          <ul className="space-y-0.5 text-gray-200">
            {data.lessons.map((l) => <li key={l.date}><span className="font-mono text-gray-400">{dowDate(l.date)}:</span> {l.lesson}</li>)}
          </ul>
        </div>
      )}

      {notes.length > 0 && (
        <ul className="text-xs font-mono text-gray-500 space-y-0.5">
          {notes.map((n) => <li key={n}>{n}</li>)}
        </ul>
      )}
      <div className="text-xs font-mono text-gray-500">{data.label}</div>
    </div>
  );
}
