/**
 * Write up a trade through the five variables. The entry already exists (New
 * entry POSTs first), so a screenshot can be pasted the moment the form
 * opens. Text autosaves ~1.5 s after the last keystroke, and on Save, Done,
 * Ctrl+S or leaving the view. An entry linked to a trade gets the AI assist
 * under Trade Management (Phase 4, C6): it only appends a draft there when
 * asked, through the same draft as typing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RcTag } from '../../types';
import { fetchTags } from '../reportcard/api';
import TagInput from '../reportcard/TagInput';
import type { EntryPatch, EntrySection, Grade, PlaybookEntry, PlaybookImage, PlaybookSetup, Section } from './types';
import { DEFAULT_PASTE_SECTION, ENTRY_SECTIONS, SECTION_LABEL } from './types';
import { DEFAULT_TITLE, entryValuesOf as fromEntry, untouchedSince, type EntryValues as Form } from './entryValues';
import { ApiError, createSetup, deleteEntry, getEntry, linkEntryTrade, listSetups, setEntryTags, updateEntry } from './api';
import { useDraft, SaveStatus } from './useDraft';
import { useImages } from './useImages';
import { DropZone, usePasteAndDrop } from './paste';
import MarkdownField from './MarkdownField';
import ImageStrip from './ImageStrip';
import Lightbox from './Lightbox';
import LinkTradePicker from './LinkTradePicker';
import AssistPanel from './AssistPanel';
import { appendBlock } from './loopText';
import { LinkedTradeFacts } from './tradeUi';
import { BTN_D, BTN_N, BTN_P, CARD, CARD_BASE, Choice, ErrorLine, FIELD, LABEL, SMALL_LABEL } from './ui';

const DEFAULT_SECTION: EntrySection = DEFAULT_PASTE_SECTION;
const MOVE_TARGETS = ENTRY_SECTIONS.map((s) => ({ key: s.key as Section, label: s.label }));

function num(v: string): number | null {
  if (v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toPatch(p: Partial<Form>): EntryPatch {
  const out: Record<string, unknown> = {};
  for (const [k, raw] of Object.entries(p) as [keyof Form, string][]) {
    if (k === 'title') out.title = raw.trim() || DEFAULT_TITLE;
    else if (k === 'setup_id') out.setup_id = raw ? Number(raw) : null;
    else if (k === 'manual_net_pnl' || k === 'manual_r') out[k] = num(raw);
    else if (k === 'manual_symbol') out.manual_symbol = raw.trim().toUpperCase() || null;
    else out[k] = raw.trim() === '' ? null : raw;
  }
  return out as EntryPatch;
}

/** The linked trade's review and the entry disagree (a 409 on link): [entry's, review's]. */
type LinkConflict = { key: string; grade?: [Grade | null, Grade | null]; setup_id?: [number | null, number | null] };

interface Props {
  uid: string;
  /**
   * Made by New entry in this session: the entry as the server created it (a
   * Big Picture pre-filled from the morning checklist included). While the
   * form still holds only that, Back discards it and Discard replaces Delete.
   */
  created: PlaybookEntry | null;
  backLabel: string;
  onBack: () => void;
  onDone: () => void;
  onDeleted: () => void;
  onOpenTrade: (key: string) => void;
  /** Another entry (a similar one the assist lists); this form saves first. */
  onOpenEntry?: (uid: string) => void;
}

export default function EntryForm({ uid, created, backLabel, onBack, onDone, onDeleted, onOpenTrade, onOpenEntry }: Props) {
  const [entry, setEntry] = useState<PlaybookEntry | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [allTags, setAllTags] = useState<RcTag[]>([]);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [newSetup, setNewSetup] = useState<string | null>(null);
  // A double click (or Enter, then a click) on Create would POST twice; the second gets a 409.
  const [creatingSetup, setCreatingSetup] = useState(false);
  const creatingSetupRef = useRef(false);
  const deleting = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const [active, setActiveState] = useState<EntrySection>(DEFAULT_SECTION);
  const activeRef = useRef<EntrySection>(DEFAULT_SECTION);
  const [lightbox, setLightbox] = useState<{ images: PlaybookImage[]; start: number } | null>(null);
  const tagQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [picking, setPicking] = useState(false);
  const [linking, setLinking] = useState(false);
  const [conflict, setConflict] = useState<LinkConflict | null>(null);

  const activate = useCallback((s: EntrySection) => {
    activeRef.current = s;
    setActiveState(s);
  }, []);

  const draft = useDraft<Form, PlaybookEntry>({
    save: (patch, keepalive) => updateEntry(uid, toPatch(patch), keepalive ? { keepalive: true } : undefined),
    onSaved: setEntry,
  });
  const { form, set, reset, adopt, flush, abandon, pause, resume, hasUnsaved } = draft;
  const images = useImages(useCallback(async () => ({ entry: uid }), [uid]));
  const { setImages } = images;

  useEffect(() => {
    let cancelled = false;
    getEntry(uid)
      .then((e) => {
        if (cancelled) return;
        setEntry(e);
        reset(fromEntry(e));
        setImages(e.images);
        setTagIds(e.tags.map((t) => t.id));
      })
      .catch((e) => { if (!cancelled) setLoadError((e as Error).message); });
    fetchTags().then((t) => { if (!cancelled && t) setAllTags(t); }).catch(() => undefined);
    listSetups(true).then((s) => { if (!cancelled) setSetups(s); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [uid, reset, setImages]);

  usePasteAndDrop((files) => images.upload(activeRef.current, files), !!form);

  // Ctrl+S saves now instead of opening the browser's save dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void flush();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flush]);

  const goodIds = useMemo(() => new Set(allTags.filter((t) => t.kind === 'good').map((t) => t.id)), [allTags]);
  const badIds = useMemo(() => new Set(allTags.filter((t) => t.kind === 'bad').map((t) => t.id)), [allTags]);
  const selectedGood = tagIds.filter((id) => goodIds.has(id));
  const selectedBad = tagIds.filter((id) => badIds.has(id));

  const saveTags = (ids: number[]) => {
    setTagIds(ids);
    // Chained, so two quick changes reach the server in the order they were made.
    tagQueue.current = tagQueue.current
      .then(() => setEntryTags(uid, ids))
      .then(() => setError(null))
      .catch((e) => setError(`Tags not saved: ${(e as Error).message}`));
  };
  const onTagCreated = (t: RcTag) => setAllTags((all) => (all.some((x) => x.id === t.id) ? all : [...all, t]));

  const createInlineSetup = async () => {
    const name = (newSetup ?? '').trim();
    if (!name || creatingSetupRef.current) return;
    const existing = setups.find((s) => s.active === 1 && s.name === name);
    if (existing) {
      set('setup_id', String(existing.id));
      setNewSetup(null);
      return;
    }
    creatingSetupRef.current = true;
    setCreatingSetup(true);
    try {
      const s = await createSetup({ name });
      setSetups((all) => [...all.filter((x) => x.id !== s.id), s].sort((a, b) => a.name.localeCompare(b.name)));
      set('setup_id', String(s.id));
      setNewSetup(null);
      setError(null);
    } catch (e) {
      setError(`Setup not created: ${(e as Error).message}`);
    } finally {
      creatingSetupRef.current = false;
      setCreatingSetup(false);
    }
  };

  /** The server's entry after a link or unlink: grade, setup, timeframe and date now come from (or back from) the trade. */
  const applyLink = (e: PlaybookEntry) => {
    setEntry(e);
    // Anything typed while the request was out stays; the rest takes the server's values.
    if (hasUnsaved()) adopt(fromEntry(e)); else reset(fromEntry(e));
    setTagIds(e.tags.map((t) => t.id));
  };

  const link = async (key: string, prefer?: 'entry' | 'review') => {
    if (linking) return;
    setLinking(true);
    try {
      if (!(await flush())) { setError('Not linked: the latest changes did not save. Save, then link again.'); return; }
      applyLink(await linkEntryTrade(uid, key, prefer));
      setPicking(false);
      setConflict(null);
      setError(null);
    } catch (e) {
      const c = e instanceof ApiError && e.status === 409 ? e.body.conflict : null;
      if (c && typeof c === 'object') {
        setPicking(false);
        setConflict({ key, ...(c as Omit<LinkConflict, 'key'>) });
      } else {
        setError(`Not linked: ${(e as Error).message}`);
      }
    } finally {
      setLinking(false);
    }
  };

  const unlink = async () => {
    if (!window.confirm("Unlink this trade? The entry keeps its write-up and takes the review's grade, setup and tags as its own.")) return;
    setLinking(true);
    try {
      if (!(await flush())) { setError('Not unlinked: the latest changes did not save. Save, then try again.'); return; }
      applyLink(await linkEntryTrade(uid, null));
      setError(null);
    } catch (e) {
      setError(`Not unlinked: ${(e as Error).message}`);
    } finally {
      setLinking(false);
    }
  };

  // A new entry nobody has written in yet: every field as created (or blank), no trade linked since, no screenshots or tags.
  const createdValues = useMemo(() => (created ? fromEntry(created) : null), [created]);
  const untouchedNew = !!form && !!entry && createdValues != null && entry.trade_key == null && untouchedSince(form, createdValues)
    && images.images.length === 0 && images.uploads.length === 0 && tagIds.length === 0;

  // Unsaved edits stay queued until the DELETE succeeds: if it fails, the
  // form still holds them and they save as usual.
  const discard = async () => {
    if (deleting.current) return;
    deleting.current = true;
    pause();
    try {
      await deleteEntry(uid);
    } catch (e) {
      deleting.current = false;
      resume();
      setError(`Not deleted: ${(e as Error).message}`);
      return;
    }
    abandon();
    onDeleted();
  };

  const remove = async () => {
    if (!window.confirm('Delete this entry, its write-up and its screenshots? This cannot be undone.')) return;
    await discard();
  };

  const back = async () => {
    if (leaving) return;
    // A screenshot still uploading would succeed or fail out of sight once
    // the form closes; wait for it, and stay if one fails meanwhile.
    if (images.busy) {
      setLeaving(true);
      const failed = await images.idle();
      setLeaving(false);
      if (failed.length) {
        setError(`${failed.length === 1 ? 'A screenshot was' : `${failed.length} screenshots were`} not added (see the red tile${failed.length === 1 ? '' : 's'} below), so the form stayed open. Back again leaves anyway.`);
        return;
      }
    }
    // A New entry left untouched isn't kept as an "Untitled entry" holding
    // only its pre-fill. (Never true after a wait: busy means touched, and the uploads landed.)
    if (untouchedNew) { await discard(); return; }
    // (Leaving anyway still gets one more try as the form closes.)
    if (!(await flush()) && !window.confirm('The latest changes did not save. Leave anyway and lose them?')) return;
    onBack();
  };

  const done = async () => {
    if (await flush()) onDone();
  };

  /** A similar entry, from the assist: as Back, uploads and saves finish first. */
  const openOther = async (other: string) => {
    if (leaving || !onOpenEntry) return;
    if (images.busy) {
      setLeaving(true);
      const failed = await images.idle();
      setLeaving(false);
      if (failed.length) {
        setError(`${failed.length === 1 ? 'A screenshot was' : `${failed.length} screenshots were`} not added (see the red tile${failed.length === 1 ? '' : 's'} below), so the form stayed open.`);
        return;
      }
    }
    if (!(await flush()) && !window.confirm('The latest changes did not save. Leave anyway and lose them?')) return;
    onOpenEntry(other);
  };

  /** The assist's draft goes after what is in Trade Management now (typed, not yet saved, included); the autosave stores it. */
  const insertManagement = (markdown: string) => {
    set('trade_management', appendBlock(draft.formRef.current?.trade_management ?? '', markdown));
  };

  if (loadError) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={BTN_N}>← {backLabel}</button>
        <ErrorLine error={`Entry not loaded: ${loadError}`} />
      </div>
    );
  }
  if (!form || !entry) return <div className="text-gray-500 text-sm font-mono">Loading…</div>;

  const setupChoices = setups.filter((s) => s.active === 1 || String(s.id) === form.setup_id);
  const uploading = images.uploads.some((u) => !u.error);
  const linked = entry.trade_key != null;
  const setupName = (id: number | null) => (id == null ? 'none' : setups.find((s) => s.id === id)?.name ?? `#${id}`);

  return (
    <div className="space-y-4 max-w-5xl">
      {/* Header */}
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={() => void back()} disabled={leaving} className={BTN_N}>
          {leaving ? 'Finishing uploads…' : `← ${backLabel}`}
        </button>
        <div className="text-lg text-gray-100">Editing entry</div>
        <SaveStatus status={draft.status} />
        <div className="ml-auto flex items-center gap-2">
          {untouchedNew && (
            <button type="button" onClick={() => void discard()} className={BTN_N} title="Delete this entry: nothing has been written in it yet">Discard</button>
          )}
          {!untouchedNew && <button type="button" onClick={() => void remove()} className={BTN_D}>Delete</button>}
          <button type="button" onClick={() => void flush()} className={BTN_N} title="Save now (Ctrl+S)">Save</button>
          <button
            type="button"
            onClick={() => void done()}
            disabled={uploading}
            className={BTN_P}
            title={uploading ? 'Wait for the uploads to finish' : 'Save and view the entry'}
          >
            Done
          </button>
        </div>
      </div>

      <div className="text-sm font-mono text-gray-400">
        Ctrl+V pastes screenshots into the highlighted section, now <span className="text-blue-300">{SECTION_LABEL[active]}</span>.
        Click a section to choose it, or drop image files on any section.
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <ErrorLine error={images.error} onDismiss={() => images.setError(null)} />

      {/* The trade */}
      <section className={`${CARD} p-5 space-y-5`}>
        <div>
          <span className={LABEL}>Title</span>
          <input
            value={form.title}
            onChange={(e) => set('title', e.target.value)}
            placeholder={DEFAULT_TITLE}
            className={FIELD}
          />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <span className={LABEL}>Setup</span>
            <select
              value={newSetup != null ? '__new' : form.setup_id}
              onChange={(e) => {
                if (e.target.value === '__new') { setNewSetup(''); return; }
                setNewSetup(null);
                set('setup_id', e.target.value);
              }}
              disabled={creatingSetup}
              className={FIELD}
            >
              <option value="">— none —</option>
              {setupChoices.map((s) => (
                <option key={s.id} value={String(s.id)}>{s.name}{s.active ? '' : ' (retired)'}</option>
              ))}
              <option value="__new">New setup…</option>
            </select>
            {newSetup != null && (
              <div className="flex gap-2 mt-2">
                <input
                  autoFocus
                  value={newSetup}
                  onChange={(e) => setNewSetup(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); void createInlineSetup(); }
                    else if (e.key === 'Escape' && !creatingSetup) { e.preventDefault(); setNewSetup(null); }
                  }}
                  readOnly={creatingSetup}
                  placeholder="setup name"
                  className={FIELD}
                />
                <button type="button" onClick={() => void createInlineSetup()} disabled={creatingSetup || !newSetup.trim()} className={BTN_P}>
                  {creatingSetup ? 'Creating…' : 'Create'}
                </button>
                <button type="button" onClick={() => setNewSetup(null)} disabled={creatingSetup} className={BTN_N}>Cancel</button>
              </div>
            )}
          </div>
          {linked ? (
            <>
              <div>
                <span className={LABEL}>Timeframe</span>
                <div className="text-lg text-gray-100 py-2.5">{entry.timeframe ?? '—'} <span className="text-sm text-gray-500">from the trade</span></div>
              </div>
              <div>
                <span className={LABEL}>Session date</span>
                <div className="text-lg font-mono text-gray-100 py-2.5">{entry.session_date ?? '—'} <span className="text-sm font-sans text-gray-500">from the trade</span></div>
              </div>
            </>
          ) : (
            <>
              <div>
                <span className={LABEL}>Timeframe</span>
                <Choice value={form.timeframe} options={['intraday', 'swing'] as const} onChange={(v) => set('timeframe', v)} />
              </div>
              <div>
                <span className={LABEL}>Session date</span>
                <input type="date" value={form.session_date} onChange={(e) => set('session_date', e.target.value)} className={FIELD} />
              </div>
            </>
          )}
        </div>
        <div>
          <span className={LABEL}>Grade</span>
          <div className="flex items-center gap-4">
            <Choice value={form.grade} options={['A', 'B', 'C'] as const} onChange={(v) => set('grade', v)} />
            <span className="text-sm text-gray-400">process grade, not P&L{linked ? "; shared with the trade's review" : ''}</span>
          </div>
        </div>
      </section>

      {/* The trade: linked from the fills, else typed in by hand (or link a trade) */}
      {linked ? (
        <section className={`${CARD} p-5 space-y-3`}>
          <span className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Trade</span>
          <LinkedTradeFacts trade={entry.trade} missing={entry.trade_missing} onOpenTrade={onOpenTrade}>
            <button type="button" onClick={() => void unlink()} disabled={linking} className={BTN_N}>Unlink trade</button>
          </LinkedTradeFacts>
        </section>
      ) : (
      <section className={`${CARD} p-5 space-y-4`}>
        <div className="flex items-baseline gap-3 flex-wrap">
          <span className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Trade</span>
          <span className="text-sm text-gray-400">typed in by hand (or link a trade)</span>
          <button type="button" onClick={() => { setConflict(null); setPicking(true); }} disabled={linking} className={`${BTN_N} ml-auto`}>Link trade…</button>
        </div>
        {conflict && (
          <div className="border border-amber-700/60 bg-amber-900/10 rounded p-3 space-y-2">
            <div className="text-sm text-amber-100">The entry and the trade's review disagree. Which to keep?</div>
            {conflict.grade && (
              <div className="text-sm font-mono text-gray-200">grade: this entry {conflict.grade[0] ?? 'none'} · the review {conflict.grade[1] ?? 'none'}</div>
            )}
            {conflict.setup_id && (
              <div className="text-sm font-mono text-gray-200">setup: this entry {setupName(conflict.setup_id[0])} · the review {setupName(conflict.setup_id[1])}</div>
            )}
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => void link(conflict.key, 'entry')} disabled={linking} className={BTN_N}>Keep the entry's</button>
              <button type="button" onClick={() => void link(conflict.key, 'review')} disabled={linking} className={BTN_N}>Keep the review's</button>
              <button type="button" onClick={() => setConflict(null)} disabled={linking} className={BTN_N}>Cancel</button>
            </div>
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <div>
            <span className={LABEL}>Symbol</span>
            <input
              value={form.manual_symbol}
              onChange={(e) => set('manual_symbol', e.target.value.toUpperCase())}
              placeholder="NVDA"
              className={`${FIELD} font-mono`}
            />
          </div>
          <div>
            <span className={LABEL}>Direction</span>
            <Choice value={form.manual_direction} options={['long', 'short'] as const} onChange={(v) => set('manual_direction', v)} />
          </div>
          <div />
          <div>
            <span className={LABEL}>Opened</span>
            <input type="date" value={form.manual_opened_on} onChange={(e) => set('manual_opened_on', e.target.value)} className={FIELD} />
          </div>
          <div>
            <span className={LABEL}>Closed</span>
            <input type="date" value={form.manual_closed_on} onChange={(e) => set('manual_closed_on', e.target.value)} className={FIELD} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className={LABEL}>Net P&L ($)</span>
              <input type="number" step="0.01" value={form.manual_net_pnl} onChange={(e) => set('manual_net_pnl', e.target.value)} className={FIELD} />
            </div>
            <div>
              <span className={LABEL}>R</span>
              <input type="number" step="0.01" value={form.manual_r} onChange={(e) => set('manual_r', e.target.value)} className={FIELD} />
            </div>
          </div>
        </div>
      </section>
      )}

      <section className={`${CARD} p-5`}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <span className={LABEL}>Good habits</span>
            <TagInput kind="good" allTags={allTags} selectedIds={selectedGood} onChange={(ids) => saveTags([...ids, ...selectedBad])} onTagCreated={onTagCreated} />
          </div>
          <div>
            <span className={LABEL}>Bad habits</span>
            <TagInput kind="bad" allTags={allTags} selectedIds={selectedBad} onChange={(ids) => saveTags([...selectedGood, ...ids])} onTagCreated={onTagCreated} />
          </div>
        </div>
      </section>

      {/* The five variables */}
      {ENTRY_SECTIONS.map((s) => {
        const isActive = active === s.key;
        return (
          <DropZone
            key={s.key}
            onFiles={(files) => { activate(s.key); images.upload(s.key, files); }}
            onFocus={() => activate(s.key)}
            onMouseDown={() => activate(s.key)}
            className={`${CARD_BASE} ${isActive ? 'border-blue-600/70' : 'border-gray-800'} p-5 space-y-3 transition-colors`}
          >
            <div>
              <div className="flex items-center gap-3">
                <span className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">{s.label}</span>
                {isActive && <span className={`${SMALL_LABEL} text-blue-300`}>paste target</span>}
              </div>
              <div className="text-sm text-gray-400 mt-1">{s.prompt}</div>
            </div>
            <MarkdownField value={form[s.key]} onChange={(v) => set(s.key, v)} />
            {/* C6: Trade Management only, and only with the trade its draft is written from. */}
            {s.key === 'trade_management' && entry.trade_key != null && entry.trade != null && !entry.trade_missing && (
              <AssistPanel
                uid={uid}
                onInsert={insertManagement}
                onOpenEntry={onOpenEntry ? (other) => void openOther(other) : undefined}
              />
            )}
            <ImageStrip
              section={s.key}
              images={images.inSection(s.key)}
              uploads={images.uploads.filter((u) => u.section === s.key)}
              active={isActive}
              onActivate={() => activate(s.key)}
              onFiles={(files) => images.upload(s.key, files)}
              onReorder={(ids) => void images.reorder(ids)}
              onMove={(id, to) => void images.move(id, to)}
              moveTargets={MOVE_TARGETS}
              onCaption={(id, c) => void images.setCaption(id, c)}
              onDelete={(id) => void images.remove(id)}
              onOpen={(img) => {
                const all = images.images;
                setLightbox({ images: all, start: all.findIndex((i) => i.id === img.id) });
              }}
              onDismissUpload={images.dismissUpload}
            />
          </DropZone>
        );
      })}

      <div className="flex items-center justify-end gap-3">
        <SaveStatus status={draft.status} />
        <button type="button" onClick={() => void flush()} className={BTN_N}>Save</button>
        <button type="button" onClick={() => void done()} disabled={uploading} className={BTN_P}>Done</button>
      </div>

      {lightbox && <Lightbox images={lightbox.images} start={lightbox.start} onClose={() => setLightbox(null)} />}
      {picking && (
        <LinkTradePicker
          title="Link a trade to this entry"
          query={{ linked: false }}
          initialTicker={form.manual_symbol}
          busy={linking}
          onPick={(t) => void link(t.key)}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}
