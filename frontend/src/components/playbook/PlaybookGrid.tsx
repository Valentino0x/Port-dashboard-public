/**
 * Every Playbook entry as a card, filterable; tick several to group them into
 * a new setup (or add them to an existing one).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { EntryFilters, EntryTimeframe, Grade, PlaybookEntrySummary, PlaybookSetup } from './types';
import { createSetup, listEntries, listSetups, listTrades, updateEntry } from './api';
import { pruneSelection, setupFilterOptions } from './lists';
import type { TradeSummary } from './tradeTypes';
import { EXERCISED_SUFFIX, EXERCISED_TITLE, entryNetOf, isExercised, type EntryNet } from './tradeText';
import { NetValue, TradeBadge } from './tradeUi';
import { REGIME_LABEL } from './sipText';
import { REGIMES } from '../brief/checklist/types';
import { BTN_N, BTN_P, CARD, CARD_BASE, DirectionBadge, ErrorLine, FIELD_SM, GradeBadge, SMALL_LABEL, TagChips, fmtPnl, fmtR } from './ui';
import { pnlColor } from '../../utils/colors';

// Kept for the session, so coming back from an entry finds the same filters.
let savedFilters: EntryFilters = {};

const hasFilter = (f: EntryFilters) => Object.values(f).some((v) => v !== undefined && v !== '');

/** Every linked trade by key, across as many pages as there are. */
async function linkedTrades(): Promise<Map<string, TradeSummary>> {
  const out = new Map<string, TradeSummary>();
  for (let offset = 0; ; offset += 2000) {
    const page = await listTrades({ linked: true, limit: 2000, offset });
    for (const t of page.trades) out.set(t.key, t);
    if (!page.trades.length || offset + page.trades.length >= page.total) return out;
  }
}

interface Props {
  onOpen: (uid: string) => void;
  onNew: () => void;
  creating: boolean;
  onSetupCreated: (id: number) => void;
  onOpenInbox: () => void;
}

export default function PlaybookGrid({ onOpen, onNew, creating, onSetupCreated, onOpenInbox }: Props) {
  const [filters, setFilters] = useState<EntryFilters>(savedFilters);
  const [entries, setEntries] = useState<PlaybookEntrySummary[] | null>(null);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [setupName, setSetupName] = useState('');
  const [addTo, setAddTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  // The linked trades (null until known). An exercised one's net leaves the
  // exercised contracts out, so it never shows bare, and no linked net shows
  // before they're in (entryNetOf); an open one's shows on its mark (NetValue).
  const [linked, setLinked] = useState<ReadonlyMap<string, TradeSummary> | null>(null);
  const [exercisedFailed, setExercisedFailed] = useState<string | null>(null);
  const exercised = useMemo(
    () => (linked ? new Set([...linked.values()].filter(isExercised).map((t) => t.key)) : null),
    [linked],
  );
  const reqId = useRef(0);
  const loaded = useRef(false);

  useEffect(() => { listSetups(true).then(setSetups).catch(() => undefined); }, [reload]);

  // Typing in the ticker / text boxes refetches after a short pause.
  useEffect(() => {
    savedFilters = filters;
    const id = ++reqId.current;
    const t = setTimeout(() => {
      listEntries(filters)
        .then((list) => {
          if (id !== reqId.current) return;
          loaded.current = true;
          setEntries(list);
          setError(null);
          // Ticks survive a filter change (a setup can gather NVDA and AMD entries).
          setSelected((sel) => pruneSelection(sel, list, hasFilter(filters)));
        })
        .catch((e) => { if (id === reqId.current) setError((e as Error).message); });
    }, loaded.current ? 250 : 0);
    return () => clearTimeout(t);
  }, [filters, reload]);

  const anyLinked = (entries ?? []).some((e) => e.trade_key != null && e.net_pnl != null);
  useEffect(() => {
    if (!anyLinked) return;
    let cancelled = false;
    // A reload keeps the set already in until the new one answers.
    linkedTrades()
      .then((m) => { if (!cancelled) { setLinked(m); setExercisedFailed(null); } })
      .catch((e) => { if (!cancelled) setExercisedFailed((e as Error).message); });
    return () => { cancelled = true; };
  }, [anyLinked, reload]);

  const setF = <K extends keyof EntryFilters>(k: K, v: EntryFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));

  const toggle = (uid: string) => setSelected((sel) => {
    const next = new Set(sel);
    if (next.has(uid)) next.delete(uid); else next.add(uid);
    return next;
  });

  const activeSetups = useMemo(() => setups.filter((s) => s.active === 1), [setups]);
  const filterSetups = useMemo(() => setupFilterOptions(setups, filters.setup), [setups, filters.setup]);
  const shownUids = useMemo(() => new Set((entries ?? []).map((e) => e.uid)), [entries]);
  const hiddenSelected = [...selected].filter((uid) => !shownUids.has(uid)).length;

  const newSetupFromSelection = async () => {
    const name = setupName.trim();
    if (!name || !selected.size) return;
    setBusy(true);
    try {
      const s = await createSetup({ name, entry_uids: [...selected] });
      setSelected(new Set());
      setSetupName('');
      onSetupCreated(s.id);
    } catch (e) {
      setError(`Setup not created: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const addSelectionTo = async () => {
    if (!addTo || !selected.size) return;
    setBusy(true);
    const added = new Set<string>();
    try {
      for (const uid of selected) {
        await updateEntry(uid, { setup_id: Number(addTo) });
        added.add(uid);
      }
      setSelected(new Set());
      setAddTo('');
    } catch (e) {
      // What's still ticked is what wasn't added (some may be hidden by the filters).
      setSelected((sel) => new Set([...sel].filter((uid) => !added.has(uid))));
      setError(`Not all entries were added${added.size ? ` (${added.size} were)` : ''}: ${(e as Error).message}`);
    } finally {
      setReload((n) => n + 1);
      setBusy(false);
    }
  };

  const filtered = hasFilter(filters);
  const firstDay = entries !== null && entries.length === 0 && !filtered;

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Setup</span>
          <select value={filters.setup ?? ''} onChange={(e) => setF('setup', e.target.value || undefined)} className={FIELD_SM}>
            <option value="">All setups</option>
            <option value="none">No setup</option>
            {filterSetups.map((s) => <option key={s.id} value={String(s.id)}>{s.name}{s.active ? '' : ' (retired)'}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Timeframe</span>
          <select value={filters.timeframe ?? ''} onChange={(e) => setF('timeframe', (e.target.value || undefined) as EntryTimeframe | undefined)} className={FIELD_SM}>
            <option value="">Any</option>
            <option value="intraday">Intraday</option>
            <option value="swing">Swing</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Grade</span>
          <select value={filters.grade ?? ''} onChange={(e) => setF('grade', (e.target.value || undefined) as Grade | undefined)} className={FIELD_SM}>
            <option value="">Any</option>
            <option value="A">A</option>
            <option value="B">B</option>
            <option value="C">C</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Regime</span>
          <select
            value={filters.regime ?? ''}
            onChange={(e) => setF('regime', e.target.value || undefined)}
            className={FIELD_SM}
            title="The regime on the entry's session date, from that morning's checklist"
          >
            <option value="">All</option>
            {REGIMES.map((r) => <option key={r} value={r}>{REGIME_LABEL[r]}</option>)}
            <option value="none">No regime</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Ticker</span>
          <input
            value={filters.ticker ?? ''}
            onChange={(e) => setF('ticker', e.target.value.toUpperCase() || undefined)}
            placeholder="NVDA"
            className={`${FIELD_SM} w-28 font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>From</span>
          <input type="date" value={filters.from ?? ''} onChange={(e) => setF('from', e.target.value || undefined)} className={FIELD_SM} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>To</span>
          <input type="date" value={filters.to ?? ''} onChange={(e) => setF('to', e.target.value || undefined)} className={FIELD_SM} />
        </label>
        <label className="flex flex-col gap-1 flex-1 min-w-[12rem]">
          <span className={SMALL_LABEL}>Search</span>
          <input
            value={filters.q ?? ''}
            onChange={(e) => setF('q', e.target.value || undefined)}
            placeholder="title or write-up text"
            className={`${FIELD_SM} w-full`}
          />
        </label>
        {filtered && <button type="button" onClick={() => setFilters({})} className={BTN_N}>Clear filters</button>}
        <button type="button" onClick={onNew} disabled={creating} className={`${BTN_P} py-2`}>
          {creating ? 'Creating…' : '+ New entry'}
        </button>
      </div>

      <ErrorLine error={error} onDismiss={() => setError(null)} />

      {/* Selection → setup */}
      {selected.size > 0 && (
        <div className={`${CARD_BASE} border-blue-700/60 px-4 py-3 flex flex-wrap items-center gap-3`}>
          <span className="text-base font-mono text-gray-100">
            {selected.size} selected
            {hiddenSelected > 0 && <span className="text-gray-400"> ({hiddenSelected} hidden by the filters)</span>}
          </span>
          <input
            value={setupName}
            onChange={(e) => setSetupName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void newSetupFromSelection(); }}
            placeholder="new setup name"
            className={`${FIELD_SM} w-56`}
          />
          <button type="button" onClick={() => void newSetupFromSelection()} disabled={busy || !setupName.trim()} className={BTN_P}>
            New setup from selection
          </button>
          {activeSetups.length > 0 && (
            <>
              <span className="text-sm text-gray-500">or add to</span>
              <select value={addTo} onChange={(e) => setAddTo(e.target.value)} className={FIELD_SM}>
                <option value="">a setup…</option>
                {activeSetups.map((s) => <option key={s.id} value={String(s.id)}>{s.name}</option>)}
              </select>
              <button type="button" onClick={() => void addSelectionTo()} disabled={busy || !addTo} className={BTN_N}>Add</button>
            </>
          )}
          <button type="button" onClick={() => setSelected(new Set())} className={`${BTN_N} ml-auto`}>Clear selection</button>
        </div>
      )}

      {entries === null && !error && <div className="text-gray-500 text-sm font-mono">Loading…</div>}

      {firstDay && (
        <div className={`${CARD} px-6 py-12 text-center space-y-3`}>
          <p className="text-lg text-gray-100">Your Playbook grows from your best trades. Review today's trades to add your first entry.</p>
          <div className="flex items-center justify-center gap-3 mt-2">
            <button type="button" onClick={onOpenInbox} className={BTN_P}>Open the Review Inbox</button>
            <button type="button" onClick={onNew} disabled={creating} className={BTN_N}>
              {creating ? 'Creating…' : '+ New entry'}
            </button>
          </div>
        </div>
      )}

      {entries !== null && entries.length === 0 && filtered && (
        <div className="text-gray-400 text-base font-mono py-6">No entries match these filters.</div>
      )}

      {entries && entries.length > 0 && (
        <>
          <div className="text-sm font-mono text-gray-500">{entries.length} entr{entries.length === 1 ? 'y' : 'ies'}</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4">
            {entries.map((e) => (
              <EntryCard
                key={e.uid}
                entry={e}
                selected={selected.has(e.uid)}
                selecting={selected.size > 0}
                onToggle={() => toggle(e.uid)}
                onOpen={() => onOpen(e.uid)}
                net={entryNetOf(e, exercised, exercisedFailed != null)}
                trade={e.trade_key ? linked?.get(e.trade_key) : undefined}
                netError={exercisedFailed}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function EntryCard({ entry: e, selected, selecting, onToggle, onOpen, net, trade, netError }: {
  entry: PlaybookEntrySummary;
  selected: boolean;
  selecting: boolean;
  onToggle: () => void;
  onOpen: () => void;
  net: EntryNet;
  /** Its linked trade, once the linked trades are in: an open one's net is on its mark. */
  trade?: TradeSummary;
  /** Why the linked trades' flags didn't load (net 'unchecked'). */
  netError: string | null;
}) {
  return (
    <div className={`group relative ${CARD} overflow-hidden hover:border-gray-600 ${selected ? 'ring-2 ring-blue-500' : ''}`}>
      <button type="button" onClick={selecting ? onToggle : onOpen} className="block w-full text-left">
        <div className="relative aspect-[16/9] bg-gray-950 border-b border-gray-800 flex items-center justify-center overflow-hidden">
          {e.cover_image_url ? (
            <img src={e.cover_image_url} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
          ) : (
            <span className="text-xs font-mono text-gray-600">no screenshot</span>
          )}
          {e.image_count > 1 && (
            <span className="absolute bottom-1.5 right-1.5 text-xs font-mono bg-black/70 text-gray-200 rounded px-1.5 py-0.5">
              {e.image_count} images
            </span>
          )}
        </div>
        <div className="p-3 space-y-1.5">
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0 text-base text-gray-50 font-semibold line-clamp-2 break-words">{e.title}</div>
            <GradeBadge grade={e.grade} />
          </div>
          <div className="flex items-center gap-2 text-sm font-mono text-gray-300 flex-wrap">
            {e.symbol && <span className="text-gray-100">{e.symbol}</span>}
            <DirectionBadge direction={e.direction} />
            {e.trade_key && <TradeBadge />}
            {e.timeframe && <span className="text-gray-500">{e.timeframe}</span>}
            {e.regime && (
              <span className="text-xs px-1.5 py-0.5 rounded border border-gray-700 text-gray-400" title="The session's regime, from the morning checklist">
                {REGIME_LABEL[e.regime]}
              </span>
            )}
            <span className="ml-auto text-gray-500">{e.session_date ?? ''}</span>
          </div>
          {(e.net_pnl != null || e.r != null) && (
            <div className="flex items-center gap-3 text-sm font-mono">
              {trade?.status === 'open' ? (
                <NetValue t={trade} />
              ) : (
                <>
                  {(net === 'plain' || net === 'exercised') && e.net_pnl != null && <span className={pnlColor(e.net_pnl)}>{fmtPnl(e.net_pnl)}</span>}
                  {net === 'exercised' && <span title={EXERCISED_TITLE} className="text-xs text-amber-300">{EXERCISED_SUFFIX}</span>}
                </>
              )}
              {net === 'checking' && <span className="text-gray-500" title="Checking the linked trade before showing its net">net …</span>}
              {net === 'unchecked' && (
                <span
                  className="text-gray-500"
                  title={`The linked trade wasn't checked (${netError ?? 'request failed'}), so this net could leave exercised contracts out. Open the entry to see it.`}
                >
                  net not shown
                </span>
              )}
              {e.r != null && <span className={pnlColor(e.r)}>{fmtR(e.r)}</span>}
            </div>
          )}
          {e.setup_name && (
            <div className="text-sm text-sky-300 truncate">
              {e.setup_name}{e.setup_active === 0 && <span className="text-gray-500"> (retired)</span>}
            </div>
          )}
          {e.tags.length > 0 && <div><TagChips tags={e.tags} max={3} /></div>}
        </div>
      </button>
      <label
        className={`absolute top-2 left-2 flex items-center justify-center w-8 h-8 rounded bg-black/70 cursor-pointer transition-opacity ${
          selected || selecting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
        }`}
        title="Select for a setup"
      >
        <input type="checkbox" checked={selected} onChange={onToggle} className="w-4 h-4 accent-blue-500" />
      </label>
    </div>
  );
}
