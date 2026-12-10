/**
 * Field drafts for the checklist (the Playbook's useDraft rule, per field;
 * the logic is draftCore.ts): what is typed is the truth on screen. A server
 * answer or a reload never overwrites a field with unsaved or in-flight
 * typing. Text saves on blur and after a short idle.
 *
 * Every field registers with the view's DraftProvider, so Lock can flush
 * them all and wait for every save (and every one-click save in flight)
 * before it locks: the lock never races a save into a 409. The provider also
 * sends whatever is unsaved when the page goes away (a reload, the window
 * closed at the end of the day), as keepalive requests that outlive it.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { FIELD_READONLY } from '../../playbook/ui';
import { FieldDraft, createDraftRegistry, lifecycleAction, type DraftRegistry, type FieldState } from './draftCore';

export type { FieldState };

const RegistryContext = createContext<DraftRegistry | null>(null);

export function DraftProvider({ children }: { children: ReactNode }) {
  const value = useMemo(() => createDraftRegistry(), []);
  useEffect(() => {
    const onEvent = (e: Event) => {
      const a = lifecycleAction(e.type, document.visibilityState);
      if (a === 'now') value.sendAllNow();
      else if (a === 'flush') void value.flushAll();
    };
    window.addEventListener('pagehide', onEvent);
    window.addEventListener('beforeunload', onEvent);
    document.addEventListener('visibilitychange', onEvent);
    return () => {
      window.removeEventListener('pagehide', onEvent);
      window.removeEventListener('beforeunload', onEvent);
      document.removeEventListener('visibilitychange', onEvent);
    };
  }, [value]);
  return <RegistryContext.Provider value={value}>{children}</RegistryContext.Provider>;
}

const NO_REGISTRY: DraftRegistry = {
  register: () => () => undefined,
  track: (p) => p,
  flushAll: async () => true,
  sendAllNow: () => undefined,
};

export function useDraftRegistry(): DraftRegistry {
  return useContext(RegistryContext) ?? NO_REGISTRY;
}

interface FieldOptions {
  /** The server's value as text ('' for null). */
  value: string;
  /** The server row's updated_at (the trader's last edit of it). */
  stamp: string | null;
  /** Sends the text; resolves to the row's new updated_at. Throw to refuse (the message shows). */
  save: (text: string) => Promise<string | null | undefined>;
  /** Idle autosave after this many ms; null = only on blur, Enter or flush. */
  delay?: number | null;
}

export function useFieldDraft({ value, stamp, save, delay = 800 }: FieldOptions) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The latest props, read by the draft when it needs them (a save, an adopt).
  const props = useRef({ value, stamp, save, delay });
  props.current = { value, stamp, save, delay };
  const [draft] = useState(() => new FieldDraft({
    server: () => ({ value: props.current.value, stamp: props.current.stamp }),
    save: (t) => props.current.save(t),
    delay: () => props.current.delay,
    changed: rerender,
  }));

  useEffect(() => { draft.adopt(); }, [value, stamp, draft]);

  const registry = useDraftRegistry();
  useEffect(() => registry.register(draft), [registry, draft]);

  // Leaving the view sends what's left.
  useEffect(() => () => draft.dispose(), [draft]);

  const setText = useCallback((v: string) => draft.setText(v), [draft]);
  const flush = useCallback(() => draft.flush(), [draft]);
  const onFocus = useCallback(() => draft.focus(), [draft]);
  const onBlur = useCallback(() => draft.blur(), [draft]);

  return { text: draft.text, setText, flush, state: draft.state, error: draft.error, onFocus, onBlur };
}

/** A field's save state, small, under or beside it. */
export function FieldStatus({ state, error }: { state: FieldState; error: string | null }) {
  if (error) return <span className="text-xs font-mono text-red-300">not saved: {error}</span>;
  if (state === 'saving') return <span className="text-xs font-mono text-gray-500">saving…</span>;
  if (state === 'dirty') return <span className="text-xs font-mono text-amber-300/80">unsaved</span>;
  return null;
}

// Locked or past: the answer stays bright in a faint box (FIELD_READONLY); greyed out, it read like the placeholders beside it.
const TEXTAREA = `w-full bg-gray-900 border border-gray-800 rounded px-3 py-2 text-base text-gray-50 focus:outline-none focus:border-blue-600 ${FIELD_READONLY}`;
const INPUT = `bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-base text-gray-50 focus:outline-none focus:border-blue-600 ${FIELD_READONLY}`;
/** An empty field that can't be filled in shows a dash, never a hint at what to type (a '150, 155' read as a typed target). */
const shownPlaceholder = (p: { disabled?: boolean; placeholder?: string }) => (p.disabled ? '—' : p.placeholder);

interface FieldProps {
  value: string | null;
  stamp: string | null;
  save: (text: string) => Promise<string | null | undefined>;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
  /** Idle autosave delay; null = on blur / Enter only. */
  delay?: number | null;
  autoFocus?: boolean;
  title?: string;
  maxLength?: number;
}

/** A markdown or plain note: saves on blur and after 800 ms idle. */
export function DraftTextarea({ rows = 2, ...p }: FieldProps & { rows?: number }) {
  const d = useFieldDraft({ value: p.value ?? '', stamp: p.stamp, save: p.save, delay: p.delay === undefined ? 800 : p.delay });
  return (
    <div className="space-y-0.5">
      <textarea
        value={d.text}
        onChange={(e) => d.setText(e.target.value)}
        onFocus={d.onFocus}
        onBlur={d.onBlur}
        rows={rows}
        disabled={p.disabled}
        placeholder={shownPlaceholder(p)}
        autoFocus={p.autoFocus}
        title={p.title}
        maxLength={p.maxLength}
        className={`${TEXTAREA} ${d.error ? 'border-red-700' : ''} ${p.className ?? ''}`}
      />
      <FieldStatus state={d.state} error={d.error} />
    </div>
  );
}

/** One line (a catalyst, a price, a list of targets): saves on blur, on Enter, and after the idle delay. */
export function DraftInput(p: FieldProps & { inputMode?: 'text' | 'decimal'; wrapClassName?: string }) {
  const d = useFieldDraft({ value: p.value ?? '', stamp: p.stamp, save: p.save, delay: p.delay === undefined ? 800 : p.delay });
  return (
    <span className={`inline-flex flex-col gap-0.5 ${p.wrapClassName ?? ''}`}>
      <input
        value={d.text}
        onChange={(e) => d.setText(e.target.value)}
        onFocus={d.onFocus}
        onBlur={d.onBlur}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void d.flush(); } }}
        inputMode={p.inputMode ?? 'text'}
        disabled={p.disabled}
        placeholder={shownPlaceholder(p)}
        autoFocus={p.autoFocus}
        title={p.title}
        maxLength={p.maxLength}
        className={`${INPUT} ${d.error ? 'border-red-700' : ''} ${p.className ?? ''}`}
      />
      <FieldStatus state={d.state} error={d.error} />
    </span>
  );
}
