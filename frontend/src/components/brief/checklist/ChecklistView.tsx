/**
 * Morning Orientation Checklist (Playbook Phase 3, SPEC §2): today's daily
 * session, or this week's weekly, section by section (A–H). Readings arrive
 * ready to show; the trader's answers are drafts a reload never overwrites
 * (drafts.tsx, merge.ts). Tab / Enter mark items, 1 / 2 / 3 set the bias and
 * Shift+1–5 the conviction (keys.ts). Lock flushes and waits for every
 * pending save first, and fields lock only once the server says so.
 *
 * Data: GET /api/checklist/today on open (and when a session appears), the
 * shown session by id after each WS 'checklist' message, every 3 s while a
 * read runs, and a compact /today every 60 s for the limits and discipline
 * state. Research and journaling only: nothing here places an order.
 *
 * The post-close review outlives the day (the server keeps section H open on
 * past sessions), so the daily view links the newest daily before today, and
 * a session being worked in when midnight (or Sunday 18:00) moves past it
 * stays on screen as a past one while it's worked in: a key press, click or
 * typing in it in the last 10 minutes (merge.ts WORKING_IDLE_MS). After that
 * the minute's check lets it go and today's comes back.
 *
 * Playbook → Bias history opens any past session; the current weekly shows
 * the previous week's review first, or its own once the week is over
 * (Playbook Phase 5: weekText.ts lastWeekCardOf).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { WS_MESSAGE_EVENT } from '../../../hooks/useActionable';
import type { Settings } from '../../../types';
import { Section, StarRating } from '../../reportcard/DailyForm';
import { BTN_N, BTN_P, CARD, ErrorLine, SMALL_LABEL } from '../../playbook/ui';
import * as api from './api';
import AiBiasPanel from './AiBiasPanel';
import { DraftProvider, DraftTextarea, useDraftRegistry } from './drafts';
import {
  BIAS_WORD, addDays, dayLabel, etClock, etDayTime, etTime, givebackPlanText, hm, isCurrentSession, limitsChanged, noSessionText, previousDayLink,
  sectionTitle, signedUsd, stopText, tradesText, type Level,
} from './format';
import ItemRow from './ItemRow';
import { ROW_ATTR, checklistKeyAction } from './keys';
import { applyItem, applySipRows, mergeSession, nextPast, removeSipRow, summaryOf, workingSession, type Activity, type PastSlot } from './merge';
import PostCloseReview from './PostCloseReview';
import StocksInPlayTable from './StocksInPlayTable';
import TemplateEditor from './TemplateEditor';
import WatchlistManager from '../WatchlistManager';
import {
  BIASES, type Bias, type ChecklistKind, type ChecklistWsMessage, type ItemView, type SessionSummary, type SessionView, type TodayResponse,
} from './types';
import type { WeekState } from './reviewTypes';
import { lastWeekCardOf } from './weekText';
import WeekReviewView, { useChecklistMessages } from './WeekReviewView';
import { dowDate } from '../../playbook/loopText';

type Meta = Omit<TodayResponse, 'daily' | 'weekly'>;
type Mutate = (id: number, fn: (s: SessionView) => SessionView) => void;

const LEVEL_TEXT: Record<Level, string> = { ok: 'text-gray-300', warn: 'text-amber-300', over: 'text-red-300', muted: 'text-gray-500' };
const BTN_WARN = 'text-sm font-mono px-3 py-1.5 rounded border transition-colors disabled:opacity-40 disabled:cursor-not-allowed border-amber-500/50 text-amber-200 hover:bg-amber-500/15';
/** On a session's body: which session a key press or click was in. */
const SESSION_ATTR = 'data-checklist-session';
/** What counts as working in a session (merge.ts workingSession). */
const ACTIVITY_EVENTS = ['keydown', 'pointerdown', 'input'] as const;

/**
 * Today's two sessions, a past one on screen (the previous day's, opened for
 * its post-close review, or the one being worked in when midnight moved past
 * it), the newest daily before today, and the day's metadata, kept current.
 */
function useSessions() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [daily, setDaily] = useState<SessionView | null>(null);
  const [weekly, setWeekly] = useState<SessionView | null>(null);
  const [past, setPast] = useState<PastSlot | null>(null);
  const [previous, setPrevious] = useState<SessionSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const cur = useRef({ daily, weekly, past });
  cur.current = { daily, weekly, past };
  /** The session on screen, set by the view on each render: a rollover keeps it there while it's being worked in. */
  const shownId = useRef<number | null>(null);
  const activity = useRef<Activity | null>(null);
  const todaySeq = useRef(0);
  /** Reloads waiting a moment, by key: a burst of WS messages and writes is one GET. */
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // Key presses, clicks and typing inside a session's body: the trader is working in it.
  useEffect(() => {
    const onActivity = (e: Event) => {
      const el = e.target instanceof Element ? e.target.closest(`[${SESSION_ATTR}]`) : null;
      const id = el ? Number(el.getAttribute(SESSION_ATTR)) : NaN;
      if (Number.isInteger(id)) activity.current = { sessionId: id, at: Date.now() };
    };
    for (const k of ACTIVITY_EVENTS) window.addEventListener(k, onActivity, true);
    return () => { for (const k of ACTIVITY_EVENTS) window.removeEventListener(k, onActivity, true); };
  }, []);

  /** The session on screen, when the trader is working in it now; else null. */
  const workingId = useCallback((): number | null => {
    const id = workingSession(activity.current, Date.now());
    return id != null && id === shownId.current ? id : null;
  }, []);

  // An answer merges only into the slot holding that session: a save answered
  // after midnight lands on the past session it was for, never in today's slot.
  const apply = useCallback((v: SessionView) => {
    const into = (prev: SessionView | null) => (prev && prev.id === v.id ? mergeSession(prev, v) : prev);
    setDaily(into);
    setWeekly(into);
    setPast((p) => (p && p.view.id === v.id ? { ...p, view: mergeSession(p.view, v) } : p));
  }, []);

  /** A session just created ("Create now"): into its slot. */
  const place = useCallback((v: SessionView) => {
    (v.kind === 'daily' ? setDaily : setWeekly)((prev) => mergeSession(prev, v));
  }, []);

  const mutate = useCallback<Mutate>((id, fn) => {
    const into = (prev: SessionView | null) => (prev && prev.id === id ? fn(prev) : prev);
    setDaily(into);
    setWeekly(into);
    setPast((p) => (p && p.view.id === id ? { ...p, view: fn(p.view) } : p));
  }, []);

  /**
   * The past slot moves on (merge.ts nextPast). A session just carried over is
   * read again: the server's copy says it's past now (morning fields
   * read-only). One let go leaves the previous-day link reading the grades
   * just saved in it.
   */
  const settlePast = useCallback((next: PastSlot | null) => {
    const old = cur.current.past;
    if (next === old) return;
    if (next == null) {
      if (old) setPrevious((x) => (x && x.id === old.view.id ? summaryOf(old.view) : x));
      setPast(null);
      return;
    }
    setPast(next);
    if (next.carried && next.view.id !== old?.view.id) {
      api.getSession(next.view.id).then(apply, () => { /* the next WS message reloads it */ });
    }
  }, [apply]);

  const loadToday = useCallback(async () => {
    const n = ++todaySeq.current;
    try {
      const t = await api.getToday(false);
      if (n !== todaySeq.current) return;
      const { daily: d, weekly: w, ...m } = t;
      // Only a session being worked in stays on screen, and only while it is; one left open overnight moves on to today.
      settlePast(nextPast(cur.current.past, cur.current, { daily: d, weekly: w }, workingId()));
      setMeta(m);
      setDaily((prev) => (d ? mergeSession(prev, d) : null));
      setWeekly((prev) => (w ? mergeSession(prev, w) : null));
      setLoadError(null);
      api.listSessions({ kind: 'daily', to: addDays(m.today, -1), limit: 1 }).then(
        (list) => { if (n === todaySeq.current) setPrevious(list[0] ?? null); },
        () => { /* the link keeps what it had until the next load */ },
      );
    } catch (e) {
      if (n === todaySeq.current) setLoadError(api.errorText(e));
    }
  }, [settlePast, workingId]);

  /** A past session by id (the previous day's), shown until closed. */
  const openPast = useCallback(async (id: number) => {
    const v = await api.getSession(id);
    setPast((prev) => ({ view: mergeSession(prev?.view ?? null, v), carried: false }));
  }, []);

  // The link reads the grades just saved in the session being closed.
  const closePast = useCallback(() => settlePast(null), [settlePast]);

  const reloadSession = useCallback(async (id: number) => {
    try {
      apply(await api.getSession(id));
      setLoadError(null);
    } catch (e) {
      if (e instanceof api.ApiError && e.status === 404) void loadToday();
      else setLoadError(api.errorText(e));
    }
  }, [apply, loadToday]);

  // The compact answer only says whether the sessions changed; its views are never applied.
  const checkMeta = useCallback(async () => {
    // A session carried past midnight goes at the first minute it isn't worked in.
    settlePast(nextPast(cur.current.past, cur.current, null, workingId()));
    try {
      const { daily: d, weekly: w, ...m } = await api.getToday(true);
      setMeta(m);
      const c = cur.current;
      if ((d?.id ?? null) !== (c.daily?.id ?? null) || (w?.id ?? null) !== (c.weekly?.id ?? null)) void loadToday();
    } catch { /* the next minute tries again; a WS message reloads too */ }
  }, [loadToday, settlePast, workingId]);

  useEffect(() => {
    void loadToday();
    const t = setInterval(() => void checkMeta(), 60_000);
    return () => clearInterval(t);
  }, [loadToday, checkMeta]);

  const later = useCallback((key: string, fn: () => void) => {
    const t = timers.current;
    clearTimeout(t.get(key));
    t.set(key, setTimeout(() => { t.delete(key); fn(); }, 250));
  }, []);
  useEffect(() => () => { for (const t of timers.current.values()) clearTimeout(t); }, []);

  /** A session read again in a moment; a WS message for it in the meantime shares the GET. */
  const reloadSoon = useCallback((id: number) => later(`s${id}`, () => void reloadSession(id)), [later, reloadSession]);

  useEffect(() => {
    const onMsg = (ev: Event) => {
      const d = (ev as CustomEvent).detail as Partial<ChecklistWsMessage> | undefined;
      if (!d || d.type !== 'checklist' || typeof d.session_id !== 'number') return;
      const id = d.session_id;
      const c = cur.current;
      // An unknown id reloads /today, which also re-reads the previous-day link.
      if (id === c.daily?.id || id === c.weekly?.id || id === c.past?.view.id) reloadSoon(id);
      else later('today', () => void loadToday());
    };
    window.addEventListener(WS_MESSAGE_EVENT, onMsg);
    return () => window.removeEventListener(WS_MESSAGE_EVENT, onMsg);
  }, [later, loadToday, reloadSoon]);

  // While a read runs: the session every 3 s, until it says it's done.
  const reading = [daily, weekly, past?.view].filter((s): s is SessionView => !!s?.refreshing).map((s) => s.id).join(',');
  useEffect(() => {
    if (!reading) return;
    const list = reading.split(',').map(Number);
    const t = setInterval(() => { for (const id of list) void reloadSession(id); }, 3000);
    return () => clearInterval(t);
  }, [reading, reloadSession]);

  return { meta, daily, weekly, past: past?.view ?? null, previous, loadError, shownId, apply, place, mutate, loadToday, reloadSoon, openPast, closePast };
}

/** An ET time, with its day when it isn't today. */
function when(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return etClock(d).ymd === etClock(new Date()).ymd ? etTime(iso) : etDayTime(iso);
}

function focusNextRow(from: EventTarget | null) {
  const rows = [...document.querySelectorAll<HTMLElement>(`[${ROW_ATTR}]`)];
  const i = rows.findIndex((r) => r === from);
  if (i >= 0 && i + 1 < rows.length) rows[i + 1].focus();
}

export default function ChecklistView() {
  const s = useSessions();
  const [kind, setKind] = useState<ChecklistKind | null>(null);
  const [editing, setEditing] = useState(false);
  const pastShown = s.past != null && s.past.kind === kind;
  const session = pastShown ? s.past : kind === 'daily' ? s.daily : kind === 'weekly' ? s.weekly : null;
  s.shownId.current = editing ? null : session?.id ?? null;

  // Daily on a trading day, else the weekly.
  useEffect(() => {
    if (kind == null && s.meta) setKind(s.meta.trading_day ? 'daily' : 'weekly');
  }, [kind, s.meta]);

  if (!s.meta || !kind) {
    if (s.loadError) {
      return (
        <div className="space-y-3">
          <ErrorLine error={`Checklist not loaded: ${s.loadError}`} />
          <button type="button" onClick={() => void s.loadToday()} className={BTN_N}>Try again</button>
        </div>
      );
    }
    return <div className="text-gray-500 text-sm font-mono">Loading the checklist…</div>;
  }

  if (editing) {
    return <TemplateEditor initialKind={kind} onClose={() => { setEditing(false); void s.loadToday(); }} />;
  }

  const meta = s.meta;
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {(['daily', 'weekly'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={(e) => { if (e.detail > 0) e.currentTarget.blur(); s.closePast(); setKind(k); }}
              className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider transition-colors ${kind === k && !pastShown ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
            >
              {k}
            </button>
          ))}
        </div>
        <span className="text-sm font-mono text-gray-500">{dayLabel(meta.today)}{meta.trading_day ? '' : ' · market closed'}</span>
        {pastShown ? (
          <button type="button" onClick={s.closePast} className={BTN_N}>{kind === 'daily' ? '← back to today' : '← back to this week'}</button>
        ) : (
          kind === 'daily' && s.previous && <PreviousDay summary={s.previous} open={s.openPast} />
        )}
        <button type="button" onClick={() => setEditing(true)} className={`${BTN_N} ml-auto`}>Template & settings</button>
      </div>
      {s.loadError && <ErrorLine error={`Last reload failed: ${s.loadError} (showing what loaded before)`} />}
      {session ? (
        // One position for today's and a past session alike: when midnight carries the one on screen
        // over, its key stays the same, so its fields (and the one being typed in) stay mounted.
        <DraftProvider key={session.id}>
          <SessionBody session={session} meta={meta} apply={s.apply} mutate={s.mutate} reload={() => s.reloadSoon(session.id)} />
        </DraftProvider>
      ) : (
        <NoSession kind={kind} meta={meta} onCreated={s.place} />
      )}
      {/* The ticker watchlist: the checklist's suggestions and the Flow Feed's watchlist rule read it (it lived under the AI Morning Brief until 2026-11-25). */}
      <WatchlistManager />
    </div>
  );
}

/**
 * The newest daily before today. Its post-close review stays editable on the
 * server, so this is how a review left at midnight, or done the next morning,
 * is finished; amber while a grade is missing.
 */
function PreviousDay({ summary, open }: { summary: SessionSummary; open: (id: number) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const link = previousDayLink(summary);
  const go = async () => {
    setBusy(true);
    setError(null);
    try { await open(summary.id); } catch (e) { setError(api.errorText(e)); } finally { setBusy(false); }
  };
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        onClick={() => void go()}
        disabled={busy}
        className={link.pending ? BTN_WARN : BTN_N}
        title="Open it: its morning fields stay as they were; its post-close review can still be filled in"
      >
        {busy ? 'opening…' : `${link.text} →`}
      </button>
      {error && <span className="text-sm font-mono text-red-300">not opened: {error}</span>}
    </span>
  );
}

function NoSession({ kind, meta, onCreated }: { kind: ChecklistKind; meta: Meta; onCreated: (v: SessionView) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (date: string) => {
    setBusy(true);
    setError(null);
    try { onCreated(await api.createSession(kind, date)); } catch (e) { setError(`Not created: ${api.errorText(e)}`); } finally { setBusy(false); }
  };

  const { text, next, create: date } = noSessionText(kind, meta, new Date());

  return (
    <div className={`${CARD} px-6 py-10 text-center space-y-4`}>
      <p className="text-lg text-gray-100">{text}</p>
      {next && <p className="text-sm font-mono text-gray-500">next daily checklist: {next}</p>}
      {date && (
        <button type="button" onClick={() => void create(date)} disabled={busy} className={BTN_P}>
          {busy ? 'Creating…' : kind === 'daily' ? 'Create now' : `Create now (week of ${dayLabel(date)})`}
        </button>
      )}
      <ErrorLine error={error} onDismiss={() => setError(null)} />
    </div>
  );
}

interface BodyProps {
  session: SessionView;
  meta: Meta;
  apply: (v: SessionView) => void;
  mutate: Mutate;
  reload: () => void;
}

/** The source whose reading copies the settings (section F); the discipline rules read the live ones. */
const RISK_LIMITS_SOURCE = 'risk_limits';

/**
 * The limits in force now, for checking section F's stored copy against
 * (format.ts limitsChanged): the settings themselves, read with every
 * minute's meta while a session shows that reading (the meta lacks the
 * daytrade cap), else the meta's own limits.
 */
function useLiveLimits(meta: Meta, wanted: boolean): Record<string, number | null> | null {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    api.getSettings().then((s) => { if (!cancelled) setSettings(s); }, () => { /* the meta's limits still compare */ });
    return () => { cancelled = true; };
  }, [meta, wanted]);
  return useMemo(() => {
    const L = meta.limits;
    if (!L && !settings) return null;
    const out: Record<string, number | null> = {};
    for (const k of ['dailyLossCap', 'riskUnitUsd', 'maxTradesPerDay', 'givebackPct', 'givebackMinPeak'] as const) {
      const v = settings?.[k];
      if (v !== undefined) out[k] = v;
      else if (L) out[k] = L[k];
    }
    if (settings) out.daytradeLossCap = settings.daytradeLossCap;
    return out;
  }, [meta.limits, settings]);
}

/**
 * The current weekly's own week's state (from its week review): on mount, a
 * second after any checklist WS message, and every 5 minutes, since the week
 * completes at 5:20 PM ET on its last session and no message announces it.
 * Null while not known (or not wanted).
 */
function useOwnWeekState(monday: string, enabled: boolean): { state: WeekState | null; error: string | null } {
  const [state, setState] = useState<WeekState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!enabled) return;
    const n = ++seq.current;
    try {
      const w = await api.getWeekReview(monday);
      if (n !== seq.current) return;
      setState(w.state);
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(api.errorText(e));
    }
  }, [monday, enabled]);
  useEffect(() => {
    setState(null);
    setError(null);
    if (!enabled) return undefined;
    void load();
    const t = setInterval(() => void load(), 5 * 60_000);
    return () => { clearInterval(t); seq.current++; };
  }, [load, enabled]);
  useChecklistMessages(() => { void load(); });
  return { state: enabled ? state : null, error: enabled ? error : null };
}

type PrevWeek = { status: 'loading' } | { status: 'none' } | { status: 'found'; view: SessionView };

/**
 * The week before's weekly, for its own review (bias right, AI right, the
 * lesson of the week) edited here: inside the current session's
 * DraftProvider, so Lock flushes a lesson being typed. No weekly for that
 * week: its computed review, and why its call and lesson can't be saved.
 */
function PreviousWeek({ monday }: { monday: string }) {
  const [prev, setPrev] = useState<PrevWeek>({ status: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const idRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const list = await api.listSessions({ kind: 'weekly', from: monday, to: monday, limit: 1 });
      const s = list.find((x) => x.session_date === monday) ?? null;
      if (!s) {
        if (n !== seq.current) return;
        idRef.current = null;
        setPrev({ status: 'none' });
        setError(null);
        return;
      }
      const v = await api.getSession(s.id);
      if (n !== seq.current) return;
      idRef.current = v.id;
      // Merged: a reload never undoes a newer answer just saved from here.
      setPrev((p) => ({ status: 'found', view: p.status === 'found' ? mergeSession(p.view, v) : v }));
      setError(null);
    } catch (e) {
      if (n === seq.current) setError(api.errorText(e));
    }
  }, [monday]);

  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  useChecklistMessages((ids) => { if (idRef.current != null && ids.has(idRef.current)) void load(); });

  const onSession = useCallback((v: SessionView) => {
    setPrev((p) => (p.status === 'found' && p.view.id === v.id ? { status: 'found', view: mergeSession(p.view, v) } : p));
  }, []);

  if (prev.status === 'loading') {
    return error ? <ErrorLine error={`Last week not loaded: ${error}`} /> : <div className="text-sm font-mono text-gray-500">Loading the week…</div>;
  }
  return (
    <div className="space-y-3">
      {error && <ErrorLine error={`Last reload failed: ${error}`} />}
      {prev.status === 'found' ? (
        <PostCloseReview session={prev.view} onSession={onSession} showCall />
      ) : (
        <>
          <WeekReviewView monday={monday} omitNoWeeklyNote />
          <div className="text-sm text-gray-500">No weekly checklist for the week of {dowDate(monday)}, so its own call and lesson can't be saved.</div>
        </>
      )}
    </div>
  );
}

function SessionBody({ session, meta, apply, mutate, reload }: BodyProps) {
  const registry = useDraftRegistry();
  const liveLimits = useLiveLimits(meta, session.sections.some((s) => s.items.some((i) => i.source_key === RISK_LIMITS_SOURCE)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'lock' | 'unlock' | 'refresh' | null>(null);
  const now = new Date();
  const current = isCurrentSession(session, now);
  const { editable, id, kind } = session;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const marking = useRef(new Set<string>());
  // The current weekly's top card: "Last week", or its own review once its week is complete (until Sunday 18:00 ET).
  const ownWeek = useOwnWeekState(session.session_date, kind === 'weekly' && current);
  const weekCard = kind === 'weekly' && current ? lastWeekCardOf(session.session_date, ownWeek.state) : null;

  const onItem = useCallback((iv: ItemView) => mutate(id, (s) => applyItem(s, iv)), [mutate, id]);

  const toggle = useCallback((itemKey: string) => {
    const s = sessionRef.current;
    const item = s.sections.flatMap((x) => x.items).find((i) => i.item_key === itemKey);
    if (!item || marking.current.has(itemKey) || !(s.editable || item.section === 'H')) return;
    marking.current.add(itemKey);
    setError(null);
    registry.track(api.updateItem(s.id, itemKey, { checked: item.checked_at == null }))
      .then(onItem, (e) => setError(`${item.label}: not marked (${api.errorText(e)})`))
      .finally(() => { marking.current.delete(itemKey); });
  }, [registry, onItem]);

  const saveSession = useCallback((patch: api.SessionPatch, what: string): Promise<void> => {
    setError(null);
    return registry.track(api.updateSession(sessionRef.current.id, patch))
      .then(apply, (e) => setError(`${what} not saved: ${api.errorText(e)}`));
  }, [registry, apply]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = checklistKeyAction(e, { editable: sessionRef.current.editable });
      if (!a) return;
      if (a.kind === 'blur') {
        // Out of a field, back onto its row (the field saves on blur), so Enter and Tab carry on.
        const el = document.activeElement;
        const rowEl = el instanceof HTMLElement ? el.closest<HTMLElement>(`[${ROW_ATTR}]`) : null;
        if (rowEl && rowEl !== el) rowEl.focus();
        else if (el instanceof HTMLElement) el.blur();
        return;
      }
      e.preventDefault();
      if (a.kind === 'toggle') {
        toggle(a.itemKey);
        focusNextRow(e.target);
      } else if (a.kind === 'bias') {
        void saveSession({ user_bias: a.bias }, 'Bias');
      } else {
        void saveSession({ user_conviction: a.value }, 'Conviction');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, saveSession]);

  const lock = async () => {
    setBusy('lock');
    setError(null);
    try {
      // Every typed field first: a save landing after the lock would be refused.
      const ok = await registry.flushAll();
      if (!ok) {
        setError('Not locked: a field didn\'t save (marked "not saved" below). Fix it or clear it, then lock again.');
        return;
      }
      apply(await api.lockSession(id));
    } catch (e) {
      setError(`Not locked: ${api.errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const unlock = async () => {
    if (!window.confirm('Unlock this checklist? Its morning fields become editable again; the unlock time is recorded.')) return;
    setBusy('unlock');
    setError(null);
    try { apply(await api.unlockSession(id)); } catch (e) { setError(`Not unlocked: ${api.errorText(e)}`); } finally { setBusy(null); }
  };

  const refresh = async () => {
    setBusy('refresh');
    setError(null);
    try { apply(await api.refreshSession(id)); } catch (e) { setError(`Not refreshed: ${api.errorText(e)}`); } finally { setBusy(null); }
  };

  const clock = etClock(now);
  const lockDue = kind === 'daily' && current && editable && meta.trading_day && clock.minutes >= 570 && clock.minutes < 960;

  return (
    <div className="space-y-4" {...{ [SESSION_ATTR]: id }}>
      <div className={`${CARD} px-5 py-4 space-y-2`}>
        <div className="flex items-center gap-3 flex-wrap">
          <h2 className="text-xl font-mono text-gray-50">
            {kind === 'daily' ? dayLabel(session.session_date) : `Week of ${dayLabel(session.session_date)}`}
          </h2>
          {session.locked_at && <span className="text-sm font-mono text-emerald-300">Locked {when(session.locked_at)}</span>}
          {!current
            ? <span className="text-sm font-mono text-gray-500">past session</span>
            : editable && <span className="text-sm font-mono text-gray-400">open</span>}
          <span className="text-sm font-mono text-gray-400">{session.progress.checked} of {session.progress.total} marked</span>
          <span className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={!editable || session.refreshing || busy != null}
              className={BTN_N}
              title="Read every source again; your answers stay as they are"
            >
              {session.refreshing ? 'reading…' : 'Refresh'}
            </button>
            {session.locked_at
              ? current && <button type="button" onClick={() => void unlock()} disabled={busy != null} className={BTN_N}>Unlock</button>
              : editable && (
                <button type="button" onClick={() => void lock()} disabled={busy != null} className={BTN_P} title="Commit to the plan: the morning fields lock (the post-close review stays open)">
                  {busy === 'lock' ? 'Saving, then locking…' : 'Lock'}
                </button>
              )}
          </span>
        </div>
        <div className="text-sm font-mono text-gray-500 flex flex-wrap gap-x-4 gap-y-0.5">
          <span>created {when(session.created_at)} ({session.created_by})</span>
          <span>{session.refreshed_at ? `read ${when(session.refreshed_at)}` : session.refreshing ? 'first read running…' : 'not read yet'}</span>
          {/* The lock time is in the title line. */}
          {session.unlocked_at && <span>last unlocked {when(session.unlocked_at)}</span>}
        </div>
        <div className="text-xs font-mono text-gray-600">Tab / Enter mark a row · 1 2 3 bias · Shift+1–5 conviction · Esc leaves a field</div>
        {lockDue && (
          <div className="text-sm font-mono text-amber-300">It's past 9:30: lock today's plan to commit to it.</div>
        )}
        {!current && (
          <div className="text-sm text-gray-500">A past session: its morning fields stay as they were; the post-close review (H) can still be filled in.</div>
        )}
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />

      {kind === 'weekly' && current && (
        weekCard ? (
          <Section title={weekCard.title} aside={`week of ${dowDate(weekCard.monday)}`}>
            {weekCard.own ? <PostCloseReview session={session} onSession={apply} showCall /> : <PreviousWeek key={weekCard.monday} monday={weekCard.monday} />}
          </Section>
        ) : (
          <Section title="Last week">
            {ownWeek.error
              ? <ErrorLine error={`Week review not loaded: ${ownWeek.error}`} />
              : <div className="text-sm font-mono text-gray-500">Loading the week…</div>}
          </Section>
        )
      )}

      {session.sections.length === 0 && <ErrorLine error="This session came back without its sections: reload the tab." />}
      {session.sections.map((sec) => {
        const marked = sec.items.filter((i) => i.checked_at).length;
        return (
          <Section key={sec.section} title={`${sec.section} · ${sectionTitle(kind, sec.section, sec.title)}`} aside={sec.items.length ? `${marked} of ${sec.items.length}` : undefined}>
            {sec.items.length > 0 && (
              <div className="divide-y divide-gray-800/70">
                {sec.items.map((item) => (
                  <ItemRow
                    key={item.item_key}
                    item={item}
                    sessionId={id}
                    canEdit={editable || item.section === 'H'}
                    refreshing={session.refreshing}
                    onToggle={toggle}
                    onSaved={onItem}
                    notice={item.source_key === RISK_LIMITS_SOURCE && limitsChanged(item.auto, liveLimits) ? (
                      <div className="text-sm font-mono text-amber-300">
                        Settings changed since this was read ({when(item.auto?.asOf ?? null)}): the discipline rules use the current ones (Risk → Limits).
                        {editable ? ' Refresh reads them again.' : ' This copy stays as it was read.'}
                      </div>
                    ) : undefined}
                  />
                ))}
              </div>
            )}
            {sec.section === 'D' && (kind === 'daily' ? (
              <StocksInPlayTable
                session={session}
                onRows={(rows) => mutate(id, (s) => applySipRows(s, rows))}
                onRemoved={(uid) => mutate(id, (s) => removeSipRow(s, uid))}
                onReload={reload}
              />
            ) : (
              <p className="text-sm text-gray-500">Stocks in Play is on the daily checklist.</p>
            ))}
            {sec.section === 'F' && <DayState meta={meta} />}
            {sec.section === 'G' && <BiasFocus session={session} meta={meta} current={current} saveSession={saveSession} apply={apply} />}
            {sec.section === 'H' && (weekCard?.own
              // The same three fields are never edited in two places.
              ? <p className="text-sm text-gray-500">This week's review is at the top: Week just ended.</p>
              : <PostCloseReview session={session} onSession={apply} />)}
            {sec.items.length === 0 && !'DFGH'.includes(sec.section) && (
              <p className="text-sm text-gray-500">No items here: add some under Template & settings.</p>
            )}
          </Section>
        );
      })}
    </div>
  );
}

/** Section F's live line: the daily stop in $ and R, trades opened today, the giveback rule. */
function DayState({ meta }: { meta: Meta }) {
  const d = meta.discipline;
  const L = meta.limits;
  const g = givebackPlanText(d?.giveback, L);
  return (
    <div className="rounded border border-gray-800 bg-gray-950/40 px-4 py-2.5 text-sm font-mono flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <span className={SMALL_LABEL}>Today so far</span>
      <span className="text-gray-300">
        {stopText(L?.dailyLossCap, L?.riskUnitUsd)}
        {d?.stop.pnl != null && <> · realized <span className={d.stop.pnl < 0 ? 'text-red-300' : 'text-emerald-300'}>{signedUsd(d.stop.pnl)}</span></>}
        {d?.stop.hitAt && <span className="text-red-300"> · STOP HIT {etTime(d.stop.hitAt)}</span>}
      </span>
      {d ? (
        <>
          <span className={d.trades.over ? 'text-red-300' : 'text-gray-300'}>{tradesText(d.trades)}</span>
          <span className={LEVEL_TEXT[g.level]}>giveback: {g.text}</span>
        </>
      ) : (
        <span className="text-gray-500">trades and giveback: the discipline state didn't load</span>
      )}
    </div>
  );
}

const BIAS_ON: Record<Bias, string> = {
  risk_on: 'bg-emerald-600/80 text-white',
  neutral: 'bg-gray-600 text-white',
  risk_off: 'bg-red-600/80 text-white',
};

function BiasButtons({ value, disabled, onChange }: { value: Bias | null; disabled: boolean; onChange: (b: Bias | null) => void }) {
  return (
    <div className="flex rounded border border-gray-800 overflow-hidden w-fit">
      {BIASES.map((b, i) => (
        <button
          key={b}
          type="button"
          disabled={disabled}
          onClick={(e) => {
            // A mouse click lets go of focus, so Enter afterwards isn't a second click.
            if (e.detail > 0) e.currentTarget.blur();
            onChange(value === b ? null : b);
          }}
          // Locked: the call stays in colour, the others dim, so it reads as an answer, not a control.
          className={`px-5 py-2.5 text-base font-mono transition-colors disabled:cursor-not-allowed ${
            value === b ? BIAS_ON[b] : 'bg-gray-900 text-gray-400 enabled:hover:text-gray-200 disabled:opacity-40'
          }`}
        >
          <span className="text-xs text-gray-500 mr-1.5">{i + 1}</span>{BIAS_WORD[b]}
        </button>
      ))}
    </div>
  );
}

function BiasFocus({ session, meta, current, saveSession, apply }: {
  session: SessionView;
  meta: Meta;
  current: boolean;
  saveSession: (patch: api.SessionPatch, what: string) => Promise<void>;
  apply: (v: SessionView) => void;
}) {
  const editable = session.editable;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div className="space-y-4">
        <div className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Your bias <span className="normal-case tracking-normal text-gray-500">keys 1 · 2 · 3</span></span>
          <BiasButtons value={session.user_bias} disabled={!editable} onChange={(b) => void saveSession({ user_bias: b }, 'Bias')} />
        </div>
        <div className="space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Conviction <span className="normal-case tracking-normal text-gray-500">Shift+1–5</span></span>
          <StarRating value={session.user_conviction} disabled={!editable} onChange={(n) => void saveSession({ user_conviction: n }, 'Conviction')} />
        </div>
        <label className="block space-y-1.5">
          <span className={`${SMALL_LABEL} block`}>Game plan</span>
          <DraftTextarea
            value={session.game_plan}
            stamp={session.updated_at}
            rows={4}
            disabled={!editable}
            placeholder="one paragraph: what you'll trade, what you won't, what would change your mind"
            save={async (t) => {
              const v = await api.updateSession(session.id, { game_plan: t });
              apply(v);
              return v.updated_at;
            }}
          />
        </label>
      </div>
      <AiBiasPanel session={session} current={current} onSession={apply} />
    </div>
  );
}
