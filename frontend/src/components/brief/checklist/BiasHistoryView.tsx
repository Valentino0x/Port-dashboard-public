/**
 * Playbook → Bias history (Phase 5, SPEC §2.5, PLAN C10; the Morning Brief's History until 2026-11-24): the
 * trader's bias calls over time and the AI's, as the trader graded them in
 * each session's post-close review (yes / partly / no: nothing here grades a
 * bias, and SPY's move sits beside a call as a fact). The accuracy card
 * (score = (yes + ½ partly) / graded, with the counts beside it), a calendar
 * of the daily sessions coloured by your answers or the AI's (History's
 * calendar in its category mode, A3), the picked session's post-close review
 * to grade it here, and the weekly calls. A call is scored only when it was
 * in by 10:00 ET on its session (yours locked, the AI's run): a late one
 * keeps its colour, carries a '*' and is counted apart. Computed on read
 * (GET /api/checklist/bias-history); reloads a second after any checklist
 * WS message. The only writes are the trader's own answers, through
 * PostCloseReview. Nothing here touches an order.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CategoryCalendar } from '../../history/PnlCalendar';
import type { CalendarCategory } from '../../history/calendarModel';
import { dowDate } from '../../playbook/loopText';
import { BTN_N, CARD, ErrorLine, SMALL_LABEL } from '../../playbook/ui';
import * as api from './api';
import { DraftProvider } from './drafts';
import { BIAS_WORD } from './format';
import {
  UNSCORED_LEGEND, accuracyText, agreedText, biasShort, calendarCounts, categoryOf, dayTitle, headToHeadText, unscoredOf, weekRowText,
  type CallSide,
} from './historyText';
import { mergeSession } from './merge';
import PostCloseReview from './PostCloseReview';
import { ACCURACY_LABEL, CALL_CUTOFF_TEXT, type AccuracyLine, type BiasHistoryResponse } from './reviewTypes';
import { BIASES, type SessionView } from './types';
import { useChecklistMessages } from './WeekReviewView';

const SIDE_WORD: Record<CallSide, string> = { user: 'You', ai: 'AI' };
const NO_SESSIONS = 'No checklist sessions yet: the daily checklist is created at 7:30 AM ET on trading days.';
const SCORE_TEXT = "Score: yes 1, partly ½, no 0, averaged over the scored sessions that have that bias. SPY's move is shown beside each day as a fact, never as a grade.";

type Picked = { kind: 'daily' | 'weekly'; key: string; session_id: number };

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const scorePct = (a: AccuracyLine): string => (a.answered === 0 || a.score == null ? '—' : `${Math.round(a.score * 100)}%`);

export default function BiasHistoryView() {
  const [data, setData] = useState<BiasHistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [side, setSide] = useState<CallSide>('user');
  const [picked, setPicked] = useState<Picked | null>(null);
  const seq = useRef(0);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const d = await api.getBiasHistory();
      if (n !== seq.current) return;
      setData(d);
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(api.errorText(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  // A grade saved here (or anywhere) sends a checklist message: the card and the calendar follow it.
  useChecklistMessages(() => { void load(); });

  // The picked session's panel comes into view (a week is picked from the list below it).
  useEffect(() => {
    if (picked) panelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [picked]);

  const cal = useMemo(() => {
    const valueByDate: Record<string, CalendarCategory> = {};
    const titleByDate: Record<string, string> = {};
    const labelByDate: Record<string, string> = {};
    for (const d of data?.days ?? []) {
      valueByDate[d.date] = categoryOf(d, side);
      titleByDate[d.date] = dayTitle(d);
      labelByDate[d.date] = biasShort(side === 'user' ? d.user_bias : d.ai_bias);
    }
    // In the card's terms: 'graded' is the scored answers only, a late one is counted as late (shown, not scored).
    const counts = calendarCounts(data?.days ?? [], side);
    return { valueByDate, titleByDate, labelByDate, unscored: unscoredOf(data?.days ?? [], side), counts };
  }, [data, side]);

  if (!data) {
    if (error) {
      return (
        <div className="space-y-3">
          <ErrorLine error={`Bias history not loaded: ${error}`} />
          <button type="button" onClick={() => void load()} className={BTN_N}>Try again</button>
        </div>
      );
    }
    return <div className="text-gray-500 text-sm font-mono">Loading the bias history…</div>;
  }

  const title = (
    <div className="space-y-1">
      <div className="flex items-baseline gap-3 flex-wrap">
        <h2 className="text-lg font-mono uppercase tracking-[0.2em] text-gray-100">Bias calls</h2>
        <span className="text-sm text-gray-500">{ACCURACY_LABEL}</span>
        {loading && <span className="text-xs font-mono text-gray-600">reloading…</span>}
      </div>
      {data.note && <div className="text-sm text-gray-400">{data.note}</div>}
      {error && <ErrorLine error={`Last reload failed: ${error} (showing what loaded before)`} />}
    </div>
  );

  if (data.days.length === 0 && data.weeks.length === 0) {
    return (
      <div className="space-y-4">
        {title}
        <div className={`${CARD} px-6 py-10 text-center`}>
          <p className="text-lg text-gray-300">{NO_SESSIONS}</p>
        </div>
      </div>
    );
  }

  const { daily, weekly } = data;
  const h2h = headToHeadText(daily.both);
  const pickedDay = picked?.kind === 'daily' ? data.days.find((d) => d.session_id === picked.session_id) ?? null : null;
  const pickedWeek = picked?.kind === 'weekly' ? data.weeks.find((w) => w.session_id === picked.session_id) ?? null : null;
  const weeksNewest = [...data.weeks].reverse();
  const sideWord = side === 'user' ? 'Your calls' : "The AI's calls";
  const total = data.days.length;

  const ungradedDays = data.days.filter((d) => categoryOf(d, side) === 'open');
  const openNextUngraded = () => {
    if (ungradedDays.length === 0) return;
    // Pick the next ungraded day after the currently picked one (wrapping around), newest first.
    const ordered = [...ungradedDays].reverse();
    const idx = picked?.kind === 'daily' ? ordered.findIndex((d) => d.session_id === picked.session_id) : -1;
    const next = ordered[(idx + 1) % ordered.length];
    setPicked({ kind: 'daily', key: next.date, session_id: next.session_id });
  };

  const sideToggle = (
    <div className="flex items-center gap-2 text-xs font-mono">
      {ungradedDays.length > 0 && (
        <button
          type="button"
          onClick={openNextUngraded}
          className="px-2 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20 transition-colors"
          title={`Jump to the next ungraded daily session (${ungradedDays.length} pending)`}
        >
          Next ungraded ({ungradedDays.length}) →
        </button>
      )}
      <div className="flex gap-1" role="group" aria-label="Whose calls">
        {(['user', 'ai'] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setSide(s)}
            aria-pressed={side === s}
            className={`px-2 py-0.5 rounded uppercase ${side === s ? 'bg-sky-700/60 text-white' : 'text-gray-500 hover:text-gray-300'}`}
          >
            {SIDE_WORD[s]}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      {title}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <section className={`${CARD} p-5 space-y-4`}>
          <div className="grid grid-cols-[minmax(3rem,max-content)_1fr] gap-x-4 gap-y-1.5 text-sm font-mono">
            <span className={SMALL_LABEL}>You</span>
            <span className="text-gray-100">{accuracyText(daily.user)}</span>
            <span className={SMALL_LABEL}>AI</span>
            <span className="text-gray-100">{accuracyText(daily.ai)}</span>
          </div>
          {h2h && (
            <div className="text-sm font-mono text-gray-300">
              {h2h}
              <span className="text-gray-500"> · {agreedText(daily.both)}</span>
            </div>
          )}

          <div className="space-y-1">
            <span className={`${SMALL_LABEL} block`}>By your bias</span>
            <table className="text-sm font-mono">
              <thead className="text-xs text-gray-500">
                <tr>
                  <th className="pr-6 py-0.5 font-normal text-left" />
                  <th className="px-3 py-0.5 font-normal text-right">Scored</th>
                  <th className="px-3 py-0.5 font-normal text-right">Late</th>
                  <th className="px-3 py-0.5 font-normal text-right">Score</th>
                </tr>
              </thead>
              <tbody>
                {BIASES.map((b) => {
                  const a = daily.by_bias.user[b];
                  return (
                    <tr key={b} className={a.answered || a.late ? 'text-gray-200' : 'text-gray-600'}>
                      <td className="pr-6 py-0.5">{cap(BIAS_WORD[b])}</td>
                      <td className="px-3 py-0.5 text-right">{a.answered}</td>
                      <td className="px-3 py-0.5 text-right">{a.late}</td>
                      <td className="px-3 py-0.5 text-right" title={accuracyText(a)}>{scorePct(a)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="text-sm font-mono text-gray-300">Weekly calls: you {accuracyText(weekly.user)} · AI {accuracyText(weekly.ai)}</div>
          <div className="space-y-1 text-xs text-gray-500">
            <p>{SCORE_TEXT}</p>
            <p>{CALL_CUTOFF_TEXT}</p>
          </div>
        </section>

        <div className="space-y-2">
          {total > 0 ? (
            <>
              <CategoryCalendar
                title="Bias calls"
                headerExtra={sideToggle}
                valueByDate={cal.valueByDate}
                titleByDate={cal.titleByDate}
                labelByDate={cal.labelByDate}
                unscoredByDate={cal.unscored}
                unscoredLegend={UNSCORED_LEGEND}
                onPick={(date) => {
                  const d = data.days.find((x) => x.date === date);
                  if (d) setPicked({ kind: 'daily', key: date, session_id: d.session_id });
                }}
                selected={picked?.kind === 'daily' ? picked.key : null}
              />
              <div className="text-xs font-mono text-gray-500 space-y-0.5 px-1">
                <div>
                  {sideWord}: {cal.counts.graded} of {total} daily session{total === 1 ? '' : 's'} graded and scored
                  {cal.counts.late > 0 ? ` · ${cal.counts.late} late (*: shown, not scored)` : ''}
                  {cal.counts.open > 0 ? ` · ${cal.counts.open} not graded yet` : ''}
                  {cal.counts.none > 0 ? ` · ${cal.counts.none} with no ${side === 'user' ? 'bias' : 'AI call'}` : ''}
                </div>
                <div>Week and month tiles: yes counts 1, partly half, no 0, over the graded days, late calls left out · green from 67%, red to 33%, amber between · the line under each is how many days it is over.</div>
                <div>Click a day to open its post-close review and grade it.</div>
              </div>
            </>
          ) : (
            <div className={`${CARD} px-5 py-6 text-sm text-gray-400`}>No daily sessions yet: the calendar fills in as daily checklists are created (7:30 AM ET on trading days).</div>
          )}
        </div>
      </div>

      <div ref={panelRef}>
        {picked && (pickedDay || pickedWeek) && (
          <SessionPanel
            key={picked.session_id}
            id={picked.session_id}
            heading={pickedDay ? `${dowDate(pickedDay.date)} · daily checklist` : `Week of ${dowDate(pickedWeek!.monday)} · weekly checklist`}
            line={pickedDay ? dayTitle(pickedDay) : weekRowText(pickedWeek!)}
            onClose={() => setPicked(null)}
            onNextUngraded={ungradedDays.length > 0 ? openNextUngraded : undefined}
            ungradedCount={ungradedDays.length}
          />
        )}
      </div>

      {weeksNewest.length > 0 && (
        <section className={`${CARD} p-5 space-y-2`}>
          <div className="flex items-baseline gap-3 flex-wrap">
            <span className={SMALL_LABEL}>Weeks</span>
            <span className="text-xs text-gray-500">newest first · open one to see its review and grade the week</span>
          </div>
          <div className="flex flex-col gap-1.5">
            {weeksNewest.map((w) => {
              const on = picked?.kind === 'weekly' && picked.session_id === w.session_id;
              return (
                <button
                  key={w.session_id}
                  type="button"
                  onClick={() => setPicked(on ? null : { kind: 'weekly', key: w.monday, session_id: w.session_id })}
                  aria-pressed={on}
                  className={`text-left text-sm font-mono px-3 py-2 rounded border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                    on ? 'border-sky-500/60 bg-sky-900/20 text-sky-100' : 'border-gray-800 text-gray-200 hover:border-gray-600'
                  }`}
                >
                  {weekRowText(w)}
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

/** A past session's post-close review, to grade it here: its own drafts (Close or leaving sends what's typed). */
function SessionPanel({ id, heading, line, onClose, onNextUngraded, ungradedCount }: {
  id: number; heading: string; line: string; onClose: () => void; onNextUngraded?: () => void; ungradedCount?: number;
}) {
  const [view, setView] = useState<SessionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const v = await api.getSession(id);
      if (n !== seq.current) return;
      // Merged: a reload never undoes a newer answer just saved from here.
      setView((prev) => mergeSession(prev, v));
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(api.errorText(e));
    }
  }, [id]);

  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  useChecklistMessages((ids) => { if (ids.has(id)) void load(); });

  const apply = useCallback((v: SessionView) => setView((prev) => mergeSession(prev, v)), []);

  return (
    <section className={`${CARD} p-5 space-y-3`}>
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">{heading}</h3>
        <div className="ml-auto flex items-center gap-2">
          {onNextUngraded && (ungradedCount ?? 0) > 0 && (
            <button type="button" onClick={onNextUngraded} className="text-xs font-mono px-2.5 py-1.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20">
              Next ungraded ({ungradedCount}) →
            </button>
          )}
          <button type="button" onClick={onClose} className={BTN_N}>Close</button>
        </div>
      </div>
      <div className="text-sm font-mono text-gray-500">{line}</div>
      {!view ? (
        error ? <ErrorLine error={`Session not loaded: ${error}`} /> : <div className="text-sm font-mono text-gray-500">Loading the session…</div>
      ) : (
        <>
          {error && <ErrorLine error={`Last reload failed: ${error}`} />}
          <DraftProvider key={view.id}>
            <PostCloseReview session={view} onSession={apply} />
          </DraftProvider>
        </>
      )}
    </section>
  );
}
