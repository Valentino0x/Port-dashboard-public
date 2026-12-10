/**
 * Create or edit a setup: its name, timeframe, rules (markdown) and its own
 * screenshots. A new setup is created by its first save (a name is required,
 * and names are unique); from then on it autosaves like an entry. Pasting a
 * screenshot into a named new setup creates it first. Phase 4: a setup can
 * link a JACK named screen, whose members the evening run turns into the
 * setup's candidates for the next morning's Stocks in Play.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlaybookImage, PlaybookSetup, SetupPatch, SetupTextField, SetupTimeframe } from './types';
import { SETUP_FIELDS, SETUP_TIMEFRAME_LABEL } from './types';
import { createSetup, getSetup, listJackScreens, updateSetup, type JackScreen } from './api';
import { useDraft, SaveStatus } from './useDraft';
import { useImages } from './useImages';
import { DropZone, usePasteAndDrop } from './paste';
import MarkdownField from './MarkdownField';
import ImageStrip from './ImageStrip';
import Lightbox from './Lightbox';
import { BTN_N, BTN_P, CARD, Choice, ErrorLine, FIELD, LABEL, NoteLine } from './ui';

/** jack_screen '' = none (saved as null). */
type Form = { name: string; timeframe: SetupTimeframe | ''; jack_screen: string } & Record<SetupTextField, string>;

const EMPTY: Form = {
  name: '', timeframe: '', jack_screen: '',
  description: '', ideal_conditions: '', rules_entry: '', rules_stop: '', rules_target: '', invalidation: '',
};

function fromSetup(s: PlaybookSetup): Form {
  const f: Form = { ...EMPTY, name: s.name, timeframe: s.timeframe ?? '', jack_screen: s.jack_screen ?? '' };
  for (const { key } of SETUP_FIELDS) f[key] = s[key] ?? '';
  return f;
}

function toPatch(p: Partial<Form>): SetupPatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p) as [keyof Form, string][]) {
    out[k] = k === 'name' ? v.trim() : v.trim() === '' ? null : v;
  }
  return out as SetupPatch;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a create under a retired name brought back with it, or null for a setup that is new. */
function revivedNote(s: PlaybookSetup, filledFields: boolean): string | null {
  const parts = [
    filledFields && 'what was written for it before (filled in below)',
    s.image_count > 0 && plural(s.image_count, 'screenshot', 'screenshots'),
    s.entry_count > 0 && plural(s.entry_count, 'linked entry', 'linked entries'),
  ].filter((p): p is string => !!p);
  if (!parts.length) return null;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `"${s.name}" was a retired setup and is back, with ${list}. Change or clear anything you don't want.`;
}

interface Props {
  id: number | null;
  onCreated: (id: number) => void;
  onBack: () => void;
  onDone: (id: number) => void;
}

export default function SetupForm({ id: initialId, onCreated, onBack, onDone }: Props) {
  const idRef = useRef<number | null>(initialId);
  const [id, setId] = useState<number | null>(initialId);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [screens, setScreens] = useState<JackScreen[] | null>(null);
  const [screensError, setScreensError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listJackScreens()
      .then((s) => { if (!cancelled) setScreens(s); })
      .catch((e) => { if (!cancelled) setScreensError((e as Error).message); });
    return () => { cancelled = true; };
  }, []);

  const draft = useDraft<Form, PlaybookSetup>({
    save: async (patch, keepalive) => {
      if (idRef.current != null) return updateSetup(idRef.current, toPatch(patch), keepalive ? { keepalive: true } : undefined);
      const name = draft.formRef.current?.name.trim() ?? '';
      if (!name) throw new Error('give the setup a name first');
      const created = await createSetup({ ...toPatch(patch), name });
      idRef.current = created.id;
      setId(created.id);
      onCreated(created.id);
      // A retired name comes back as its old row, rules and screenshots
      // included (only the fields sent are overwritten). Show them, rather
      // than empty boxes over text that is stored.
      const filled = draft.adopt(fromSetup(created));
      setNote(revivedNote(created, filled.length > 0));
      if (created.image_count > 0) {
        getSetup(created.id)
          .then((d) => images.setImages((all) => [...d.images.filter((i) => !all.some((a) => a.id === i.id)), ...all]))
          .catch((e) => images.setError(`Its earlier screenshots didn't load: ${(e as Error).message}`));
      }
      return created;
    },
    autosave: id != null,
  });
  const { form, set, reset, flush, formRef } = draft;

  const resolveOwner = useCallback(async () => {
    if (idRef.current == null) {
      if (!formRef.current?.name.trim()) throw new Error('name the setup first, then paste');
      await flush();
      if (idRef.current == null) throw new Error('the setup was not created');
    }
    return { setup: idRef.current };
  }, [flush, formRef]);
  const images = useImages(resolveOwner);
  const { setImages } = images;

  // Loaded once per form: the id prop arriving after a create here must not
  // reload the form over what was typed meanwhile.
  const loadId = useRef(initialId).current;
  useEffect(() => {
    if (loadId == null) { reset({ ...EMPTY }); return; }
    let cancelled = false;
    getSetup(loadId)
      .then((d) => {
        if (cancelled) return;
        reset(fromSetup(d.setup));
        setImages(d.images);
      })
      .catch((e) => { if (!cancelled) setLoadError((e as Error).message); });
    return () => { cancelled = true; };
  }, [loadId, reset, setImages]);

  usePasteAndDrop((files) => images.upload('setup', files), !!form);

  /** Saves (creating the setup the first time), then anything typed while that ran. */
  const save = useCallback(async (): Promise<boolean> => {
    if (!(await flush())) return false;
    return flush();
  }, [flush]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [save]);

  const back = async () => {
    if (leaving) return;
    // As on the entry form: an upload in flight would succeed or fail out of sight.
    if (images.busy) {
      setLeaving(true);
      const failed = await images.idle();
      setLeaving(false);
      if (failed.length) {
        images.setError(`${failed.length === 1 ? 'A screenshot was' : `${failed.length} screenshots were`} not added (see the red tile${failed.length === 1 ? '' : 's'}), so the form stayed open. Back again leaves anyway.`);
        return;
      }
    }
    if (idRef.current == null && draft.hasUnsaved()) {
      if (!window.confirm('Leave without creating this setup? What you typed is dropped.')) return;
      draft.abandon();
    } else if (!(await flush()) && !window.confirm('The latest changes did not save. Leave anyway and lose them?')) {
      return;
    }
    onBack();
  };

  const done = async () => {
    if ((await save()) && idRef.current != null) onDone(idRef.current);
  };

  if (loadError) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={BTN_N}>← Back</button>
        <ErrorLine error={`Setup not loaded: ${loadError}`} />
      </div>
    );
  }
  if (!form) return <div className="text-gray-500 text-sm font-mono">Loading…</div>;

  const isNew = id == null;
  const uploading = images.uploads.some((u) => !u.error);
  const setupImages = images.inSection('setup');

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex items-center gap-3 flex-wrap">
        <button type="button" onClick={() => void back()} disabled={leaving} className={BTN_N}>
          {leaving ? 'Finishing uploads…' : '← Back'}
        </button>
        <div className="text-lg text-gray-100">{isNew ? 'New setup' : 'Editing setup'}</div>
        <SaveStatus status={draft.status} />
        <div className="ml-auto flex items-center gap-2">
          <button type="button" onClick={() => void save()} disabled={!form.name.trim()} className={isNew ? BTN_P : BTN_N}>
            {isNew ? 'Create setup' : 'Save'}
          </button>
          {!isNew && (
            <button type="button" onClick={() => void done()} disabled={uploading} className={BTN_P}>Done</button>
          )}
        </div>
      </div>

      <NoteLine note={note} onDismiss={() => setNote(null)} />
      <ErrorLine error={images.error} onDismiss={() => images.setError(null)} />

      <section className={`${CARD} p-5 space-y-5`}>
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
          <div>
            <span className={LABEL}>Name</span>
            <input
              autoFocus={isNew}
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="e.g. Opening-range breakout on earnings"
              className={FIELD}
            />
          </div>
          <div>
            <span className={LABEL}>Timeframe</span>
            <Choice
              value={form.timeframe}
              options={['intraday', 'swing', 'both'] as const}
              labels={{ both: SETUP_TIMEFRAME_LABEL.both }}
              onChange={(v) => set('timeframe', v)}
            />
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
          <div>
            <span className={LABEL}>JACK screen</span>
            <select value={form.jack_screen} onChange={(e) => set('jack_screen', e.target.value)} className={FIELD}>
              <option value="">none</option>
              {(screens ?? []).map((s) => (
                <option key={s.name} value={s.name} title={s.description}>{s.name}{s.enabled ? '' : ' (disabled)'}</option>
              ))}
              {/* A link to a screen since deleted (or not loaded) stays visible rather than reading as none. */}
              {form.jack_screen && !(screens ?? []).some((s) => s.name === form.jack_screen) && (
                <option value={form.jack_screen}>{form.jack_screen}{screens ? ' (no longer exists)' : ''}</option>
              )}
            </select>
            <div className="text-sm text-gray-400 mt-1">
              Its members each evening become this setup's candidates for the next morning's Stocks in Play.
            </div>
            {screensError && <div className="text-xs font-mono text-gray-500 mt-1">JACK screens not loaded: {screensError}</div>}
          </div>
        </div>
      </section>

      {SETUP_FIELDS.map((f) => (
        <section key={f.key} className={`${CARD} p-5 space-y-3`}>
          <div>
            <span className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">{f.label}</span>
            <div className="text-sm text-gray-400 mt-1">{f.prompt}</div>
          </div>
          <MarkdownField value={form[f.key]} onChange={(v) => set(f.key, v)} />
        </section>
      ))}

      <DropZone onFiles={(files) => images.upload('setup', files)} className={`${CARD} p-5 space-y-3`}>
        <div>
          <span className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Screenshots</span>
          <div className="text-sm text-gray-400 mt-1">
            Reference charts for the pattern. Ctrl+V anywhere on this form pastes here; drop files on this box, or use +.
            {isNew && ' Name the setup first: pasting creates it.'}
          </div>
        </div>
        <ImageStrip
          section="setup"
          images={setupImages}
          uploads={images.uploads}
          active
          onFiles={(files) => images.upload('setup', files)}
          onReorder={(ids) => void images.reorder(ids)}
          onCaption={(imgId, c) => void images.setCaption(imgId, c)}
          onDelete={(imgId) => void images.remove(imgId)}
          onOpen={(img: PlaybookImage) => setLightbox(setupImages.findIndex((i) => i.id === img.id))}
          onDismissUpload={images.dismissUpload}
        />
      </DropZone>

      <div className="flex items-center justify-end gap-3">
        <SaveStatus status={draft.status} />
        <button type="button" onClick={() => void save()} disabled={!form.name.trim()} className={isNew ? BTN_P : BTN_N}>
          {isNew ? 'Create setup' : 'Save'}
        </button>
        {!isNew && <button type="button" onClick={() => void done()} disabled={uploading} className={BTN_P}>Done</button>}
      </div>

      {lightbox != null && <Lightbox images={setupImages} start={lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}
