/**
 * Form state with a Save button plus a debounced autosave.
 *
 * The local form is the only truth for what's typed: a save response never
 * writes back into it (adopt() fills only fields never typed into), so text
 * typed while a save is in flight survives. Each
 * save sends only the fields changed since the last one went out (a pop-out
 * window editing another field isn't clobbered), saves never overlap (an older
 * PUT can't land after a newer one), and a failed save puts its fields back to
 * be sent with the next change or Save click — it never retries in a loop.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type SaveState =
  | { state: 'clean' }
  | { state: 'dirty' }
  | { state: 'saving' }
  | { state: 'saved'; at: Date }
  | { state: 'error'; error: string };

interface Options<F, R> {
  /** Sends a patch; keepalive is set for the save fired as the view closes. */
  save: (patch: Partial<F>, keepalive: boolean) => Promise<R>;
  onSaved?: (result: R) => void;
  /** Off: changes are tracked but wait for an explicit flush (a setup not yet created). */
  autosave?: boolean;
  delay?: number;
}

export function useDraft<F extends object, R>({ save, onSaved, autosave = true, delay = 1500 }: Options<F, R>) {
  const [form, setFormState] = useState<F | null>(null);
  const formRef = useRef<F | null>(null);
  const dirty = useRef(new Set<keyof F>());
  // Every field typed into since the last reset, saved or not.
  const touched = useRef(new Set<keyof F>());
  const running = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paused = useRef(false);
  const [status, setStatus] = useState<SaveState>({ state: 'clean' });

  // The latest callbacks, so a timer set several renders ago saves with them.
  const saveRef = useRef(save);
  const onSavedRef = useRef(onSaved);
  const autosaveRef = useRef(autosave);
  saveRef.current = save;
  onSavedRef.current = onSaved;
  autosaveRef.current = autosave;

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const runOnce = useCallback(async (keepalive: boolean): Promise<boolean> => {
    const keys = [...dirty.current];
    if (!keys.length || !formRef.current) return true;
    dirty.current.clear();
    const current = formRef.current;
    const patch = {} as Partial<F>;
    for (const k of keys) patch[k] = current[k];
    setStatus({ state: 'saving' });
    try {
      const result = await saveRef.current(patch, keepalive);
      onSavedRef.current?.(result);
      setStatus(dirty.current.size ? { state: 'dirty' } : { state: 'saved', at: new Date() });
      return true;
    } catch (e) {
      for (const k of keys) dirty.current.add(k);
      setStatus({ state: 'error', error: (e as Error).message });
      return false;
    }
  }, []);

  /** Saves whatever is unsaved now, after any save already in flight. */
  const flush = useCallback(async (keepalive = false): Promise<boolean> => {
    clearTimer();
    while (running.current) await running.current;
    if (!dirty.current.size) return true;
    const p = runOnce(keepalive);
    running.current = p;
    try {
      return await p;
    } finally {
      running.current = null;
    }
  }, [runOnce]);

  const schedule = useCallback(() => {
    clearTimer();
    if (!autosaveRef.current || paused.current) return;
    timer.current = setTimeout(() => { void flush(); }, delay);
  }, [delay, flush]);

  const set = useCallback(<K extends keyof F>(key: K, value: F[K]) => {
    if (!formRef.current) return;
    formRef.current = { ...formRef.current, [key]: value };
    setFormState(formRef.current);
    dirty.current.add(key);
    touched.current.add(key);
    setStatus((s) => (s.state === 'saving' || s.state === 'error' ? s : { state: 'dirty' }));
    schedule();
  }, [schedule]);

  /** Loads server values; anything unsaved is dropped. */
  const reset = useCallback((f: F) => {
    clearTimer();
    formRef.current = f;
    dirty.current.clear();
    touched.current.clear();
    setFormState(f);
    setStatus({ state: 'clean' });
  }, []);

  /**
   * Takes server values for the fields nobody has typed into since the last
   * reset, without marking them unsaved: a create that revived a retired
   * setup brings back rules the new form never loaded. Returns the keys it changed.
   */
  const adopt = useCallback((values: Partial<F>): (keyof F)[] => {
    const current = formRef.current;
    if (!current) return [];
    const changed = (Object.keys(values) as (keyof F)[])
      .filter((k) => !touched.current.has(k) && values[k] !== undefined && values[k] !== current[k]);
    if (!changed.length) return [];
    const next = { ...current };
    for (const k of changed) next[k] = values[k] as F[keyof F];
    formRef.current = next;
    setFormState(next);
    return changed;
  }, []);

  /** Forgets unsaved changes without sending them (a deleted entry). */
  const abandon = useCallback(() => {
    clearTimer();
    dirty.current.clear();
  }, []);

  /**
   * Holds the autosave while a delete is in flight; unsaved changes are kept,
   * so a delete that fails can resume() and lose nothing.
   */
  const pause = useCallback(() => {
    paused.current = true;
    clearTimer();
  }, []);

  const resume = useCallback(() => {
    paused.current = false;
    if (dirty.current.size) schedule();
  }, [schedule]);

  const hasUnsaved = useCallback(() => dirty.current.size > 0 || running.current != null, []);

  // Leaving the view sends what's left. Only a closing window needs keepalive
  // (which caps the body at 64 KB); on a tab switch the page lives on.
  useEffect(() => {
    const onHide = () => { if (dirty.current.size) void flush(true); };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      clearTimer();
      if (dirty.current.size) void flush(false);
    };
  }, [flush]);

  return { form, formRef, set, reset, adopt, flush, abandon, pause, resume, hasUnsaved, status };
}

export function SaveStatus({ status }: { status: SaveState }) {
  switch (status.state) {
    case 'clean': return null;
    case 'dirty': return <span className="text-sm font-mono text-amber-300">unsaved changes</span>;
    case 'saving': return <span className="text-sm font-mono text-gray-400">saving…</span>;
    case 'saved': return (
      <span className="text-sm font-mono text-emerald-300">
        saved {status.at.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit' })} ET
      </span>
    );
    case 'error': return <span className="text-sm font-mono text-red-300">save failed: {status.error} (Save retries)</span>;
  }
}
