/**
 * Every trade built from the stored fills, filtered on the server, 200 to a
 * page: browse the history, dismiss what won't be reviewed, merge legs the
 * automatic grouping kept apart. Closes with no stored opening fill are
 * listed below, so none silently disappears. A round trip's "open ↗" (the
 * History round-trip table, JACK's review) arrives here filtered to the
 * trades in that trip, shown as a removable chip.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Grade, PlaybookSetup } from './types';
import type { ReviewState, TradeList, TradeQuery, TradeSummary, TradeTimeframe, UnpairedClose } from './tradeTypes';
import { dismissTrades, listSetups, listTrades, listUnpaired, mergeLegs } from './api';
import { avgText, canMerge, clampPage, qtyText } from './tradeText';
import { NetValue, RValue, StateBadge, UnpairedList } from './tradeUi';
import AccountTag from '../AccountTag';
import { BTN_N, BTN_P, CARD, CARD_BASE, DirectionBadge, ErrorLine, FIELD_SM, GradeBadge, NoteLine, SMALL_LABEL } from './ui';

const PAGE = 200;
const STATES: { id: ReviewState | ''; label: string }[] = [
  { id: '', label: 'All' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'history', label: 'History' },
  { id: 'reviewed', label: 'Reviewed' },
  { id: 'dismissed', label: 'Dismissed' },
  { id: 'promoted', label: 'Promoted' },
  { id: 'open', label: 'Open' },
];
const ACCOUNTS = ['TS-R', 'TS-M', 'SC-4k', 'SC-M'];

type Filters = Omit<TradeQuery, 'limit' | 'offset' | 'linked' | 'status'>;

// Kept for the session, so back from a trade finds the same filters and page.
let savedFilters: Filters = {};
let savedPage = 0;

const hasFilter = (f: Filters) => Object.entries(f).some(([k, v]) => k !== 'sort' && v !== undefined && v !== '');

interface Props {
  /** Opened from the inbox's "Trades → History". */
  initialState?: ReviewState;
  /** A round trip's key (a deep link): only its trades, every other filter cleared. */
  initialTrip?: string;
  onOpenTrade: (key: string) => void;
}

export default function TradesTable({ initialState, initialTrip, onOpenTrade }: Props) {
  const [filters, setFilters] = useState<Filters>(() => (
    initialTrip ? { trip: initialTrip } : initialState ? { state: initialState } : savedFilters
  ));
  const [page, setPage] = useState(() => (initialState || initialTrip ? 0 : savedPage));
  const [data, setData] = useState<TradeList | null>(null);
  const [setups, setSetups] = useState<PlaybookSetup[]>([]);
  const [unpaired, setUnpaired] = useState<UnpairedClose[] | null>(null);
  const [selected, setSelected] = useState<Map<string, TradeSummary>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const reqId = useRef(0);
  const loaded = useRef(false);
  // The next fetch goes out at once (a page put back in range, not a keystroke).
  const now = useRef(false);

  useEffect(() => {
    listSetups(true).then(setSetups).catch(() => undefined);
    listUnpaired().then(setUnpaired).catch(() => setUnpaired([]));
  }, []);

  // Typing in the ticker box refetches after a short pause.
  useEffect(() => {
    savedFilters = filters;
    savedPage = page;
    const id = ++reqId.current;
    const delay = loaded.current && !now.current ? 250 : 0;
    now.current = false;
    const t = setTimeout(() => {
      listTrades({ ...filters, limit: PAGE, offset: page * PAGE })
        .then((list) => {
          if (id !== reqId.current) return;
          loaded.current = true;
          // Fewer trades than before (a dismiss, a merge, another window): a page
          // past the end goes to the last one there is, fetched at once.
          const at = clampPage(page, list.total, PAGE);
          // Like Prev / Next, the move drops a selection the new page doesn't show.
          if (at !== page) { now.current = true; setPage(at); setSelected(new Map()); return; }
          setData(list);
          setError(null);
        })
        .catch((e) => { if (id === reqId.current) setError(`Trades not loaded: ${(e as Error).message}`); });
    }, delay);
    return () => clearTimeout(t);
  }, [filters, page, reload]);

  const setF = <K extends keyof Filters>(k: K, v: Filters[K]) => {
    setFilters((f) => ({ ...f, [k]: v }));
    setPage(0);
    setSelected(new Map());
  };

  const toggle = (t: TradeSummary) => setSelected((sel) => {
    const next = new Map(sel);
    if (next.has(t.key)) next.delete(t.key); else next.set(t.key, t);
    return next;
  });

  const picked = useMemo(() => [...selected.values()], [selected]);
  const mergeable = canMerge(picked);

  const dismissSelected = async () => {
    setBusy(true);
    try {
      const r = await dismissTrades({ keys: picked.map((t) => t.key) });
      setNote(`Dismissed ${r.dismissed} of ${picked.length}${r.dismissed < picked.length ? ' (reviewed and promoted trades are never overwritten)' : ''}.`);
      setSelected(new Map());
      setReload((n) => n + 1);
    } catch (e) {
      setError(`Not dismissed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const mergeSelected = async () => {
    setBusy(true);
    try {
      const t = await mergeLegs(picked.map((x) => x.key));
      setNote(`Merged into one trade: ${t.display}.`);
      setSelected(new Map());
      setReload((n) => n + 1);
    } catch (e) {
      setError(`Not merged: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const dismissHistory = async () => {
    if (!data) return;
    setBusy(true);
    try {
      const count = (await listTrades({ state: 'history', limit: 1 })).total;
      if (!count) { setNote('No history left to dismiss.'); return; }
      if (!window.confirm(`Dismiss all ${count.toLocaleString('en-US')} trades closed before ${data.cutoff} that have no review? They stay browsable under Dismissed; reviewed and promoted trades are untouched.`)) return;
      const r = await dismissTrades({ closed_before: data.cutoff });
      setNote(`Dismissed ${r.dismissed.toLocaleString('en-US')} older trades.`);
      setReload((n) => n + 1);
    } catch (e) {
      setError(`Not dismissed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const activeSetups = setups.filter((s) => s.active === 1 || s.trade_count > 0 || String(s.id) === String(filters.setup ?? ''));
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>State</span>
          <select value={filters.state ?? ''} onChange={(e) => setF('state', (e.target.value || undefined) as ReviewState | undefined)} className={FIELD_SM}>
            {STATES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Account</span>
          <select value={filters.account ?? ''} onChange={(e) => setF('account', e.target.value || undefined)} className={FIELD_SM}>
            <option value="">All</option>
            {ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Ticker</span>
          <input
            value={filters.ticker ?? ''}
            onChange={(e) => setF('ticker', e.target.value.toUpperCase() || undefined)}
            placeholder="NVDA, /NQ"
            className={`${FIELD_SM} w-28 font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Setup</span>
          <select
            value={filters.setup != null ? String(filters.setup) : ''}
            onChange={(e) => setF('setup', e.target.value === '' ? undefined : e.target.value === 'none' ? 'none' : Number(e.target.value))}
            className={FIELD_SM}
          >
            <option value="">All setups</option>
            <option value="none">No setup</option>
            {activeSetups.map((s) => <option key={s.id} value={String(s.id)}>{s.name}{s.active ? '' : ' (retired)'}</option>)}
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
          <span className={SMALL_LABEL}>Timeframe</span>
          <select value={filters.timeframe ?? ''} onChange={(e) => setF('timeframe', (e.target.value || undefined) as TradeTimeframe | undefined)} className={FIELD_SM}>
            <option value="">Any</option>
            <option value="intraday">Intraday</option>
            <option value="swing">Swing</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>From</span>
          <input type="date" value={filters.from ?? ''} onChange={(e) => setF('from', e.target.value || undefined)} className={FIELD_SM} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>To</span>
          <input type="date" value={filters.to ?? ''} onChange={(e) => setF('to', e.target.value || undefined)} className={FIELD_SM} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={SMALL_LABEL}>Sort</span>
          <select value={filters.sort ?? 'recent'} onChange={(e) => setF('sort', e.target.value as Filters['sort'])} className={FIELD_SM}>
            <option value="recent">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="net">Net P&L</option>
            <option value="r">R</option>
          </select>
        </label>
        {hasFilter(filters) && <button type="button" onClick={() => { setFilters({}); setPage(0); setSelected(new Map()); }} className={BTN_N}>Clear filters</button>}
      </div>
      {filters.trip && (
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-2 px-2.5 py-1 rounded border border-sky-700/60 bg-sky-900/20 text-sm font-mono text-sky-100">
            <span title="The trades whose lots sit in this round trip (account|symbol|open date)">Round trip {filters.trip}</span>
            <button type="button" onClick={() => setF('trip', undefined)} className="text-sky-300 hover:text-white" aria-label="Remove the round-trip filter">×</button>
          </span>
        </div>
      )}

      <ErrorLine error={error} onDismiss={() => setError(null)} />
      <NoteLine note={note} onDismiss={() => setNote(null)} />

      {/* Selection / bulk actions */}
      <div className="flex flex-wrap items-center gap-3">
        {data && (
          <span className="text-sm font-mono text-gray-400">
            {total ? `${(page * PAGE + 1).toLocaleString('en-US')}–${Math.min(total, (page + 1) * PAGE).toLocaleString('en-US')} of ${total.toLocaleString('en-US')} trades` : 'No trades match.'}
          </span>
        )}
        {pages > 1 && (
          <span className="flex items-center gap-2">
            <button type="button" onClick={() => { setPage((p) => Math.max(0, p - 1)); setSelected(new Map()); }} disabled={page === 0} className={BTN_N}>← Prev</button>
            <span className="text-sm font-mono text-gray-500">page {page + 1} / {pages}</span>
            <button type="button" onClick={() => { setPage((p) => Math.min(pages - 1, p + 1)); setSelected(new Map()); }} disabled={page >= pages - 1} className={BTN_N}>Next →</button>
          </span>
        )}
        {data && (
          <button type="button" onClick={() => void dismissHistory()} disabled={busy} className={`${BTN_N} ml-auto`} title="Every trade closed before the inbox's start date that has no review">
            Dismiss all history before {data.cutoff}
          </button>
        )}
      </div>
      {selected.size > 0 && (
        <div className={`${CARD_BASE} border-blue-700/60 px-4 py-3 flex flex-wrap items-center gap-3`}>
          <span className="text-base font-mono text-gray-100">{selected.size} selected</span>
          <button type="button" onClick={() => void dismissSelected()} disabled={busy} className={BTN_N}>Dismiss selected</button>
          <button
            type="button"
            onClick={() => void mergeSelected()}
            disabled={busy || !mergeable}
            className={BTN_P}
            title={mergeable ? 'Join these into one trade (a spread or roll the automatic grouping kept apart)' : 'Merging needs two or more trades of one account and underlying'}
          >
            Merge selected
          </button>
          <button type="button" onClick={() => setSelected(new Map())} className={`${BTN_N} ml-auto`}>Clear selection</button>
        </div>
      )}

      {data === null && !error && <div className="text-gray-500 text-sm font-mono">Loading…</div>}

      {data && data.trades.length > 0 && (
        <div className={`${CARD} overflow-x-auto`}>
          <table className="w-full text-left">
            <thead className="bg-gray-900/80 border-b border-gray-800">
              <tr className={SMALL_LABEL}>
                <th className="px-3 py-2 font-normal w-8" />
                <th className="px-3 py-2 font-normal">Session</th>
                <th className="px-3 py-2 font-normal">Account</th>
                <th className="px-3 py-2 font-normal">Trade</th>
                <th className="px-3 py-2 font-normal">Dir</th>
                <th className="px-3 py-2 font-normal">Timeframe</th>
                <th className="px-3 py-2 font-normal text-right">Qty</th>
                <th className="px-3 py-2 font-normal">Avg in → out</th>
                <th className="px-3 py-2 font-normal text-right">Net</th>
                <th className="px-3 py-2 font-normal text-right">R</th>
                <th className="px-3 py-2 font-normal">Grade</th>
                <th className="px-3 py-2 font-normal">Setup</th>
                <th className="px-3 py-2 font-normal">State</th>
              </tr>
            </thead>
            <tbody>
              {data.trades.map((t) => (
                <tr
                  key={t.key}
                  onClick={() => onOpenTrade(t.key)}
                  className={`border-b border-gray-800/70 last:border-0 cursor-pointer hover:bg-gray-800/40 ${selected.has(t.key) ? 'bg-blue-900/20' : ''}`}
                >
                  <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={selected.has(t.key)} onChange={() => toggle(t)} className="w-4 h-4 accent-blue-500" aria-label={`Select ${t.display}`} />
                  </td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{t.close_session ?? t.session}</td>
                  <td className="px-3 py-2"><AccountTag tag={t.account_tag} /></td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-100">
                    {/* The row takes clicks; this button is its keyboard way in. */}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onOpenTrade(t.key); }}
                      className="text-left rounded hover:text-sky-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    >
                      {t.display}
                    </button>
                    {t.entry_uid && <span className="ml-2 text-[10px] uppercase tracking-wider text-violet-300">entry</span>}
                  </td>
                  <td className="px-3 py-2"><DirectionBadge direction={t.direction} /></td>
                  <td className="px-3 py-2 text-sm text-gray-400">{t.timeframe}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right whitespace-nowrap">{t.qty_max != null ? qtyText(t.qty_max) : `${t.leg_count} legs`}</td>
                  <td className="px-3 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{avgText(t)}</td>
                  <td className="px-3 py-2 text-sm text-right whitespace-nowrap"><NetValue t={t} /></td>
                  <td className="px-3 py-2 text-sm text-right whitespace-nowrap"><RValue t={t} /></td>
                  <td className="px-3 py-2"><GradeBadge grade={t.review?.grade ?? null} /></td>
                  <td className="px-3 py-2 text-sm text-sky-300 max-w-[12rem] truncate">{t.review?.setup_name ?? ''}</td>
                  <td className="px-3 py-2"><StateBadge state={t.review_state} review={t.review} short /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {unpaired && unpaired.length > 0 && (
        <details className={`${CARD} p-4`}>
          <summary className="cursor-pointer text-sm font-mono uppercase tracking-[0.15em] text-gray-300">
            Closes with no stored opening fill ({unpaired.length})
          </summary>
          <div className="mt-3 text-sm text-gray-400 mb-2">In no trade and no P&L here; check the statement.</div>
          <UnpairedList rows={unpaired} onOpenTrade={onOpenTrade} />
        </details>
      )}
    </div>
  );
}
