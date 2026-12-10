/**
 * JACK's top bar: the window's link group, pop-out, hold and layout lock;
 * the active symbol as a command box (start typing anywhere to jump here);
 * its quote, sector and screen/list tags; and universe/pipeline actions.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { GROUP_COLORS, GROUP_IDS, useGroups, useWindowGroup, type WindowGroup } from '../../lib/groups';
import { toTradingViewSymbol } from '../ChartPanel';
import { jackApi, jackPost, type JackStatus, type SavedLayout, type SymbolHeader } from './api';
import { commandHints, parseInput, type JackCommand } from './commands';
import { refreshJack, usePoll } from './hooks';
import { chgColor, fmtPct, fmtPrice } from './format';
import { useJackHold } from './link';
import { PRESET_LABELS, type LayoutNode, type LayoutPreset } from './layout';

const BTN = 'h-[22px] px-2 text-[11px] rounded-sm border border-zinc-800 text-zinc-300 hover:text-zinc-100 hover:border-zinc-600 disabled:opacity-40';

interface Props {
  symbol: string | null;
  publish: (s: string) => void;
  locked: boolean;
  setLocked: (v: boolean) => void;
  onPopOut: () => void;
  onResetLayout: () => void;
  onPreset: (p: LayoutPreset) => void;
  status: JackStatus | null;
  onCommand: (command: JackCommand, symbol: string | null) => void;
  /** Null in a single-panel window, which has no layout worth saving. */
  savedLayouts: { current: LayoutNode; load: (tree: unknown) => boolean } | null;
}

export default function TopBar({ symbol, publish, locked, setLocked, onPopOut, onResetLayout, onPreset, status, onCommand, savedLayouts }: Props) {
  const [windowGroup, setWindowGroup] = useWindowGroup();
  const groups = useGroups();
  const hold = useJackHold();
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [gearOpen, setGearOpen] = useState(false);
  const [addText, setAddText] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [layoutName, setLayoutName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  /**
   * True from a letter typed outside any input until the box takes focus: the
   * draft is already the new symbol, so the focus mustn't put the old one back
   * (it did until 11-19: AMD typed over EE read EEMD).
   */
  const typedStart = useRef(false);
  const layouts = usePoll<SavedLayout[]>(gearOpen && savedLayouts ? 'layouts' : null, () => jackApi<SavedLayout[]>('/layouts'), 0);

  const head = usePoll<SymbolHeader>(symbol ? `symbol:${symbol}` : null, () => jackApi<SymbolHeader>(`/symbol/${encodeURIComponent(symbol!)}`), 15_000);
  const h = head.data && head.data.symbol === symbol ? head.data : null;

  // Bloomberg-style: typing a letter anywhere (outside an input) starts a new symbol, and "/" a command.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || !/[a-z/]/i.test(e.key)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      // Keys that land before the box has focus append; the first one replaces the old symbol.
      const ch = e.key.toUpperCase();
      const first = !typedStart.current;
      typedStart.current = true;
      setDraft((d) => (first ? ch : d + ch));
      setEditing(true);
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const runInput = (text: string) => {
    const parsed = parseInput(text);
    if (parsed.kind === 'symbol') publish(parsed.symbol);
    else if (parsed.kind === 'command') onCommand(parsed.command, parsed.symbol);
    else if (parsed.kind === 'unknown') setNote(`no code "${parsed.code}": type a ticker and a space to see them`);
    setEditing(false);
    inputRef.current?.blur();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    runInput(draft);
  };

  const hints = editing ? commandHints(draft) : [];

  const saveCurrentLayout = async (e: FormEvent) => {
    e.preventDefault();
    if (!savedLayouts) return;
    const name = layoutName.trim();
    if (!name) return;
    try {
      await jackApi(`/layouts/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layout: savedLayouts.current }),
      });
      setLayoutName('');
      setNote(`layout saved: ${name}`);
      layouts.refresh();
    } catch (err) {
      setNote((err as Error).message);
    }
  };

  const removeLayout = async (name: string) => {
    if (!window.confirm(`Delete the saved layout "${name}"?`)) return;
    try {
      await jackApi(`/layouts/${encodeURIComponent(name)}`, { method: 'DELETE' });
      layouts.refresh();
    } catch (err) {
      setNote((err as Error).message);
    }
  };

  const loadLayout = (l: SavedLayout) => {
    setGearOpen(false);
    if (!savedLayouts?.load(l.layout)) setNote(`"${l.name}" has a panel this build doesn't know: reload the window`);
  };

  const addTickers = async (e: FormEvent) => {
    e.preventDefault();
    const text = addText.trim();
    if (!text) return;
    setNote('adding…');
    try {
      const r = await jackPost<{ added: string[]; existing: string[]; failed: string[] }>('/tickers', { text });
      setNote(`${r.added.length} added${r.existing.length ? `, ${r.existing.length} already tracked` : ''}${r.failed.length ? `, bars failed: ${r.failed.join(' ')}` : ''}`);
      setAddText('');
      if (r.added.length === 1) publish(r.added[0]);
      refreshJack();
    } catch (err) {
      setNote((err as Error).message);
    }
  };

  const run = async () => {
    setNote('pipeline started');
    try {
      await jackPost('/run', {});
    } catch (err) {
      setNote((err as Error).message);
    }
  };

  const groupCls = windowGroup ? GROUP_COLORS[windowGroup] : 'text-zinc-400 border-zinc-700';
  const tags = h ? [...h.screens, ...h.lists] : [];
  const running = status?.pipeline.running ?? false;

  return (
    <div className="h-[34px] shrink-0 flex items-center gap-1.5 px-1.5 border-b border-zinc-800 bg-zinc-950 text-[12px] font-mono">
      <select
        value={windowGroup ?? 'none'}
        onChange={(e) => setWindowGroup(e.target.value === 'none' ? null : (e.target.value as WindowGroup))}
        className={`h-[22px] bg-black border rounded-sm text-[11px] px-1 focus:outline-none ${groupCls}`}
        title="This window's link group"
      >
        {GROUP_IDS.map((g) => <option key={g} value={g}>Group {g}</option>)}
        <option value="none">No group</option>
      </select>
      <button onClick={onPopOut} className={BTN} title="Open another JACK window">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3.5 h-3.5">
          <rect x="8" y="8" width="13" height="13" rx="1.5" />
          <path d="M16 8V4.5A1.5 1.5 0 0014.5 3h-10A1.5 1.5 0 003 4.5v10A1.5 1.5 0 004.5 16H8" />
        </svg>
      </button>
      <button
        onClick={() => setLocked(!locked)}
        className={`${BTN} ${locked ? 'text-amber-300 border-amber-500/50' : ''}`}
        title={locked ? 'Layout locked — click to allow resizing / changing panels' : 'Lock the layout'}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-3.5 h-3.5">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d={locked ? 'M8 11V7a4 4 0 018 0v4' : 'M8 11V7a4 4 0 017.5-2'} />
        </svg>
      </button>
      <div className="relative">
        <button onClick={() => setGroupsOpen((v) => !v)} className={BTN} title="Every link group's symbol">groups…</button>
        {groupsOpen && (
          <div className="absolute z-40 top-[24px] left-0 w-[190px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1" onMouseLeave={() => setGroupsOpen(false)}>
            {GROUP_IDS.map((g) => (
              <button
                key={g}
                onClick={() => { setWindowGroup(g); setGroupsOpen(false); }}
                className={`flex w-full items-center gap-2 px-2 py-1 hover:bg-zinc-800 text-left ${windowGroup === g ? 'bg-zinc-800/70' : ''}`}
              >
                <span className={`font-bold ${GROUP_COLORS[g].split(' ')[0]}`}>{g}</span>
                <span className="text-zinc-200">{groups[g].symbol ?? '—'}</span>
                <span className="ml-auto text-[10px] text-zinc-500">{groups[g].source ?? ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="relative">
        <button onClick={() => setGearOpen((v) => !v)} className={BTN} title="Workspace settings">⚙</button>
        {gearOpen && (
          <div className="absolute z-40 top-[24px] left-0 w-[380px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11.5px]" onMouseLeave={() => setGearOpen(false)}>
            {(Object.keys(PRESET_LABELS) as LayoutPreset[]).map((p) => (
              <button key={p} className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800" onClick={() => { setGearOpen(false); onPreset(p); }}>layout: {PRESET_LABELS[p]}</button>
            ))}
            {savedLayouts && (
              <div className="border-t border-zinc-800 mt-1 pt-1">
                {(layouts.data ?? []).map((l) => (
                  <div key={l.name} className="flex items-center hover:bg-zinc-800">
                    <button className="flex-1 min-w-0 truncate text-left px-2 py-1 text-zinc-300" onClick={() => loadLayout(l)}>my layout: {l.name}</button>
                    <button className="px-2 py-1 text-zinc-500 hover:text-red-300" title={`Delete "${l.name}"`} onClick={() => void removeLayout(l.name)}>×</button>
                  </div>
                ))}
                <form onSubmit={(e) => void saveCurrentLayout(e)} className="flex items-center gap-1 px-2 py-1">
                  <input
                    value={layoutName}
                    onChange={(e) => setLayoutName(e.target.value)}
                    maxLength={40}
                    placeholder="save this layout as…"
                    spellCheck={false}
                    className="flex-1 min-w-0 h-[22px] bg-black border border-zinc-800 text-zinc-200 placeholder:text-zinc-600 text-[11px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500"
                    title="Saved layouts live in the database, so they move with you between computers. The same name overwrites."
                  />
                  <button type="submit" disabled={!layoutName.trim()} className={BTN}>save</button>
                </form>
              </div>
            )}
            <button className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800 border-t border-zinc-800" onClick={() => { setGearOpen(false); onResetLayout(); }}>reset this window's layout</button>
            <button className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800" onClick={() => { setGearOpen(false); refreshJack(); }}>refresh all panels</button>
          </div>
        )}
      </div>

      <form onSubmit={submit} className="ml-1 relative">
        <input
          ref={inputRef}
          value={editing ? draft : (symbol ?? '')}
          onFocus={(e) => {
            if (typedStart.current) {
              // Started by typing: keep the typed letters, caret after them.
              typedStart.current = false;
              const n = e.target.value.length;
              e.target.setSelectionRange(n, n);
              return;
            }
            // Clicked or tabbed in: the old symbol, selected, so typing replaces it.
            setEditing(true);
            setDraft(symbol ?? '');
            e.target.select();
          }}
          onBlur={() => { typedStart.current = false; setEditing(false); }}
          onChange={(e) => setDraft(e.target.value.toUpperCase())}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setEditing(false); inputRef.current?.blur(); }
            if (e.key === 'Tab' && hints.length > 0) { e.preventDefault(); setDraft(hints[0].input); }
          }}
          spellCheck={false}
          placeholder="TICKER"
          className={`${editing ? 'w-[150px]' : 'w-[86px]'} h-[24px] bg-black border text-[14px] font-bold px-1.5 rounded-sm focus:outline-none ${editing ? 'border-amber-400/80 text-amber-200' : 'border-zinc-800 text-zinc-50'}`}
          title="Type a ticker and press Enter (or just start typing anywhere). A code after a space opens a panel: NVDA OMON. /GP uses the current symbol."
        />
        {hints.length > 0 && (
          <div className="absolute z-50 top-[26px] left-0 w-[280px] max-h-[420px] overflow-auto bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11.5px]">
            {hints.map((h) => (
              <button
                key={h.command.code}
                type="button"
                onMouseDown={(e) => { e.preventDefault(); runInput(h.input); }}
                className="flex w-full items-baseline gap-2 px-2 py-[3px] text-left hover:bg-zinc-800"
              >
                <span className="w-[44px] shrink-0 font-bold text-amber-200">{h.command.code}</span>
                <span className="font-sans text-zinc-400 truncate">{h.command.label}</span>
              </button>
            ))}
          </div>
        )}
      </form>
      {h && (
        <>
          <span className="font-sans text-zinc-400 truncate max-w-[260px]" title={h.name ?? ''}>{h.name}</span>
          <span className="text-zinc-50 tabular-nums">{fmtPrice(h.last)}</span>
          <span className={`tabular-nums ${chgColor(h.changePct)}`}>{fmtPct(h.changePct, 2)}</span>
          {h.row?.erDate && h.row.daysToEr !== null && h.row.daysToEr <= 14 && (
            <span
              className={`px-1 rounded-sm text-[11px] ${h.row.daysToEr <= 3 ? 'bg-amber-500/20 text-amber-300' : 'bg-violet-500/15 text-violet-300'}`}
              title={`Earnings ${h.row.erDate} ${h.row.erTime === 'amc' ? 'after the close' : h.row.erTime === 'bmo' ? 'before the open' : '(time not supplied)'}`}
            >ER {h.row.daysToEr === 0 ? 'today' : `${h.row.daysToEr}d`}{h.row.erTime === 'amc' ? ' AMC' : h.row.erTime === 'bmo' ? ' BMO' : ''}</span>
          )}
          <span className="font-sans text-zinc-500 truncate max-w-[220px]">{[h.sector, h.industry].filter(Boolean).join(' · ')}</span>
        </>
      )}
      {windowGroup && (
        <button
          onClick={() => hold.setHeld(!hold.held)}
          className={`${BTN} ${hold.held ? 'bg-red-900/40 border-red-500/60 text-red-300' : ''}`}
          title={hold.held ? 'Held: this window ignores group changes from elsewhere. Click to release.' : 'Hold this window on its current symbol'}
        >hold</button>
      )}
      {symbol && (
        <a
          href={`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(toTradingViewSymbol(symbol))}`}
          target="_blank"
          rel="noreferrer"
          className={BTN + ' leading-[20px]'}
          title="Open in TradingView"
        >TV ↗</a>
      )}
      {tags.length > 0 && (
        <span className="text-[11px] truncate min-w-0">
          {tags.map((t, i) => (
            <span key={t} className={h?.screens.includes(t) ? 'text-emerald-300/90' : 'text-sky-300/90'}>{i > 0 ? ' · ' : ''}{t}</span>
          ))}
        </span>
      )}

      <div className="ml-auto flex items-center gap-1.5 shrink-0">
        {note && <span className="text-[11px] text-amber-300/90 max-w-[260px] truncate" title={note}>{note}</span>}
        <form onSubmit={(e) => void addTickers(e)}>
          <input
            value={addText}
            onChange={(e) => setAddText(e.target.value)}
            placeholder="add ticker"
            spellCheck={false}
            className="w-[120px] h-[22px] bg-black border border-zinc-800 text-zinc-200 placeholder:text-zinc-600 text-[11px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500"
            title="Add tickers to the tracked universe (shared with the Idea Engine). Comma/space separated."
          />
        </form>
        <button onClick={() => void run()} disabled={running} className={BTN} title="Refresh bars, screens and events now">
          {running ? `running ${status?.pipeline.phase ?? ''}…` : 'run pipeline'}
        </button>
      </div>
    </div>
  );
}
