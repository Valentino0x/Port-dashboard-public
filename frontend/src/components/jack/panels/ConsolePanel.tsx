/**
 * JACK console: type commands (help, brief SYM, scan FORMULA, events, …);
 * output scrolls above the prompt. The log is shared by every console panel in
 * the window and survives reloads; ↑/↓ walks command history. A bare ticker
 * (or `go SYM`) publishes to this panel's link group.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { jackPost, type ConsoleResult } from '../api';
import { refreshJack } from '../hooks';
import type { PanelProps } from './types';

interface Entry { kind: 'cmd' | 'out' | 'err'; text: string }

const LOG_KEY = 'dashboard.jack.console.v1';
const MAX = 400;

function loadLog(): { log: Entry[]; history: string[] } {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (raw) return JSON.parse(raw) as { log: Entry[]; history: string[] };
  } catch { /* ignore */ }
  return { log: [], history: [] };
}

let store = loadLog();
const listeners = new Set<() => void>();
function update(f: (s: typeof store) => typeof store): void {
  store = f(store);
  try { localStorage.setItem(LOG_KEY, JSON.stringify(store)); } catch { /* ignore */ }
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };

export default function ConsolePanel({ publish, toolbarEl }: PanelProps) {
  const { log, history } = useSyncExternalStore(subscribe, () => store, () => store);
  const [line, setLine] = useState('');
  /** The command in flight, if any. */
  const [busy, setBusy] = useState<string | null>(null);
  const [hIdx, setHIdx] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [log.length]);

  const run = async (cmd: string) => {
    const c = cmd.trim();
    if (!c) return;
    update((s) => ({
      log: [...s.log, { kind: 'cmd' as const, text: c }].slice(-MAX),
      history: [c, ...s.history.filter((h) => h !== c)].slice(0, 100),
    }));
    setLine('');
    setHIdx(null);
    if (c.toLowerCase() === 'clear') { update((s) => ({ ...s, log: [] })); return; }
    setBusy(c);
    try {
      const r = await jackPost<ConsoleResult>('/console', { line: c });
      update((s) => ({ ...s, log: [...s.log, ...r.lines.map((t) => ({ kind: 'out' as const, text: t }))].slice(-MAX) }));
      if (r.publish) publish(r.publish);
      if (r.refresh) refreshJack();
    } catch (e) {
      update((s) => ({ ...s, log: [...s.log, { kind: 'err' as const, text: (e as Error).message }].slice(-MAX) }));
    } finally {
      setBusy(null);
      inputRef.current?.focus();
    }
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { void run(line); return; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (history.length === 0) return;
      const next = e.key === 'ArrowUp' ? Math.min(history.length - 1, (hIdx ?? -1) + 1) : (hIdx ?? 0) - 1;
      if (next < 0) { setHIdx(null); setLine(''); return; }
      setHIdx(next);
      setLine(history[next]);
    }
  };

  const controls = (
    <button className="h-[22px] px-2 text-[11px] rounded-sm border border-zinc-800 text-zinc-400 hover:text-zinc-100" onClick={() => update((s) => ({ ...s, log: [] }))}>clear</button>
  );

  return (
    <div className="h-full flex flex-col min-h-0 font-mono text-[11.5px] leading-[16px]" onMouseUp={() => { if (!window.getSelection()?.toString()) inputRef.current?.focus(); }}>
      {toolbarEl && createPortal(controls, toolbarEl)}
      <div className="flex-1 min-h-0 overflow-auto px-2 py-1">
        {log.length === 0 && (
          <div className="h-full flex items-center justify-center text-zinc-600 font-sans text-[12.5px]">Output from jack commands appears here — type help</div>
        )}
        {log.map((e, i) => (
          <div key={i} className={`whitespace-pre-wrap break-words ${e.kind === 'cmd' ? 'text-amber-300 mt-1' : e.kind === 'err' ? 'text-red-300' : 'text-zinc-300'}`}>
            {e.kind === 'cmd' ? `jack> ${e.text}` : e.text}
          </div>
        ))}
        {busy !== null && <div className="text-zinc-500">{/^ask\s/i.test(busy) ? '… looking it up (up to a minute)' : '…'}</div>}
        <div ref={endRef} />
      </div>
      <div className="shrink-0 flex items-center gap-1 px-2 h-[26px] border-t border-zinc-800">
        <span className="text-amber-400">jack&gt;</span>
        <input
          ref={inputRef}
          value={line}
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
          disabled={busy !== null}
          className="flex-1 min-w-0 bg-transparent text-zinc-100 focus:outline-none"
          placeholder="help · ask what moved NVDA today? · scan rsi14 > 70 and mcap > 10b"
        />
      </div>
    </div>
  );
}
