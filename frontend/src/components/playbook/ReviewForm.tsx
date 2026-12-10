/**
 * A trade's review: process grade, setup, planned stop / target, typed risk $,
 * tags and a note, all stored in its playbook_reviews row (the one writer of
 * grade and setup; a linked entry reads them from here). Grade, setup and
 * tags save on change; the number fields and the note save when they lose
 * focus, on Enter, or on Save. Every save answers with the whole Trade.
 *
 * A save that fails, or a typed value that isn't a number, leaves the field
 * on screen marked unsaved, with the reason; Save sends every unsaved field
 * again (reviewDraft.ts keeps that state). `handle.settle()` lets the inbox
 * wait for it all before a card leaves.
 */
import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import type { RcTag } from '../../types';
import { fetchTags } from '../reportcard/api';
import TagInput from '../reportcard/TagInput';
import type { PlaybookSetup } from './types';
import type { Trade, TradeSummary } from './tradeTypes';
import { createSetup, putReview } from './api';
import { RISK_NOTE_WORD, stopFieldOf } from './tradeText';
import {
  ReviewDraft, problemText, refusalText, reviewValuesOf,
  type ReviewField, type ReviewProblem, type ReviewTextField, type ReviewValues,
} from './reviewDraft';
import { plannedStopNote, reviewStopLabel } from './sipText';
import { BTN_N, BTN_P, Choice, ErrorLine, FIELD_SM, SMALL_LABEL, todayEt } from './ui';

export interface ReviewFormHandle {
  readonly tradeKey: string;
  /**
   * Sends every unsaved field and waits for every save in flight. Resolves to
   * the labels of the fields still not saved (a refused value, a failed
   * save), [] when everything is.
   */
  settle(): Promise<string[]>;
}

interface Props {
  trade: TradeSummary;
  setups: PlaybookSetup[];
  onSaved: (t: Trade) => void;
  /** A new setup made here, for the caller's own list. */
  onSetupCreated?: (s: PlaybookSetup) => void;
  /** The inbox card's short form: no target, no tags. */
  compact?: boolean;
  /** The stop input (the typed risk $ input on a multi-leg trade): the inbox's "s" focuses it. */
  stopRef?: Ref<HTMLInputElement>;
  handle?: Ref<ReviewFormHandle>;
  /** Every field is saved again (the inbox drops its "not saved" message then). */
  onAllSaved?: () => void;
}

export default function ReviewForm({ trade, setups, onSaved, onSetupCreated, compact = false, stopRef, handle, onAllSaved }: Props) {
  const key = trade.key;
  const draftRef = useRef<ReviewDraft | null>(null);
  if (!draftRef.current) draftRef.current = new ReviewDraft(reviewValuesOf(trade));
  const draft = draftRef.current;
  const [vals, setVals] = useState<ReviewValues>(draft.values);
  const [unsaved, setUnsaved] = useState<ReviewField[]>([]);
  const [problems, setProblems] = useState<Partial<Record<ReviewField, ReviewProblem>>>({});
  const [otherError, setOtherError] = useState<string | null>(null);
  const [allTags, setAllTags] = useState<RcTag[]>([]);
  const [newSetup, setNewSetup] = useState<string | null>(null);
  const [saving, setSaving] = useState(0);
  // Saves run one after another, so two quick changes land in the order they were made.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onAllSavedRef = useRef(onAllSaved);
  onAllSavedRef.current = onAllSaved;

  useEffect(() => { if (!unsaved.length) onAllSavedRef.current?.(); }, [unsaved]);

  const sync = () => {
    setVals(draft.values);
    setUnsaved(draft.unsaved());
  };

  // A saved Trade (here or elsewhere) refreshes every field that isn't unsaved here.
  useEffect(() => {
    draft.adopt(reviewValuesOf(trade));
    sync();
  }, [trade]);

  useEffect(() => {
    if (compact) return;
    let cancelled = false;
    fetchTags().then((t) => { if (!cancelled && t) setAllTags(t); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [compact]);

  const option = trade.asset_type === 'option';
  const multi = trade.leg_count > 1;
  const sf = stopFieldOf(trade);
  const LABEL: Record<ReviewField, string> = {
    grade: 'grade',
    setup_id: 'setup',
    planned_stop: option ? 'premium stop' : 'stop',
    planned_target: option ? 'premium target' : 'target',
    planned_risk_usd: 'typed risk $',
    tag_ids: 'tags',
    note: 'note',
  };

  /**
   * Sends the unsaved fields named (all when none are). A value that isn't a
   * number stays unsent, with a message; true only when everything named saved.
   */
  const send = (only?: ReviewField[]): Promise<boolean> => {
    const { send: s, refused } = draft.take(only);
    setProblems((cur) => {
      const next = { ...cur };
      if (s) for (const k of s.fields) delete next[k];
      for (const r of refused) next[r.field] = { kind: 'refused', text: refusalText(r, LABEL) };
      return next;
    });
    sync();
    if (!s) return Promise.resolve(refused.length === 0);
    setSaving((n) => n + 1);
    const p = queue.current
      .then(() => putReview(key, s.patch))
      .then(
        (t) => {
          draft.answered(s.id, true);
          setProblems((cur) => {
            const next = { ...cur };
            for (const k of s.fields) if (next[k]?.kind === 'failed') delete next[k];
            return next;
          });
          onSavedRef.current(t);
          return true;
        },
        (e) => {
          const back = draft.answered(s.id, false);
          const error = (e as Error).message;
          if (back.length) {
            setProblems((cur) => {
              const next = { ...cur };
              for (const k of back) next[k] = { kind: 'failed', error };
              return next;
            });
          }
          return false;
        },
      )
      .finally(() => { setSaving((n) => n - 1); sync(); });
    queue.current = p;
    return p.then((ok) => ok && refused.length === 0);
  };

  /** A choice saves at once. */
  const choose = <K extends ReviewField>(k: K, v: ReviewValues[K]) => {
    draft.change(k, v);
    void send([k]);
  };

  const type = (k: ReviewTextField, v: string) => {
    draft.change(k, v);
    sync();
  };

  useImperativeHandle(handle, () => ({
    tradeKey: key,
    settle: async () => {
      await send();
      // Every save queued until now, including one queued while waiting.
      for (let q = queue.current; ; q = queue.current) {
        await q;
        if (q === queue.current) break;
      }
      return draft.unsaved().map((k) => LABEL[k]);
    },
  }));

  const createInlineSetup = async () => {
    const name = (newSetup ?? '').trim();
    if (!name) return;
    try {
      const s = await createSetup({ name });
      onSetupCreated?.(s);
      setNewSetup(null);
      setOtherError(null);
      choose('setup_id', String(s.id));
    } catch (e) {
      setOtherError(`Setup not created: ${(e as Error).message}`);
    }
  };

  const goodIds = useMemo(() => new Set(allTags.filter((t) => t.kind === 'good').map((t) => t.id)), [allTags]);
  const badIds = useMemo(() => new Set(allTags.filter((t) => t.kind === 'bad').map((t) => t.id)), [allTags]);
  const selectedGood = vals.tag_ids.filter((id) => goodIds.has(id));
  const selectedBad = vals.tag_ids.filter((id) => badIds.has(id));
  const onTagCreated = (t: RcTag) => setAllTags((all) => (all.some((x) => x.id === t.id) ? all : [...all, t]));

  const error = [problemText(problems, LABEL), otherError].filter(Boolean).join(' · ') || null;

  const setupChoices = setups.filter((s) => s.active === 1 || String(s.id) === vals.setup_id);
  // The morning's Stocks in Play stop comes first (C2); the review's stop is the fallback.
  const planNote = plannedStopNote(trade, todayEt());
  const numberInput = (k: ReviewTextField, ref?: Ref<HTMLInputElement>) => (
    <label className="flex flex-col gap-1">
      <span className={SMALL_LABEL}>{k === 'planned_stop' ? reviewStopLabel(trade) : LABEL[k]}</span>
      <input
        ref={ref}
        inputMode="decimal"
        value={vals[k]}
        onChange={(e) => type(k, e.target.value)}
        onBlur={() => void send([k])}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void send([k]); } }}
        placeholder={k === 'planned_risk_usd' ? '$' : ''}
        className={`${FIELD_SM} w-32 font-mono ${problems[k] ? 'border-red-700' : ''}`}
      />
    </label>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>grade <span className="normal-case tracking-normal text-gray-500">process grade, not P&L</span></span>
          {/* Released focus: in the inbox, Enter after clicking a grade opens the trade instead of clearing it. */}
          <Choice value={vals.grade} options={['A', 'B', 'C'] as const} onChange={(v) => choose('grade', v)} releaseFocus />
        </div>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>setup</span>
          <select
            value={newSetup != null ? '__new' : vals.setup_id}
            onChange={(e) => {
              if (e.target.value === '__new') { setNewSetup(''); return; }
              setNewSetup(null);
              choose('setup_id', e.target.value);
            }}
            className={`${FIELD_SM} min-w-[12rem]`}
          >
            <option value="">— none —</option>
            {setupChoices.map((s) => <option key={s.id} value={String(s.id)}>{s.name}{s.active ? '' : ' (retired)'}</option>)}
            <option value="__new">New setup…</option>
          </select>
        </label>
        {newSetup != null && (
          <div className="flex items-end gap-2">
            <input
              autoFocus
              value={newSetup}
              onChange={(e) => setNewSetup(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); void createInlineSetup(); }
                else if (e.key === 'Escape') { e.preventDefault(); setNewSetup(null); }
              }}
              placeholder="setup name"
              className={`${FIELD_SM} w-48`}
            />
            <button type="button" onClick={() => void createInlineSetup()} disabled={!newSetup.trim()} className={BTN_P}>Create</button>
            <button type="button" onClick={() => setNewSetup(null)} className={BTN_N}>Cancel</button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-4">
        {!multi && numberInput('planned_stop', sf.field === 'planned_stop' ? stopRef : undefined)}
        {!multi && !compact && numberInput('planned_target')}
        {numberInput('planned_risk_usd', sf.field === 'planned_risk_usd' ? stopRef : undefined)}
        <div className="text-sm text-gray-400 pb-2 max-w-md">
          {multi
            ? RISK_NOTE_WORD.typed_only
            : option
              ? 'An option\'s stop is a premium stop; an underlying level never gives it R. A typed risk $ overrides the stop.'
              : 'A typed risk $ overrides the stop.'}
        </div>
      </div>
      {planNote && (
        <div className={`text-sm font-mono ${planNote.warn ? 'text-amber-300' : 'text-sky-200'}`}>{planNote.text}</div>
      )}

      {!compact && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <span className={`${SMALL_LABEL} block mb-1`}>good habits</span>
            <TagInput kind="good" allTags={allTags} selectedIds={selectedGood} onChange={(ids) => choose('tag_ids', [...ids, ...selectedBad])} onTagCreated={onTagCreated} />
          </div>
          <div>
            <span className={`${SMALL_LABEL} block mb-1`}>bad habits</span>
            <TagInput kind="bad" allTags={allTags} selectedIds={selectedBad} onChange={(ids) => choose('tag_ids', [...selectedGood, ...ids])} onTagCreated={onTagCreated} />
          </div>
        </div>
      )}

      <label className="flex flex-col gap-1">
        <span className={SMALL_LABEL}>note</span>
        <textarea
          value={vals.note}
          onChange={(e) => type('note', e.target.value)}
          onBlur={() => void send(['note'])}
          rows={compact ? 2 : 3}
          placeholder="what you saw, what you'd do again"
          className={`${FIELD_SM} w-full`}
        />
      </label>

      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void send()} className={BTN_N}>Save</button>
        {saving > 0
          ? <span className="text-sm font-mono text-gray-400">saving…</span>
          : unsaved.length > 0 && <span className="text-sm font-mono text-amber-300">unsaved: {unsaved.map((k) => LABEL[k]).join(', ')}</span>}
      </div>
      <ErrorLine error={error} onDismiss={() => { setProblems({}); setOtherError(null); }} />
    </div>
  );
}
